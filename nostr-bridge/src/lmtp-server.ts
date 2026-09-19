import { SMTPServer } from "smtp-server";
import { lookupNip05 } from "./nip05.js";
import { UserResolver } from "./user-resolver.js";
import { publishMail } from "./nostr-publisher.js";
import { offloadLargeAttachments } from "./inboundAttachments.js";
import { keySigner } from "./protocol/key-signer.js";
import { bytesToMessageString } from "./protocol/bytes.js";
import { config } from "./config.js";

const bridgeSigner = keySigner(config.bridgePrivkey);

export class LmtpError extends Error {
  constructor(
    message: string,
    public responseCode: number,
  ) {
    super(message);
  }
}

export function createLmtpServer(userResolver: UserResolver): SMTPServer {
  return new SMTPServer({
    lmtp: true,
    secure: false,
    disabledCommands: ["AUTH", "STARTTLS"],
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        void handleMessage(
          Buffer.concat(chunks),
          session.envelope.rcptTo[0]?.address,
          userResolver,
        )
          .then(() => callback())
          .catch((err) => {
            const responseCode =
              err instanceof LmtpError ? err.responseCode : 451;
            const e = new Error(
              err instanceof Error ? err.message : "Internal error",
            ) as Error & {
              responseCode: number;
            };
            e.responseCode = responseCode;
            callback(e);
          });
      });
    },
  });
}

// Exported (module scope, not a closure over createLmtpServer's userResolver)
// so it can be tested directly against stubbed dependencies rather than
// through the SMTPServer/LMTP transport.
export async function handleMessage(
  raw: Buffer,
  recipient: string | undefined,
  userResolver: UserResolver,
): Promise<void> {
  if (!recipient) throw new LmtpError("5.1.1 No recipient", 550);

  const lookup = await lookupNip05(recipient, config.nip05BaseUrl);

  // Permanent vs transient must stay distinct: 550 bounces to the real
  // sender, 451 makes Postfix retry. Treating an outage as 550 loses mail.
  if (lookup.status === "error") {
    console.error(`nostr-bridge: NIP-05 lookup failed for ${recipient}: ${lookup.message}`);
    throw new LmtpError("4.3.0 NIP-05 lookup failed", 451);
  }
  if (lookup.status === "not-found") {
    throw new LmtpError("5.1.1 Recipient not registered", 550);
  }

  const relays = await userResolver.getDmRelays(lookup.pubkey);

  // `raw` is a Buffer (a Uint8Array) — convert to the byte-string
  // representation, NOT text-decode it. Mail declares its own charset in
  // Content-Type; decoding as UTF-8 here would corrupt any message that
  // isn't UTF-8 (ISO-8859-1, Shift-JIS, ...) before the parser ever sees
  // the declared charset. See docs/ARCHITECTURE.md §4.
  let messageRaw = bytesToMessageString(raw);
  let imetaTags: string[][] = [];
  try {
    // No-op for the common case (message already fits); only does real work
    // — and only then resolves the recipient's Blossom servers — when the
    // raw message is over the NIP-44 ceiling. See inboundAttachments.ts.
    const servers = await userResolver.getBlossomServers(lookup.pubkey);
    const offloaded = await offloadLargeAttachments(messageRaw, servers);
    messageRaw = offloaded.raw;
    imetaTags = offloaded.imetaTags;
  } catch (error) {
    // Offload failing must not turn into a silent, permanently-bouncing
    // message — fall through with the original raw content. If it's still
    // oversized, the NIP-44 encrypt below fails loudly (caught as a publish
    // error, 451) rather than pretending nothing happened.
    console.error("nostr-bridge: attachment offload failed:", (error as Error).message);
  }

  let published: boolean;
  try {
    published = await publishMail({
      raw: messageRaw,
      recipientPubkey: lookup.pubkey,
      signer: bridgeSigner,
      relays,
      imetaTags,
    });
  } catch (error) {
    console.error("nostr-bridge: publish threw:", (error as Error).message);
    throw new LmtpError("4.3.0 Nostr publish failed", 451);
  }

  // Never ACK a message that reached no relay — a 250 tells the peer it was
  // delivered and it is then gone forever.
  if (!published) throw new LmtpError("4.3.0 No relay accepted the message", 451);

  console.log(`nostr-bridge: delivered mail for ${recipient} to ${relays.length} relay(s)`);
}
