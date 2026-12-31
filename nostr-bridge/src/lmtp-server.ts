import { SMTPServer } from "smtp-server";
import { lookupNip05 } from "./nip05.js";
import { UserResolver } from "./user-resolver.js";
import { publishChunkedMail, publishMail, publishToRelay } from "./nostr-publisher.js";
import { stripAttachments } from "./stripAttachments.js";
import { stampSpamMarker } from "./spam-marker.js";
import { offloadAttachments } from "./blossom-offload.js";
import { keySigner } from "./protocol/key-signer.js";
import { bytesToMessageString, messageStringToBytes } from "./protocol/bytes.js";
import { config } from "./config.js";
import { buildRemoteMessage } from "./remote-mail.js";
import { deliveredToTag } from "./protocol/mail.js";
import { splitAddress } from "./protocol/address.js";

const bridgeSigner = keySigner(config.bridgePrivkey);

/**
 * Buffer cap for one inbound message. See `config.maxMessageBytes`.
 *
 * Peak memory per message is a multiple of this: the raw bytes are buffered,
 * then converted to a byte string, then (on the retry path) parsed and rebuilt
 * — so the cap is deliberately conservative.
 */
const MAX_MESSAGE_BYTES = config.maxMessageBytes;

/**
 * Largest raw message worth attempting as a full wrap.
 *
 * Derived in config from the relay event cap and the measured wrap inflation
 * (~2.4x). Above this the event exceeds the cap of most relays — only the
 * permissive few would accept it — and (measured 2026-09-21) building one for
 * a large attachment is what OOM-killed the 128 MB container: sealing holds
 * the content as several full-size strings (byte string → rumor JSON → seal
 * ciphertext → outer ciphertext) before encryption. Such mail goes straight
 * to the strip-attachments fallback instead.
 */
const MAX_WRAPPABLE_MESSAGE_BYTES = config.maxWrappableMessageBytes;

export class LmtpError extends Error {
  constructor(
    message: string,
    public responseCode: number,
  ) {
    super(message);
  }
}

export function createLmtpServer(
  userResolver: UserResolver,
  isManagedDomain?: (domain: string) => Promise<boolean>,
): SMTPServer {
  return new SMTPServer({
    lmtp: true,
    secure: false,
    disabledCommands: ["AUTH", "STARTTLS"],
    // A chunked publish can outlive the 60 s default before it ACKs; Postfix
    // would then 421 and retry, re-publishing every part.
    socketTimeout: config.lmtpSocketTimeoutMs,
    closeTimeout: 30_000,
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      let received = 0;
      let tooLarge = false;
      stream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        // Memory guard: buffering an unbounded message is how a multi-GB
        // attachment OOM-kills the process (observed as "the server crashed
        // during a large-attachment test"). Once past the cap, stop buffering
        // and keep draining so the peer can finish the transfer.
        if (received > MAX_MESSAGE_BYTES) {
          if (!tooLarge) {
            tooLarge = true;
            const mailFrom = session.envelope.mailFrom;
            console.error(
              `nostr-bridge: message exceeds ${MAX_MESSAGE_BYTES} bytes, discarding further data (from ${
                mailFrom ? mailFrom.address : "unknown"
              })`,
            );
          }
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", (err) => {
        console.error("nostr-bridge: LMTP data stream error:", (err as Error).message);
      });
      stream.on("end", () => {
        // 552 (exceeded storage allocation) is permanent and bounces to the
        // sender immediately; 451 would make Postfix re-send the same
        // oversized message on every retry.
        if (tooLarge) {
          callback(
            Object.assign(new Error("5.3.4 Message too large for this bridge"), {
              responseCode: 552,
            }),
          );
          return;
        }
        void handleMessage(
          Buffer.concat(chunks),
          session.envelope.rcptTo[0]?.address,
          userResolver,
          isManagedDomain,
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
  isManagedDomain?: (domain: string) => Promise<boolean>,
): Promise<void> {
  if (!recipient) throw new LmtpError("5.1.1 No recipient", 550);

  const parts = splitAddress(recipient);
  const managed = parts && isManagedDomain
    ? await isManagedDomain(parts.domain).catch(() => false)
    : false;
  const lookup = await lookupNip05(recipient, config.nip05BaseUrl, {
    preferResolver: managed,
  });

  // Permanent vs transient must stay distinct: 550 bounces to the real
  // sender, 451 makes Postfix retry. Treating an outage as 550 loses mail.
  if (lookup.status === "error") {
    console.error(`nostr-bridge: NIP-05 lookup failed for ${recipient}: ${lookup.message}`);
    throw new LmtpError("4.3.0 NIP-05 lookup failed", 451);
  }
  if (lookup.status === "not-found") {
    throw new LmtpError("5.1.1 Recipient not registered", 550);
  }

  // `raw` is a Buffer (a Uint8Array) — convert to the byte-string
  // representation, NOT text-decode it. Mail declares its own charset in
  // Content-Type; decoding as UTF-8 here would corrupt any message that
  // isn't UTF-8 (ISO-8859-1, Shift-JIS, ...) before the parser ever sees
  // the declared charset. See docs/ARCHITECTURE.md §4.
  // The bridge is the last hop and signs the wrap, so it owns the spam
  // verdict: strip anything the sender supplied and write the one
  // authoritative marker (see spam-marker.ts).
  const stamped = stampSpamMarker(raw);
  const messageRaw = bytesToMessageString(stamped);
  // Record the envelope recipient we resolved and delivered to. Forwarded
  // mail often keeps a different original To: header, so the client needs this
  // authenticated fact to group the message under the right inbox.
  const extraTags = [deliveredToTag(recipient)];
  console.log(
    `nostr-bridge: received mail for ${recipient}; adding delivered-to tag ` +
      `${JSON.stringify(extraTags[0])}`,
  );

  // A shared address has several holders. Each holder gets its own wrap,
  // encrypted to its own key and sent to its own DM relays. One failed
  // holder must not cost the others their copy.
  const holders = lookup.pubkeys.length > 0 ? [...new Set(lookup.pubkeys)] : [lookup.pubkey];
  let delivered = 0;
  let failed = 0;
  let tooLarge = 0;

  for (const pubkey of holders) {
    const relays = await userResolver.getDmRelays(pubkey);
    const outcome = await deliverToHolder({
      recipient,
      pubkey,
      relays,
      stamped,
      messageRaw,
      extraTags,
    });
    if (outcome === "delivered") delivered += 1;
    else if (outcome === "too-large") tooLarge += 1;
    else failed += 1;
  }

  if (delivered === 0) {
    // Permanent only when every holder failed on size. A transient failure on
    // any holder means a retry could still reach someone.
    if (tooLarge > 0 && tooLarge === holders.length) {
      throw new LmtpError("5.3.4 Message too large to deliver over Nostr", 552);
    }
    throw new LmtpError("4.3.0 No relay accepted the message", 451);
  }

  if (failed > 0 || tooLarge > 0) {
    console.warn(
      `nostr-bridge: delivered mail for ${recipient} to ${delivered}/${holders.length} holder(s); ` +
        `${failed} failed, ${tooLarge} too large`,
    );
  }
}

/**
 * Deliver one message copy to one holder. Returns `delivered` only when a
 * relay accepted it, `too-large` for a permanent size failure, and `failed`
 * for a transient failure.
 */
async function deliverToHolder(params: {
  recipient: string;
  pubkey: string;
  relays: string[];
  stamped: Buffer;
  messageRaw: string;
  extraTags: string[][];
}): Promise<"delivered" | "failed" | "too-large"> {
  const { recipient, pubkey, relays, stamped, messageRaw, extraTags } = params;

  // Very large messages are stored as one encrypted Blossom blob and delivered
  // as a small pointer. This avoids hundreds of chunk events for one email.
  // Fall back to the familiar attachment/chunk path if the upload or pointer
  // publish fails.
  if (
    config.remoteMessageEnabled &&
    stamped.length > config.remoteMessageThresholdBytes
  ) {
    const remote = await buildRemoteMessage({
      raw: stamped,
      recipientPubkey: pubkey,
      relays,
      signer: bridgeSigner,
      extraTags,
    });
    if (remote) {
      const accepted = await Promise.all(
        relays.map((relay) => publishToRelay(relay, remote.wrap, bridgeSigner)),
      );
      if (accepted.some(Boolean)) {
        console.log(
          `nostr-bridge: delivered remote message for ${recipient} to ` +
            `${pubkey.slice(0, 8)} (${remote.meta.size} bytes) on ${relays.length} relay(s)`,
        );
        return "delivered";
      }
      console.warn(
        `nostr-bridge: remote pointer for ${recipient} to ${pubkey.slice(0, 8)} reached no relay; ` +
          "falling back to the inline/chunk path",
      );
    } else {
      console.warn(
        `nostr-bridge: remote Blossom upload failed for ${recipient} to ${pubkey.slice(0, 8)}; ` +
          "falling back to the inline/chunk path",
      );
    }
  }

  // Attachments are encrypted with the Formstr Drive SDK and offloaded to
  // Blossom: Formstr Blossom first (charged to the recipient's storage), then
  // for over-ceiling mail the recipient's BUD-03 servers and BLOSSOM_SERVER_URL.
  // The rebuilt message carries their drive share links in an `attachments.txt`
  // part. If that fails, inline delivery (small mail) or the existing
  // strip-and-notice fallback (large mail) runs instead.
  const offload = await offloadAttachments(stamped, {
    recipientPubkey: pubkey,
    relays,
    recipient,
  });
  const outgoing = offload?.raw ?? messageRaw;

  const outcome = await publishWithAttachmentFallback(
    recipient,
    pubkey,
    outgoing,
    relays,
    Boolean(offload),
    extraTags,
  );
  if (outcome === "too-large") return "too-large";
  if (outcome === "failed") return "failed";

  // Chunked deliveries log their own line with the part count; everything
  // else logs here.
  if (outcome !== "chunked") {
    console.log(
      `nostr-bridge: delivered mail for ${recipient} to ${pubkey.slice(0, 8)} on ` +
        `${relays.length} relay(s)` +
        (outcome === "stripped" ? " (without attachments)" : ""),
    );
  }
  return "delivered";
}

/**
 * Publish a message, falling back to a stripped copy or to chunked delivery
 * when the full form cannot fit one gift wrap.
 *
 * The three ways a full wrap fails, handled differently:
 *
 * 1. **Too big to attempt.** A message over `MAX_WRAPPABLE_MESSAGE_BYTES`
 *    wraps to an event the relays reject on size regardless, and building it
 *    is what OOM-killed the process. The full attempt is skipped entirely —
 *    the message goes straight to the fallbacks.
 * 2. **Attachments.** They are not carried inline (the product path is a
 *    share link), so the message is rebuilt with a notice before anything
 *    else is attempted. If the stripped form fits one wrap, that is the end
 *    of it.
 * 3. **Still too big.** The remaining bytes are split into ordered chunks
 *    (protocol/chunked-mail.ts) and published as one wrap each. This is what
 *    keeps a large *body* — or a PGP/MIME message, which is deliberately not
 *    stripped — deliverable instead of permanently bounced.
 *
 * Never ACK a message that reached no relay: `failed` becomes LMTP 451, so
 * Postfix retries and eventually bounces to the real sender. `too-large`
 * (the split exceeds `MAX_CHUNK_COUNT`) is 552 instead — permanent, so the
 * sender is told now rather than after days of retries.
 */
async function publishWithAttachmentFallback(
  recipient: string,
  recipientPubkey: string,
  messageRaw: string,
  relays: string[],
  /** The rebuilt message already has its attachments replaced by drive links
   *  in `attachments.txt`. Stripping it again would replace that link file
   *  with `attachments_error.txt`. */
  attachmentsOffloaded = false,
  extraTags: string[][] = [],
): Promise<"full" | "stripped" | "chunked" | "failed" | "too-large"> {
  const publish = async (raw: string): Promise<boolean> => {
    try {
      return await publishMail({
        raw,
        recipientPubkey,
        signer: bridgeSigner,
        relays,
        extraTags,
      });
    } catch (error) {
      console.error("nostr-bridge: publish threw:", (error as Error).message);
      return false;
    }
  };

  if (messageRaw.length <= MAX_WRAPPABLE_MESSAGE_BYTES) {
    if (await publish(messageRaw)) return "full";
  } else {
    console.warn(
      `nostr-bridge: message for ${recipient} is ${messageRaw.length} bytes, over the ` +
        `${MAX_WRAPPABLE_MESSAGE_BYTES}-byte wrap ceiling; skipping the full publish`,
    );
  }

  // Attachments are not carried inline any more: strip them first, then chunk
  // whatever remains. A PGP/MIME message intentionally returns null here (its
  // octet-stream part is the whole message), so it falls through to chunking
  // and is delivered intact rather than bounced.
  let candidate = messageRaw;
  if (!attachmentsOffloaded) {
    try {
      const stripped = await stripAttachments(Buffer.from(messageStringToBytes(messageRaw)));
      if (stripped !== null) {
        if (stripped.length <= MAX_WRAPPABLE_MESSAGE_BYTES) {
          // The attachment was dropped, not offloaded: there is nothing to link.
          return (await publish(stripped)) ? "stripped" : "failed";
        }
        candidate = stripped;
      }
    } catch (error) {
      console.error("nostr-bridge: stripping attachments failed:", (error as Error).message);
    }
  }

  // Nothing left to try: the single-wrap publish above already failed and
  // there is nothing to strip or chunk.
  if (candidate.length <= MAX_WRAPPABLE_MESSAGE_BYTES) return "failed";

  if (!config.chunkedMailEnabled) {
    console.warn(
      `nostr-bridge: message for ${recipient} needs chunking, but ` +
        "CHUNKED_MAIL_ENABLED is false; refusing permanently",
    );
    return "too-large";
  }

  const chunked = await publishChunkedMail({
    raw: candidate,
    recipientPubkey,
    signer: bridgeSigner,
    relays,
    maxChunks: config.maxChunkCount,
    extraTags,
  });

  if (chunked.ok) {
    console.log(
      `nostr-bridge: delivered mail for ${recipient} to ${relays.length} relay(s) ` +
        `(chunked, ${chunked.parts} part${chunked.parts === 1 ? "" : "s"}, ` +
        `msgid ${chunked.msgid?.slice(0, 12)})`,
    );
    return "chunked";
  }

  if (chunked.reason === "too-many") {
    console.error(
      `nostr-bridge: message for ${recipient} needs ${chunked.parts} chunks, over ` +
        `MAX_CHUNK_COUNT=${config.maxChunkCount}; permanent failure`,
    );
    return "too-large";
  }

  return "failed";
}
