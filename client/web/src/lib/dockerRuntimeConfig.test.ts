import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
  new URL("../../docker-runtime-config.sh", import.meta.url),
);
const DIRS: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mailstr-runtime-config-"));
  DIRS.push(dir);
  return dir;
}

function runScript(env: Record<string, string>) {
  const output = join(tempDir(), "config.js");
  execFileSync("sh", [SCRIPT, output], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  const body = readFileSync(output, "utf8").trim();
  const prefix = "window.__MAILSTR_CONFIG__ = ";
  expect(body.startsWith(prefix)).toBe(true);
  return JSON.parse(body.slice(prefix.length).replace(/;\s*$/, ""));
}

afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("docker-runtime-config.sh", () => {
  it("emits only configured values", () => {
    const config = runScript({
      VITE_API_BASE_URL: "https://api.stg.example",
      VITE_MAILS_URL: "/inbox",
      VITE_MAIL_DOMAIN: "",
    });

    expect(config).toEqual({
      apiBaseUrl: "https://api.stg.example",
      mailsUrl: "/inbox",
    });
  });

  it("JSON-escapes quotes and backslashes", () => {
    const raw = 'https://api.example/"quoted"\\path';
    const config = runScript({ VITE_API_BASE_URL: raw });

    expect(config.apiBaseUrl).toBe(raw);
  });

  it("rejects control characters instead of emitting invalid JSON", () => {
    const output = join(tempDir(), "config.js");
    const result = spawnSync("sh", [SCRIPT, output], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        VITE_MAIL_DOMAIN: "line1\nline2",
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("control character");
  });
});
