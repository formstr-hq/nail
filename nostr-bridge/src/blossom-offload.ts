/**
 * Inbound attachment offload.
 *
 * A message that cannot fit one gift wrap used to have its attachments dropped
 * (with an `attachments_error.txt` notice). That loses the file even when the
 * sender and recipient both have Blossom servers available.
 *
 * This path encrypts each attachment with the Formstr Drive SDK (NIP-FS),
 * uploads it to Blossom, and publishes a drive share link. The rebuilt message
 * carries those links in a real `attachments.txt` MIME part, so Mailstr
 * readers turn them back into attachment chips and ordinary mail clients see
 * that files were attached.
 *
 * Server order, per product requirement:
 *   1. Formstr Blossom (`BLOSSOM_FORMSTR_URL`) for the recipient's own storage,
 *      signed by the bridge identity and pinned to the recipient via a `p` tag
 *      so NSO charges the recipient's allowance. NSO rejects unpaid/full
 *      accounts before accepting the blob.
 *   2. If that fails (no storage, quota full, unavailable) and the message is
 *      over the single-wrap ceiling: the recipient's own BUD-03 `kind:10063`
 *      servers, then the operator's `BLOSSOM_SERVER_URL`, using throwaway keys.
 *
 * Small attachments for non-paying/full recipients stay inline (return null),
 * matching the previous behaviour. Any failure returns null and the caller
 * keeps the existing strip-and-notice fallback: the mail still arrives, just
 * without the file.
 */

import { simpleParser } from "mailparser";
import type { Event } from "nostr-tools";
import { getEventHash, verifyEvent } from "nostr-tools/pure";
import { config } from "./config.js";
import { uploadDriveShare } from "./drive-share.js";
import { keySigner } from "./protocol/key-signer.js";
import { RelayWebSocket } from "./relay-socket.js";
import { isPgpMime, stripAttachments } from "./stripAttachments.js";
import type { AttachmentShareLink } from "./protocol/attachment-links.js";

const SERVER_QUERY_TIMEOUT_MS = 5_000;
/** Total time all attachments may spend uploading before the strip fallback. */
const UPLOAD_BUDGET_MS = 240_000;
const MAX_SERVER_QUERIES = 8;

export interface OffloadResult {
  /** The message rebuilt without its attachments (byte-string representation). */
  raw: string;
  /** Drive share links to put in the rebuilt message's `attachments.txt` part. */
  links: AttachmentShareLink[];
}

function normalizeServer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** User servers first, operator server last; normalized and de-duplicated. */
export function blossomCandidates(userServers: readonly string[], envServer: string): string[] {
  const out: string[] = [];
  const add = (raw: string) => {
    const server = normalizeServer(raw);
    if (server && !out.includes(server)) out.push(server);
  };
  for (const server of userServers) add(server);
  add(envServer);
  return out;
}

/** One REQ against one relay; resolves with whatever arrived before EOSE/timeout. */
function queryRelay(
  relayUrl: string,
  filter: Record<string, unknown>,
  timeoutMs: number,
): Promise<Event[]> {
  return new Promise((resolve) => {
    const events: Event[] = [];
    const subscription = `blossom-${Math.random().toString(36).slice(2)}`;
    const ws = new RelayWebSocket(relayUrl);
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolve(events);
    };

    const timer = setTimeout(finish, timeoutMs);
    ws.on("open", () => {
      try {
        ws.send(JSON.stringify(["REQ", subscription, filter]));
      } catch {
        finish();
      }
    });
    ws.on("message", (raw) => {
      try {
        const data = JSON.parse(raw.toString()) as unknown;
        if (!Array.isArray(data)) return;
        if (data[0] === "EVENT" && data[1] === subscription && data[2]) {
          events.push(data[2] as Event);
        } else if (data[0] === "EOSE" && data[1] === subscription) {
          finish();
        }
      } catch {
        // ignore malformed frames
      }
    });
    ws.on("error", finish);
    ws.on("close", finish);
  });
}

/**
 * The recipient's BUD-03 server list, newest verified `kind:10063` event across
 * their DM relays plus the bridge's relays.
 *
 * The list decides where the bridge uploads ciphertext, so it is authenticated:
 * the event must be signed by the recipient, not just claim their pubkey. A
 * forged list from a malicious relay could otherwise point uploads at an
 * arbitrary (possibly internal) host.
 */
export function blossomServersFromEvents(
  events: readonly Event[],
  pubkey: string,
): string[] {
  const latest = events
    .filter((event) => event.kind === 10063 && event.pubkey === pubkey)
    .filter((event) => {
      try {
        // verifyEvent only checks the signature over event.id; re-hash so a
        // relay cannot swap the tags while keeping a valid id/sig pair.
        return getEventHash(event) === event.id && verifyEvent(event);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.created_at - a.created_at)[0];
  if (!latest) return [];

  return latest.tags
    .filter((tag) => tag[0] === "server" && typeof tag[1] === "string")
    .map((tag) => tag[1]!.trim())
    .filter(Boolean);
}

export async function fetchBlossomServers(
  pubkey: string,
  relays: readonly string[],
): Promise<string[]> {
  const targets = [...new Set([...relays, ...config.bridgeRelays])].slice(0, MAX_SERVER_QUERIES);
  if (targets.length === 0) return [];

  const results = await Promise.all(
    targets.map((relay) =>
      queryRelay(
        relay,
        { kinds: [10063], authors: [pubkey], limit: 1 },
        SERVER_QUERY_TIMEOUT_MS,
      ).catch(() => [] as Event[]),
    ),
  );

  return blossomServersFromEvents(results.flat(), pubkey);
}

/**
 * Encrypt and upload every attachment, then rebuild the message without them.
 * Returns null when the message has nothing to offload, is PGP/MIME, or every
 * applicable upload fails (the caller then keeps inline attachments or strips
 * with the notice as before).
 */
export async function offloadAttachments(
  raw: Buffer,
  params: {
    recipientPubkey: string;
    relays: readonly string[];
    recipient: string;
    /** Test/integration seam; production leaves this undefined and queries 10063. */
    userServers?: string[];
  },
): Promise<OffloadResult | null> {
  let parsed;
  try {
    parsed = await simpleParser(raw);
  } catch (error) {
    console.warn(
      `nostr-bridge: attachment offload parse failed for ${params.recipient}: ` +
        `${(error as Error).message}`,
    );
    return null;
  }
  if (parsed.attachments.length === 0 || isPgpMime(parsed)) return null;

  const overCeiling = raw.length > config.maxWrappableMessageBytes;
  const shareRelays = [...new Set([...params.relays, ...config.bridgeRelays])];
  const deadline = Date.now() + UPLOAD_BUDGET_MS;
  const startedAt = Date.now();

  const uploadAll = async (
    servers: readonly string[],
    options: { uploadSigner?: ReturnType<typeof keySigner>; label: string },
  ): Promise<AttachmentShareLink[] | null> => {
    const links: AttachmentShareLink[] = [];
    for (const attachment of parsed.attachments) {
      const bytes = Buffer.isBuffer(attachment.content)
        ? attachment.content
        : Buffer.from(attachment.content);
      // All-or-nothing: a partial link list would silently drop the attachments
      // that failed, so any failure returns null and the caller delivers the
      // body with the existing attachments_error.txt notice instead.
      const shared = await uploadDriveShare(
        bytes,
        {
          filename: attachment.filename || "attachment",
          mimeType: attachment.contentType || "application/octet-stream",
        },
        {
          servers,
          relays: shareRelays,
          deadline,
          pinTo: params.recipientPubkey,
          ...(options.uploadSigner ? { uploadSigner: options.uploadSigner } : {}),
        },
      );
      if (!shared) return null;
      console.log(
        `nostr-bridge: uploaded attachment for ${params.recipient} to ${options.label} ${shared.server} ` +
          `(${bytes.length} bytes)`,
      );
      links.push({ filename: shared.filename, url: shared.shareUrl });
    }
    return links;
  };

  const rebuild = async (
    links: AttachmentShareLink[],
    via: string,
  ): Promise<OffloadResult | null> => {
    let stripped: string | null;
    try {
      stripped = await stripAttachments(raw, { notice: false, links });
    } catch (error) {
      console.warn(
        `nostr-bridge: rebuild after upload failed for ${params.recipient}: ` +
          `${(error as Error).message}`,
      );
      return null;
    }
    if (!stripped) return null;
    console.log(
      `nostr-bridge: offloaded ${links.length} attachment(s) for ${params.recipient} ` +
        `to ${via} in ${Date.now() - startedAt}ms; delivering the body with drive share links`,
    );
    return { raw: stripped, links };
  };

  // 1. Formstr Blossom: paying recipients get attachments in their own storage.
  const formstrUrl = normalizeServer(config.blossomFormstrUrl);
  if (formstrUrl) {
    const bridgeSigner = keySigner(config.bridgePrivkey);
    const links = await uploadAll([formstrUrl], {
      uploadSigner: bridgeSigner,
      label: "Formstr Blossom",
    });
    if (links) return rebuild(links, formstrUrl);
  }

  // 2. Fallback: only large mail needed offload before; small attachments stay
  // inline when the Formstr upload fails (no storage, full, unavailable).
  if (!overCeiling) return null;

  let userServers: string[] = params.userServers ?? [];
  if (params.userServers === undefined) {
    try {
      userServers = await fetchBlossomServers(params.recipientPubkey, params.relays);
    } catch (error) {
      console.warn(
        `nostr-bridge: Blossom server lookup failed for ${params.recipient}: ` +
          `${(error as Error).message}`,
      );
    }
  }
  const candidates = blossomCandidates(userServers, config.blossomServerUrl);
  if (candidates.length === 0) return null;
  const fallbackLinks = await uploadAll(candidates, { label: "fallback Blossom" });
  if (!fallbackLinks) return null;
  return rebuild(fallbackLinks, "fallback Blossom");
}
