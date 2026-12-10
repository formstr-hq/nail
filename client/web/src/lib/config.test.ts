import { afterEach, describe, expect, it, vi } from "vitest";

const RUNTIME_KEYS = [
  "apiBaseUrl",
  "wsBaseUrl",
  "apiCanonicalBaseUrl",
  "mailDomain",
  "mailsUrl",
  "bridgeDomain",
  "pgpKeyserver",
] as const;

const VITE_KEYS = [
  "VITE_API_BASE_URL",
  "VITE_WS_BASE_URL",
  "VITE_API_CANONICAL_BASE_URL",
  "VITE_MAIL_DOMAIN",
  "VITE_MAILS_URL",
  "VITE_BRIDGE_DOMAIN",
  "VITE_PGP_KEYSERVER",
] as const;

async function loadConfig() {
  vi.resetModules();
  return (await import("./config")).config;
}

function setRuntimeConfig(value: Record<string, string>) {
  (globalThis as { window?: unknown }).window = { __MAILSTR_CONFIG__: value };
}

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as { window?: unknown }).window;
});

describe("runtime config", () => {
  it("prefers window.__MAILSTR_CONFIG__ over Vite env", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_API_BASE_URL", "https://env.example");
    setRuntimeConfig({ apiBaseUrl: "https://runtime.example" });

    const config = await loadConfig();

    expect(config.apiBaseUrl).toBe("https://runtime.example");
  });

  it("falls back to the Vite env when the runtime value is empty", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_API_BASE_URL", "https://env.example");
    setRuntimeConfig({ apiBaseUrl: "" });

    const config = await loadConfig();

    expect(config.apiBaseUrl).toBe("https://env.example");
  });

  it("applies env values to every deployment-specific key", async () => {
    const values: Record<(typeof VITE_KEYS)[number], string> = {
      VITE_API_BASE_URL: "https://api.stg.example",
      VITE_WS_BASE_URL: "wss://api.stg.example",
      VITE_API_CANONICAL_BASE_URL: "https://canonical.stg.example",
      VITE_MAIL_DOMAIN: "stg.mailstr.example",
      VITE_MAILS_URL: "/inbox",
      VITE_BRIDGE_DOMAIN: "bridge.stg.example",
      VITE_PGP_KEYSERVER: "https://keys.stg.example",
    };
    for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);

    const config = await loadConfig();

    expect(config).toMatchObject({
      apiBaseUrl: values.VITE_API_BASE_URL,
      wsBaseUrl: values.VITE_WS_BASE_URL,
      apiCanonicalBaseUrl: values.VITE_API_CANONICAL_BASE_URL,
      mailDomain: values.VITE_MAIL_DOMAIN,
      mailsUrl: values.VITE_MAILS_URL,
      bridgeDomain: values.VITE_BRIDGE_DOMAIN,
      pgpKeyserver: values.VITE_PGP_KEYSERVER,
    });
  });

  it("uses production defaults when no config is provided", async () => {
    vi.stubEnv("DEV", false);
    for (const key of VITE_KEYS) vi.stubEnv(key, "");
    delete (globalThis as { window?: unknown }).window;

    const config = await loadConfig();

    expect(config).toMatchObject({
      apiBaseUrl: "https://api.formstr.app",
      wsBaseUrl: "wss://api.formstr.app",
      apiCanonicalBaseUrl: "https://api.formstr.app",
      mailDomain: "mailstr.app",
      mailsUrl: "/mails",
      bridgeDomain: "mailstr.app",
      pgpKeyserver: "https://keys.openpgp.org",
    });
    expect(Object.keys(config).sort()).toEqual([...RUNTIME_KEYS].sort());
  });
});
