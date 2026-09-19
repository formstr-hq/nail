import { LRUCache } from "lru-cache";
import type { Event } from "nostr-tools";
import { SimplePool } from "nostr-tools/pool";
import { KIND_DM_RELAYS, KIND_SETTINGS, BLOSSOM_SERVERS_D_TAG } from "./protocol/constants.js";
import { FIXED_RELAY, config } from "./config.js";

/** Append the fixed relay to a recipient's DM relays (skipped when unset). */
function withFixedRelay(relays: string[]): string[] {
  return FIXED_RELAY ? [...new Set([...relays, FIXED_RELAY])] : relays;
}

export class UserResolver {
  private cache: LRUCache<string, { relays: string[] }>;
  private blossomCache: LRUCache<string, { servers: string[] }>;
  private pool = new SimplePool();

  constructor(
    private bootstrapRelays: string[],
    private defaultRelays: string[],
    maxEntries: number,
    ttlMs: number,
  ) {
    this.cache = new LRUCache({ max: maxEntries, ttl: ttlMs });
    this.blossomCache = new LRUCache({ max: maxEntries, ttl: ttlMs });
  }

  /**
   * The recipient's DM relays. NIP-17: "Clients MUST only publish events to
   * the relays listed in the recipient's kind 10050 event." Querying kind
   * 10002 (general write relays) instead put inbound mail on relays the
   * client never subscribes to.
   */
  async getDmRelays(pubkey: string): Promise<string[]> {
    const cached = this.cache.get(pubkey);
    if (cached) return cached.relays;

    const relays = await this.resolveFromNetwork(pubkey);
    this.cache.set(pubkey, { relays });
    return relays;
  }

  /**
   * The recipient's preferred Blossom server(s) for mail attachments — the
   * unencrypted `mail-blossom-servers` settings event a client publishes
   * (see `client/web/src/app/lib/nostr/blossomServers.ts`), queried the same
   * way `getDmRelays` reads kind 10050: on the recipient's own DM relays,
   * not general outbox routing, since that's where the client publishes it.
   * Falls back to this deployment's configured default
   * (`config.blossomServerUrl`) when the recipient has published nothing —
   * mirrors the client's own "no list published" default exactly.
   */
  async getBlossomServers(pubkey: string): Promise<string[]> {
    const cached = this.blossomCache.get(pubkey);
    if (cached) return cached.servers;

    const servers = await this.resolveBlossomServersFromNetwork(pubkey);
    this.blossomCache.set(pubkey, { servers });
    return servers;
  }

  private async resolveBlossomServersFromNetwork(pubkey: string): Promise<string[]> {
    const relays = await this.getDmRelays(pubkey);
    let events: Event[] = [];
    try {
      events = await this.pool.querySync(
        relays,
        { kinds: [KIND_SETTINGS], authors: [pubkey], "#d": [BLOSSOM_SERVERS_D_TAG] },
        { maxWait: 4000 },
      );
    } catch {
      events = [];
    }

    const latest = events.sort((a, b) => b.created_at - a.created_at)[0];
    if (!latest) return [config.blossomServerUrl];

    const servers = latest.tags
      .filter((t) => t[0] === "server" && t[1])
      .map((t) => t[1]);
    return servers.length > 0 ? servers : [config.blossomServerUrl];
  }

  private async resolveFromNetwork(pubkey: string): Promise<string[]> {
    let events: Event[] = [];
    try {
      events = await this.pool.querySync(
        this.bootstrapRelays,
        { kinds: [KIND_DM_RELAYS], authors: [pubkey] },
        { maxWait: 4000 },
      );
    } catch {
      events = [];
    }

    const latest = events.sort((a, b) => b.created_at - a.created_at)[0];
    if (!latest) return withFixedRelay(this.defaultRelays);

    const relays = latest.tags
      .filter((t) => t[0] === "relay" && t[1])
      .map((t) => t[1]);
    return withFixedRelay(relays.length > 0 ? relays : this.defaultRelays);
  }
}
