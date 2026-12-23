import express from "express";
import type { Knex } from "knex";
import { accountRouter } from "./account/router.js";
import { httpStorageClient, type StorageClient } from "./account/storage.js";
import { makeResolver, type TxtResolver } from "./account/verify.js";
import type { Config } from "./config.js";
import { activeDomains, resolveAddress, resolveAddressHolders, resolveOnAnyDomain } from "./repo.js";
import { readiness } from "./ready.js";
import { parseAddress, single, wellKnownNames } from "./resolve.js";

/**
 * Public read surface, wire-compatible with the backend routes it will take
 * over — same paths, status codes and bodies:
 *
 *   GET /.well-known/nostr.json?name=   (behind nginx, which sets X-Forwarded-Host)
 *   GET /api/nip-05?name=               (the path nginx proxies the well-known to)
 *   GET /api/nip-05/resolve?address=    (bridge + client fallback for workspace domains)
 *   GET /api/domains/resolve?address=   (same handler, second mount)
 *   GET /api/domains/managed            (bridge socketmap directory)
 *
 * Nothing reads from here yet; pointing the bridge or nginx at it is a
 * deployment change, made once its answers are shown to match.
 *
 * Until the directory has been loaded by a successful import, every lookup
 * answers 503 and /health is unhealthy (see ready.ts): an empty directory
 * must make callers retry, never tell them an address does not exist.
 */
export function createApp(
  db: Knex,
  config: Config,
  deps: { storage?: StorageClient | null; resolveTxt?: TxtResolver } = {},
): express.Express {
  const app = express();
  const isReady = readiness(db);

  app.get("/health", async (_req, res) => {
    try {
      const ready = await isReady();
      res.status(ready ? 200 : 503).json({ ok: ready, ready });
    } catch {
      res.status(503).json({ ok: false, ready: false });
    }
  });

  // Every lookup below waits for the directory to be loaded.
  const requireReady: express.RequestHandler = async (_req, res, next) => {
    try {
      if (await isReady()) return next();
      res.status(503).json({ error: "Directory not loaded yet" });
    } catch (error) {
      console.error("mail-service: readiness check failed:", error);
      res.status(503).json({ error: "Directory unavailable" });
    }
  };

  const wellKnown: express.RequestHandler = async (req, res) => {
    try {
      const name = single(req.query.name);
      if (!name) return res.status(400).json({ error: "Query parameter 'name' is required" });

      const forwardedHost = single(req.headers["x-forwarded-host"]);
      const domain = forwardedHost?.split(",")[0].trim().toLowerCase();
      const resolved = domain
        ? await resolveAddress(db, name.toLowerCase(), domain)
        : await resolveOnAnyDomain(db, name.toLowerCase());

      res.json({ names: wellKnownNames(name, resolved?.pubkey ?? null, config.adminPubkey) });
    } catch (error) {
      console.error("mail-service: well-known failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };
  app.get("/.well-known/nostr.json", requireReady, wellKnown);
  app.get("/api/nip-05", requireReady, wellKnown);

  const resolve: express.RequestHandler = async (req, res) => {
    try {
      const address = single(req.query.address)?.trim();
      const parts = address ? parseAddress(address) : null;
      if (!parts) return res.status(400).json({ error: "Query parameter 'address' is required" });

      const resolved = await resolveAddressHolders(db, parts.localPart, parts.domain);
      if (!resolved) return res.status(404).json({ error: "Address not found" });
      const publicHolder = resolved.holders.find((h) => h.isPublic) ?? resolved.holders[0];
      // `pubkey` is the NIP-05 identity; `pubkeys` is every holder. The bridge
      // and clients use the list, older callers keep reading the single key.
      res.json({
        pubkey: publicHolder.pubkey,
        pubkeys: resolved.holders.map((h) => h.pubkey),
        address: `${resolved.localPart}@${resolved.domain}`,
      });
    } catch (error) {
      console.error("mail-service: resolve failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };
  app.get("/api/nip-05/resolve", requireReady, resolve);
  app.get("/api/domains/resolve", requireReady, resolve);

  app.get("/api/domains/managed", requireReady, async (req, res) => {
    try {
      if (config.directoryKey && req.headers.authorization !== `Bearer ${config.directoryKey}`) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      res.json({ domains: await activeDomains(db) });
    } catch (error) {
      console.error("mail-service: directory failed:", error);
      // Never an empty list on failure: the bridge would read it as "nothing
      // is managed" and bounce tenant mail. A 500 makes it defer instead.
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Authenticated account API (NIP-98) and the public reads that go with it.
  const storage =
    deps.storage !== undefined
      ? deps.storage
      : config.storage
        ? httpStorageClient(config.storage.url, config.storage.serviceKey)
        : null;
  const resolveTxt = deps.resolveTxt ?? makeResolver(config.verifyDnsServers);
  app.use(accountRouter(db, config, { storage, requireReady, resolveTxt }));

  return app;
}
