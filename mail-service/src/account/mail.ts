import express from "express";
import type { Knex } from "knex";
import { requireNip98 } from "../auth/nip98.js";
import type { Config } from "../config.js";

/**
 * Sending, moved off the backend so it does not depend on it:
 *
 *   GET  /api/mails/discovery  — where clients learn the bridge's pubkey and
 *                                where to post sealed mail (nginx serves it as
 *                                /.well-known/nostr-mail.json)
 *   POST /api/mails/send-wrap  — NIP-98; a client's sealed gift wrap, handed
 *                                to the bridge's /v1/relay with its bearer key
 *
 * Same validation, statuses and bodies as the backend's mailController. The
 * bridge's internal reason is never passed back except for its 400s (the
 * caller's fault): everything else is a generic 502.
 */

const KIND_GIFTWRAP = 1059;

export function mailRouter(db: Knex, config: Config, pre: express.RequestHandler[]): express.Router {
  const router = express.Router();
  const auth = requireNip98(config.authHosts);
  const mailDomain = config.platformDomains[0] ?? "";

  router.get("/api/mails/discovery", ...pre, async (_req, res) => {
    try {
      if (!mailDomain) return res.status(503).json({ error: "Mail discovery not configured (MAIL_DOMAIN)" });
      if (!config.mailApiBaseUrl) return res.status(503).json({ error: "Mail discovery not configured (MAIL_API_BASE_URL)" });
      const smtp = await db("addresses as a")
        .join("address_holders as h", function () {
          this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
        })
        .where({ "a.local_part": "_smtp", "a.domain": mailDomain, "a.status": "active" })
        .first("h.pubkey");
      if (!smtp) return res.status(404).json({ error: "No SMTP alias for this domain" });
      res.json({
        version: 1,
        bridge_pubkey: smtp.pubkey,
        send_wrap_endpoint: `${config.mailApiBaseUrl.replace(/\/$/, "")}/api/mails/send-wrap`,
        relays: config.discoveryRelays,
      });
    } catch (error) {
      console.error("mail-service: discovery failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  router.post("/api/mails/send-wrap", ...pre, auth, async (req, res) => {
    try {
      const wrap = req.body?.wrap;
      if (!wrap || typeof wrap !== "object") return res.status(400).json({ error: "Missing 'wrap' event" });
      if (wrap.kind !== KIND_GIFTWRAP) return res.status(400).json({ error: `wrap must be kind ${KIND_GIFTWRAP}` });
      if (
        typeof wrap.id !== "string" ||
        typeof wrap.pubkey !== "string" ||
        typeof wrap.sig !== "string" ||
        typeof wrap.content !== "string" ||
        !Array.isArray(wrap.tags)
      ) {
        return res.status(400).json({ error: "Malformed wrap event" });
      }

      const result = await relayToBridge(config, wrap);
      if (result.ok) return res.status(202).json({ accepted: true });
      if (result.status === 400) return res.status(400).json({ error: result.reason || "Bridge rejected the wrap" });
      return res.status(502).json({ error: "Bridge unavailable" });
    } catch (error) {
      console.error("mail-service: send-wrap failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  return router;
}

/** POST {wrap} to the bridge's /v1/relay. Never throws. */
async function relayToBridge(config: Config, wrap: unknown): Promise<{ ok: boolean; status: number; reason?: string }> {
  if (!config.bridgeSendUrl || !config.bridgeSendKey) {
    console.warn("mail-service: bridge relay not configured (BRIDGE_SEND_URL / BRIDGE_SEND_API_KEY)");
    return { ok: false, status: 0, reason: "bridge relay not configured" };
  }
  try {
    const res = await fetch(`${config.bridgeSendUrl.replace(/\/$/, "")}/v1/relay`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.bridgeSendKey}` },
      body: JSON.stringify({ wrap }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error(`mail-service: bridge relay failed (${res.status}): ${detail}`);
      // The raw body, as the backend passes it on (wire compatibility).
      return { ok: false, status: res.status, reason: detail || res.statusText };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    console.error("mail-service: bridge relay threw:", (err as Error).message);
    return { ok: false, status: 0, reason: (err as Error).message };
  }
}
