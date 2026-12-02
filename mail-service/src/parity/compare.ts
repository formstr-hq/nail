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
  | { kind: "directory" };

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
  if (p.kind === "well-known") return `well-known name=${p.name} host=${p.host ?? "(none)"}`;
  if (p.kind === "resolve") return `resolve ${p.address}`;
  return "directory";
}

/** The request a probe makes, identical for both sides. */
export function requestFor(p: Probe): { path: string; headers: Record<string, string> } {
  if (p.kind === "well-known") {
    return {
      path: `/api/nip-05?name=${encodeURIComponent(p.name)}`,
      headers: p.host ? { "x-forwarded-host": p.host } : {},
    };
  }
  if (p.kind === "resolve") return { path: `/api/nip-05/resolve?address=${encodeURIComponent(p.address)}`, headers: {} };
  return { path: "/api/domains/managed", headers: {} };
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

  if (probe.kind === "resolve" && b.status === 200 && s.status === 200) {
    const bb = b.body as { pubkey?: string; address?: string };
    const sb = s.body as { pubkey?: string; address?: string };
    if (bb.pubkey === sb.pubkey && bb.address?.toLowerCase() === sb.address?.toLowerCase()) {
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
  addresses: Array<{ local_part: string; domain: string }>;
  extraAddresses: string[];
  domains: string[];
  platformDomains: string[];
  reserved?: string[];
}): Probe[] {
  const reserved = input.reserved ?? ["support", "postmaster", "admin"];
  const variants = (s: string) => [...new Set([s, s.toUpperCase(), s.charAt(0).toUpperCase() + s.slice(1)])];
  const probes: Probe[] = [{ kind: "directory" }];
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
    }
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
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = "(non-JSON body)";
  }
  return { status: res.status, body };
}
