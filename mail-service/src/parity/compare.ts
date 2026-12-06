import { createHash } from "node:crypto";
/**
 * Parity: ask the backend and the mail service the same questions over HTTP
 * and compare the answers. This is the evidence for switching the bridge and
 * nginx over: every probe must match.
 *
 * A difference is a failure, with one exception that is reported as a note:
 * `/resolve` answering the same pubkey but echoing the address in a different
 * case. The backend echoes the spelling it stored (`Carol@…` for a legacy
 * row); the mail service stores lowercase. Nothing routes on that field.
 */

export type Probe =
  | { kind: "well-known"; name: string; host?: string }
  | { kind: "resolve"; address: string }
  | { kind: "directory" }
  | { kind: "check"; address: string }
  | { kind: "served"; domain: string }
  | { kind: "get-pubkey"; nip05: string }
  | { kind: "wkd"; hash: string; host: string }
  | { kind: "discovery" };

export interface Answer {
  status: number;
  body: unknown;
}

export interface ProbeResult {
  probe: Probe;
  backend: Answer;
  service: Answer;
  verdict: "match" | "note" | "diff";
  why?: string;
}

export function describeProbe(p: Probe): string {
  switch (p.kind) {
    case "well-known":
      return `well-known name=${p.name} host=${p.host ?? "(none)"}`;
    case "resolve":
      return `resolve ${p.address}`;
    case "directory":
      return "directory";
    case "check":
      return `check ${p.address}`;
    case "served":
      return `served ${p.domain}`;
    case "get-pubkey":
      return `get-pubkey ${p.nip05}`;
    case "wkd":
      return `wkd ${p.hash} host=${p.host}`;
    case "discovery":
      return "mail discovery";
  }
}

/** The request a probe makes, identical for both sides. */
export function requestFor(p: Probe): { path: string; headers: Record<string, string> } {
  const q = encodeURIComponent;
  switch (p.kind) {
    case "well-known":
      return { path: `/api/nip-05?name=${q(p.name)}`, headers: p.host ? { "x-forwarded-host": p.host } : {} };
    case "resolve":
      return { path: `/api/nip-05/resolve?address=${q(p.address)}`, headers: {} };
    case "directory":
      return { path: "/api/domains/managed", headers: {} };
    case "check":
      return { path: `/api/domains/check?address=${q(p.address)}`, headers: {} };
    case "served":
      return { path: `/api/domains/served?domain=${q(p.domain)}`, headers: {} };
    case "get-pubkey":
      return { path: `/api/nip-05/get-pubkey/${q(p.nip05)}`, headers: {} };
    case "wkd":
      return { path: `/api/wkd/hu/${q(p.hash)}`, headers: { "x-forwarded-host": p.host } };
    case "discovery":
      return { path: "/api/mails/discovery", headers: {} };
  }
}

function sortedDomains(body: unknown): unknown {
  const domains = (body as { domains?: unknown })?.domains;
  return Array.isArray(domains) ? { domains: [...domains].sort() } : body;
}

export function judge(probe: Probe, backend: Answer, service: Answer): ProbeResult {
  // The directory is a set; order is not part of the answer.
  const [b, s] =
    probe.kind === "directory"
      ? [{ ...backend, body: sortedDomains(backend.body) }, { ...service, body: sortedDomains(service.body) }]
      : [backend, service];

  if (JSON.stringify(b) === JSON.stringify(s)) return { probe, backend, service, verdict: "match" };

  if ((probe.kind === "resolve" || probe.kind === "get-pubkey") && b.status === 200 && s.status === 200) {
    const field = probe.kind === "resolve" ? "address" : "nip05";
    const bb = b.body as Record<string, string | undefined>;
    const sb = s.body as Record<string, string | undefined>;
    if (bb.pubkey === sb.pubkey && bb[field]?.toLowerCase() === sb[field]?.toLowerCase()) {
      return { probe, backend, service, verdict: "note", why: "same pubkey; address echoed in a different case" };
    }
  }
  return { probe, backend, service, verdict: "diff" };
}

/**
 * Probes for every name the service knows (live and revoked) and every row
 * the last import could not take, asked as stored, upper-cased and
 * capitalised, plus reserved and unknown names and the domain directory.
 */
export function buildProbes(input: {
  addresses: Array<{ local_part: string; domain: string; wkd_hash?: string | null }>;
  extraAddresses: string[];
  domains: string[];
  platformDomains: string[];
  reserved?: string[];
}): Probe[] {
  const reserved = input.reserved ?? ["support", "postmaster", "admin"];
  const variants = (s: string) => [...new Set([s, s.toUpperCase(), s.charAt(0).toUpperCase() + s.slice(1)])];
  const probes: Probe[] = [{ kind: "directory" }, { kind: "discovery" }];
  const seen = new Set<string>();
  const add = (p: Probe) => {
    const key = JSON.stringify(p);
    if (!seen.has(key)) {
      seen.add(key);
      probes.push(p);
    }
  };

  const pairs = [
    ...input.addresses.map((a) => [a.local_part, a.domain] as const),
    ...input.extraAddresses.flatMap((a) => {
      const at = a.indexOf("@");
      return at > 0 ? [[a.slice(0, at), a.slice(at + 1)] as const] : [];
    }),
    ...[...input.platformDomains, ...input.domains].flatMap((d) =>
      [...reserved, "parity-unknown-name"].map((n) => [n, d] as const),
    ),
  ];
  for (const [local, domain] of pairs) {
    for (const name of variants(local)) {
      add({ kind: "well-known", name, host: domain });
      add({ kind: "resolve", address: `${name}@${domain}` });
      add({ kind: "check", address: `${name}@${domain}` });
      add({ kind: "get-pubkey", nip05: `${name}@${domain}` });
    }
  }
  for (const domain of new Set([...input.platformDomains, ...input.domains, "parity-unknown.test"])) {
    add({ kind: "served", domain });
  }
  for (const a of input.addresses) {
    if (a.wkd_hash) add({ kind: "wkd", hash: a.wkd_hash, host: a.domain });
  }
  return probes;
}

/** Ask both sides every probe, a few at a time, and judge each answer pair. */
export async function runProbes(
  probes: Probe[],
  ask: (side: "backend" | "service", probe: Probe) => Promise<Answer>,
  concurrency = 4,
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, async () => {
      while (next < probes.length) {
        const probe = probes[next++];
        const [b, s] = await Promise.all([ask("backend", probe), ask("service", probe)]);
        results.push(judge(probe, b, s));
      }
    }),
  );
  return results;
}

/** GET one probe from a base URL. */
export async function askHttp(base: string, probe: Probe, directoryKey = ""): Promise<Answer> {
  const { path, headers } = requestFor(probe);
  if (probe.kind === "directory" && directoryKey) headers.authorization = `Bearer ${directoryKey}`;
  const res = await fetch(base.replace(/\/$/, "") + path, { headers, signal: AbortSignal.timeout(10_000) });
  const bytes = Buffer.from(await res.arrayBuffer());
  let body: unknown;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {
    // Binary (a WKD key) or empty: compare by content.
    body = bytes.length ? `sha256:${createHash("sha256").update(bytes).digest("hex")}` : "(empty)";
  }
  return { status: res.status, body };
}
