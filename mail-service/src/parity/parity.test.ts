import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import { askHttp, buildProbes, judge, runProbes, type Probe } from "./compare.js";

const A = "a".repeat(64);
const resolve = (address: string): Probe => ({ kind: "resolve", address });

describe("judge", () => {
  it("matches identical answers", () => {
    const answer = { status: 200, body: { names: { alice: A } } };
    expect(judge({ kind: "well-known", name: "alice", host: "mailstr.app" }, answer, answer).verdict).toBe("match");
  });

  it("flags a different status or body", () => {
    expect(judge(resolve("m1@acme.test"), { status: 200, body: { pubkey: A } }, { status: 404, body: {} }).verdict).toBe("diff");
  });

  it("only notes an address echoed in a different case with the same pubkey", () => {
    const r = judge(
      resolve("carol@mailstr.app"),
      { status: 200, body: { pubkey: A, address: "Carol@mailstr.app" } },
      { status: 200, body: { pubkey: A, address: "carol@mailstr.app" } },
    );
    expect(r.verdict).toBe("note");
  });

  it("still fails a different pubkey even when the addresses differ only by case", () => {
    const r = judge(
      resolve("carol@mailstr.app"),
      { status: 200, body: { pubkey: A, address: "Carol@mailstr.app" } },
      { status: 200, body: { pubkey: "b".repeat(64), address: "carol@mailstr.app" } },
    );
    expect(r.verdict).toBe("diff");
  });

  it("compares the domain directory as a set", () => {
    const r = judge(
      { kind: "directory" },
      { status: 200, body: { domains: ["b.test", "a.test"] } },
      { status: 200, body: { domains: ["a.test", "b.test"] } },
    );
    expect(r.verdict).toBe("match");
  });
});

describe("buildProbes", () => {
  it("asks every known name in several spellings, plus reserved and unknown names", () => {
    const probes = buildProbes({
      addresses: [{ local_part: "carol", domain: "mailstr.app" }],
      extraAddresses: ["Weird@mailstr.app"],
      domains: [],
      platformDomains: ["mailstr.app"],
      reserved: ["support"],
    });
    const resolves = probes.filter((p) => p.kind === "resolve").map((p) => (p as { address: string }).address);
    expect(resolves).toEqual(
      expect.arrayContaining([
        "carol@mailstr.app",
        "CAROL@mailstr.app",
        "Carol@mailstr.app",
        "Weird@mailstr.app",
        "support@mailstr.app",
        "parity-unknown-name@mailstr.app",
      ]),
    );
    expect(probes.slice(0, 2)).toEqual([{ kind: "directory" }, { kind: "discovery" }]);
    expect(new Set(probes.map((p) => JSON.stringify(p))).size).toBe(probes.length);
  });
});

describe("runProbes over HTTP", () => {
  // Two tiny servers standing in for the backend and the mail service. They
  // agree on everything except m1@acme.test.
  function server(m1: string | null) {
    const app = express();
    app.get("/api/nip-05/resolve", (req, res) => {
      const address = String(req.query.address).toLowerCase();
      if (address === "alice@mailstr.app") return res.json({ pubkey: A, address });
      if (address === "m1@acme.test" && m1) return res.json({ pubkey: m1, address });
      res.status(404).json({ error: "Address not found" });
    });
    app.get("/api/domains/managed", (_req, res) => res.json({ domains: ["acme.test"] }));
    const s = app.listen(0);
    return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  }

  it("finds exactly the probe where the two disagree", async () => {
    const backend = server(A);
    const service = server(null);
    try {
      const probes: Probe[] = [{ kind: "directory" }, resolve("alice@mailstr.app"), resolve("m1@acme.test")];
      const results = await runProbes(probes, (side, p) => askHttp(side === "backend" ? backend.url : service.url, p), 2);
      const diffs = results.filter((r) => r.verdict === "diff").map((r) => r.probe);
      expect(results).toHaveLength(3);
      expect(diffs).toEqual([resolve("m1@acme.test")]);
    } finally {
      backend.s.close();
      service.s.close();
    }
  });
});
