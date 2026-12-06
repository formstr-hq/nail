import { createHash } from "node:crypto";
import type express from "express";
import { verifyEvent, type Event } from "nostr-tools/pure";

/**
 * NIP-98 HTTP auth, with the same checks — and the same error bodies — as the
 * backend's `validateNostrAuth`, so a client cannot tell which one answered:
 *
 *   Authorization: Nostr <base64(JSON event)>
 *   kind 27235, created_at within 60 s, `u` tag = this request's URL,
 *   `method` tag = this request's method, `payload` tag (when present on
 *   POST/PUT/PATCH) = sha256(JSON.stringify(body)), valid id and signature.
 *
 * One deliberate difference: the `u` tag's host may be any name in
 * `authHosts`, not only the Host this request arrived with. The backend will
 * forward its clients' requests here with their original header, signed for
 * the backend's public URL (`api.formstr.app/...`). That is safe: the
 * signature still binds method, path, query, body and a 60-second window, and
 * the list only names which public hosts this service answers for.
 */

export const NIP98_KIND = 27235;
const WINDOW_SECONDS = 60;

export type Nip98Result = { ok: true; pubkey: string } | { ok: false; error: string };

export interface Nip98Request {
  authorization: string | undefined;
  method: string;
  /** The URL this request arrived on (protocol://host/path?query). */
  url: string;
  /** The parsed JSON body, hashed the way the backend hashes it. */
  body: unknown;
  /** Extra hostnames a signed `u` tag may name (lowercase). */
  authHosts: string[];
  now?: number;
}

export function verifyNip98(req: Nip98Request): Nip98Result {
  const header = req.authorization;
  if (!header || !header.startsWith("Nostr ")) {
    return { ok: false, error: "Missing or invalid Authorization header" };
  }

  let event: Event;
  try {
    event = JSON.parse(Buffer.from(header.slice("Nostr ".length), "base64").toString("utf8"));
  } catch {
    return { ok: false, error: "Authentication failed" };
  }
  if (!event || typeof event !== "object" || !Array.isArray(event.tags)) {
    return { ok: false, error: "Authentication failed" };
  }

  if (event.kind !== NIP98_KIND) return { ok: false, error: "Invalid event kind" };

  const now = req.now ?? Math.floor(Date.now() / 1000);
  if (typeof event.created_at !== "number" || Math.abs(event.created_at - now) > WINDOW_SECONDS) {
    return { ok: false, error: "Event timestamp outside valid window" };
  }

  const urlTag = event.tags.find((t) => t[0] === "u")?.[1];
  let signed: URL;
  try {
    signed = new URL(String(urlTag));
  } catch {
    return { ok: false, error: "Invalid URL format in u tag" };
  }
  const incoming = new URL(req.url);
  const hostOk =
    signed.hostname === incoming.hostname || req.authHosts.includes(signed.hostname.toLowerCase());
  if (!hostOk || signed.pathname !== incoming.pathname || signed.search !== incoming.search) {
    return { ok: false, error: "URL tag mismatch" };
  }

  const methodTag = event.tags.find((t) => t[0] === "method")?.[1];
  if (methodTag !== req.method) return { ok: false, error: "Invalid method tag" };

  if (["POST", "PUT", "PATCH"].includes(req.method)) {
    const payloadTag = event.tags.find((t) => t[0] === "payload")?.[1];
    if (payloadTag) {
      const bodyHash = createHash("sha256").update(JSON.stringify(req.body)).digest("hex");
      if (payloadTag !== bodyHash) return { ok: false, error: "Invalid payload hash" };
    }
  }

  // verifyEvent checks both the id (hash of the serialised event) and the
  // signature; the backend reports a wrong id and a bad signature
  // separately, but either way the answer is 401.
  try {
    if (!verifyEvent(event)) return { ok: false, error: "Invalid signature" };
  } catch {
    return { ok: false, error: "Authentication failed" };
  }

  return { ok: true, pubkey: event.pubkey };
}

/** Express middleware: 401 with the backend's message, or `res.locals.pubkey`. */
export function requireNip98(authHosts: string[]): express.RequestHandler {
  return (req, res, next) => {
    const result = verifyNip98({
      authorization: req.header("authorization"),
      method: req.method,
      url: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
      body: req.body,
      authHosts,
    });
    if (!result.ok) return res.status(401).json({ error: result.error });
    res.locals.pubkey = result.pubkey;
    next();
  };
}
