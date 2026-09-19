import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Event } from "nostr-tools";

// config.ts throws at module load if LOCAL_DOMAINS is unset and parses
// NOSTR_BRIDGE_NSEC eagerly — same vi.hoisted pattern as nostr-listener.test.ts.
vi.hoisted(() => {
  process.env.LOCAL_DOMAINS = "mailstr.app";
  process.env.NOSTR_BRIDGE_NSEC = "11".repeat(32);
  process.env.BLOSSOM_SERVER_URL = "https://default.example";
});

const querySync =
  vi.fn<(relays: string[], filter: { kinds: number[] }, opts?: { maxWait?: number }) => Promise<Event[]>>();
vi.mock("nostr-tools/pool", () => ({
  SimplePool: class {
    querySync(relays: string[], filter: { kinds: number[] }, opts?: { maxWait?: number }) {
      return querySync(relays, filter, opts);
    }
  },
}));

import { UserResolver } from "./user-resolver.js";
import { KIND_DM_RELAYS, KIND_SETTINGS, BLOSSOM_SERVERS_D_TAG } from "./protocol/constants.js";

const PUBKEY = "a".repeat(64);

function dmRelayEvent(relays: string[]): Event {
  return {
    kind: KIND_DM_RELAYS,
    created_at: 1000,
    tags: relays.map((r) => ["relay", r]),
    content: "",
    pubkey: PUBKEY,
    id: "id",
    sig: "sig",
  } as Event;
}

function serverListEvent(servers: string[], created_at = 1000): Event {
  return {
    kind: KIND_SETTINGS,
    created_at,
    tags: [["d", BLOSSOM_SERVERS_D_TAG], ...servers.map((s) => ["server", s])],
    content: "",
    pubkey: PUBKEY,
    id: "id",
    sig: "sig",
  } as Event;
}

beforeEach(() => {
  querySync.mockReset();
});

describe("UserResolver.getBlossomServers", () => {
  it("falls back to the configured default when nothing is published", async () => {
    querySync.mockImplementation(async (_relays: string[], filter: { kinds: number[] }) => {
      if (filter.kinds[0] === KIND_DM_RELAYS) return [dmRelayEvent(["wss://dm.example"])];
      return [];
    });
    const resolver = new UserResolver(["wss://boot.example"], ["wss://default.example"], 100, 60000);
    const servers = await resolver.getBlossomServers(PUBKEY);
    expect(servers).toEqual(["https://default.example"]);
  });

  it("returns the recipient's published server list, queried on their DM relays", async () => {
    querySync.mockImplementation(async (relays: string[], filter: { kinds: number[] }) => {
      if (filter.kinds[0] === KIND_DM_RELAYS) return [dmRelayEvent(["wss://dm.example"])];
      // The blossom-server query must run against the DM relays just resolved.
      expect(relays).toEqual(["wss://dm.example"]);
      return [serverListEvent(["https://custom.example"])];
    });
    const resolver = new UserResolver(["wss://boot.example"], ["wss://default.example"], 100, 60000);
    const servers = await resolver.getBlossomServers(PUBKEY);
    expect(servers).toEqual(["https://custom.example"]);
  });

  it("takes the newest event when more than one is seen", async () => {
    querySync.mockImplementation(async (_relays: string[], filter: { kinds: number[] }) => {
      if (filter.kinds[0] === KIND_DM_RELAYS) return [dmRelayEvent(["wss://dm.example"])];
      return [serverListEvent(["https://old.example"], 1000), serverListEvent(["https://new.example"], 2000)];
    });
    const resolver = new UserResolver(["wss://boot.example"], ["wss://default.example"], 100, 60000);
    const servers = await resolver.getBlossomServers(PUBKEY);
    expect(servers).toEqual(["https://new.example"]);
  });

  it("caches the result for a second call", async () => {
    querySync.mockImplementation(async (_relays: string[], filter: { kinds: number[] }) => {
      if (filter.kinds[0] === KIND_DM_RELAYS) return [dmRelayEvent(["wss://dm.example"])];
      return [serverListEvent(["https://custom.example"])];
    });
    const resolver = new UserResolver(["wss://boot.example"], ["wss://default.example"], 100, 60000);
    await resolver.getBlossomServers(PUBKEY);
    const callsAfterFirst = querySync.mock.calls.length;
    await resolver.getBlossomServers(PUBKEY);
    expect(querySync.mock.calls.length).toBe(callsAfterFirst);
  });

  it("falls back to the default when the relay query throws", async () => {
    querySync.mockImplementation(async (_relays: string[], filter: { kinds: number[] }) => {
      if (filter.kinds[0] === KIND_DM_RELAYS) return [dmRelayEvent(["wss://dm.example"])];
      throw new Error("relay unreachable");
    });
    const resolver = new UserResolver(["wss://boot.example"], ["wss://default.example"], 100, 60000);
    const servers = await resolver.getBlossomServers(PUBKEY);
    expect(servers).toEqual(["https://default.example"]);
  });
});
