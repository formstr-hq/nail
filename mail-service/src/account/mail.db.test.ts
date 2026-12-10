import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import type { Knex } from "knex";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { Config } from "../config.js";
import { createDb } from "../db.js";
import { applyImport } from "../import/apply.js";
import { planImport } from "../import/plan.js";
import { migrationSource } from "../migrate.js";

/**
 * send-wrap and mail discovery against a real Postgres and a stand-in bridge
 * that records what reaches its /v1/relay.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const BRIDGE = "b".repeat(64);
const sk = generateSecretKey();

let db: Knex;
let bridge: Server;
let bridgeReply: { status: number; body: string };
let relayed: Array<{ authorization?: string; body: unknown }>;

function makeConfig(over: Partial<Config> = {}): Config {
  return {
    port: 0,
    databaseUrl: url ?? "",
    platformDomains: ["mailstr.app"],
    adminPubkey: "",
    directoryKey: "",
    authHosts: [],
    mailHost: "mails.test",
    storage: null,
    verifyDnsServers: [],
    bridgeSendUrl: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`,
    bridgeSendKey: "bridge-key",
    mailApiBaseUrl: "https://api.example.test/",
    discoveryRelays: ["wss://r1.test", "wss://r2.test"],
    internalKey: "",
    ...over,
  };
}

async function withApp<T>(config: Config, fn: (base: string) => Promise<T>): Promise<T> {
  const server = createApp(db, config, { storage: null }).listen(0);
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

const wrap = { kind: 1059, id: "i", pubkey: "p", sig: "s", content: "c", tags: [["p", BRIDGE]] };

async function sendWrap(base: string, body: unknown) {
  const path = "/api/mails/send-wrap";
  const { createHash } = await import("node:crypto");
  const event = finalizeEvent(
    {
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["u", base + path], ["method", "POST"], ["payload", createHash("sha256").update(JSON.stringify(body)).digest("hex")]],
      content: "",
    },
    sk,
  );
  const res = await fetch(base + path, {
    method: "POST",
    headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

suite("send-wrap and mail discovery", () => {
  beforeAll(async () => {
    db = createDb(url!);
    const app = express();
    app.use(express.json());
    app.post("/v1/relay", (req, res) => {
      relayed.push({ authorization: req.headers.authorization, body: req.body });
      res.status(bridgeReply.status).type("application/json").send(bridgeReply.body);
    });
    bridge = app.listen(0);
  });

  afterAll(async () => {
    bridge?.close();
    await db?.destroy();
  });

  beforeEach(async () => {
    await db.migrate.rollback({ migrationSource }, true);
    await db.migrate.latest({ migrationSource });
    await applyImport(db, planImport({ domains: [], nip05: [{ id: 1, pubkey: BRIDGE, nip05: "_smtp", domain: "mailstr.app" }], links: [] }));
    relayed = [];
    bridgeReply = { status: 202, body: '{"accepted":true}' };
  });

  it("discovery: the bridge pubkey, this API's send-wrap URL and the relays", async () => {
    await withApp(makeConfig(), async (base) => {
      expect(await (await fetch(`${base}/api/mails/discovery`)).json()).toEqual({
        version: 1,
        bridge_pubkey: BRIDGE,
        send_wrap_endpoint: "https://api.example.test/api/mails/send-wrap",
        relays: ["wss://r1.test", "wss://r2.test"],
      });
    });
  });

  it("discovery: 503 unconfigured, 404 without a platform _smtp", async () => {
    await withApp(makeConfig({ mailApiBaseUrl: "" }), async (base) => {
      const res = await fetch(`${base}/api/mails/discovery`);
      expect([res.status, await res.json()]).toEqual([503, { error: "Mail discovery not configured (MAIL_API_BASE_URL)" }]);
    });
    await db("addresses").where({ local_part: "_smtp" }).update({ status: "revoked" });
    await withApp(makeConfig(), async (base) => {
      const res = await fetch(`${base}/api/mails/discovery`);
      expect([res.status, await res.json()]).toEqual([404, { error: "No SMTP alias for this domain" }]);
    });
  });

  it("send-wrap: hands the wrap to the bridge with its key, answers 202", async () => {
    await withApp(makeConfig(), async (base) => {
      expect(await sendWrap(base, { wrap })).toEqual({ status: 202, body: { accepted: true } });
    });
    expect(relayed).toEqual([{ authorization: "Bearer bridge-key", body: { wrap } }]);
  });

  it("send-wrap: passes the bridge's 400 on, hides anything else as 502", async () => {
    await withApp(makeConfig(), async (base) => {
      bridgeReply = { status: 400, body: '{"error":"wrap is not addressed to this bridge"}' };
      expect(await sendWrap(base, { wrap })).toEqual({
        status: 400,
        body: { error: '{"error":"wrap is not addressed to this bridge"}' },
      });
      bridgeReply = { status: 500, body: '{"error":"internal: key xyz"}' };
      expect(await sendWrap(base, { wrap })).toEqual({ status: 502, body: { error: "Bridge unavailable" } });
    });
    await withApp(makeConfig({ bridgeSendUrl: "" }), async (base) => {
      expect(await sendWrap(base, { wrap })).toEqual({ status: 502, body: { error: "Bridge unavailable" } });
    });
  });

  it("send-wrap: rejects malformed wraps and unsigned requests like the backend", async () => {
    await withApp(makeConfig(), async (base) => {
      expect(await sendWrap(base, {})).toEqual({ status: 400, body: { error: "Missing 'wrap' event" } });
      expect(await sendWrap(base, { wrap: { ...wrap, kind: 1 } })).toEqual({ status: 400, body: { error: "wrap must be kind 1059" } });
      expect(await sendWrap(base, { wrap: { ...wrap, sig: 5 } })).toEqual({ status: 400, body: { error: "Malformed wrap event" } });
      const unsigned = await fetch(`${base}/api/mails/send-wrap`, { method: "POST" });
      expect(unsigned.status).toBe(401);
    });
    expect(relayed).toEqual([]);
  });
});
