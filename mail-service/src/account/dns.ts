import { randomBytes } from "node:crypto";

/**
 * The DNS records a workspace owner publishes, exactly as the backend builds
 * them (services/domainDns.ts `buildDnsRecords`). The DKIM value comes from
 * dkim.ts.
 */

export interface DnsRecord {
  name: string;
  type: string;
  value: string;
  priority?: number;
}

export function newDnsToken(): string {
  return `mailstr-verify-${randomBytes(16).toString("hex")}`;
}

export function buildDnsRecords(params: {
  domain: string;
  dnsToken: string;
  dkimTxtValue?: string | null;
  mailHost: string;
}): Record<"verify" | "mx" | "spf" | "dkim" | "dmarc", DnsRecord> {
  const { domain, dnsToken } = params;
  return {
    verify: { name: `_mailstr-verify.${domain}`, type: "TXT", value: dnsToken },
    mx: { name: domain, type: "MX", value: params.mailHost, priority: 10 },
    spf: { name: domain, type: "TXT", value: "v=spf1 mx ~all" },
    // Only claim a DKIM record when there is a key rspamd will sign with.
    dkim: {
      name: `dkim._domainkey.${domain}`,
      type: "TXT",
      value: params.dkimTxtValue ?? "v=DKIM1; k=rsa; p=<generated when the domain is verified>",
    },
    dmarc: { name: `_dmarc.${domain}`, type: "TXT", value: `v=DMARC1; p=reject; rua=mailto:postmaster@${domain}` },
  };
}
