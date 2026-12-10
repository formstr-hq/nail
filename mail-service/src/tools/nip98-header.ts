import { createHash } from "node:crypto";
import { nip19 } from "nostr-tools";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";

/**
 * Print a NIP-98 Authorization header, for calling the account API by hand:
 *
 *   NIP98_SECRET=<nsec or hex> pnpm nip98 GET http://localhost:5070/api/workspace/seats
 *   curl -H "Authorization: $(NIP98_SECRET=… pnpm -s nip98 GET <url>)" <url>
 *
 * With a JSON body, pass it as the third argument (it is hashed into the
 * `payload` tag) and send the identical bytes with curl --data.
 * Valid for 60 seconds. Development only.
 */
const [method, url, body] = process.argv.slice(2);
const secret = process.env.NIP98_SECRET;
if (!method || !url || !secret) {
  console.error("usage: NIP98_SECRET=<nsec|hex> pnpm nip98 <METHOD> <URL> [json-body]");
  process.exit(1);
}
const sk = secret.startsWith("nsec1") ? (nip19.decode(secret).data as Uint8Array) : Uint8Array.from(Buffer.from(secret, "hex"));
const tags = [
  ["u", url],
  ["method", method.toUpperCase()],
];
if (body) tags.push(["payload", createHash("sha256").update(JSON.stringify(JSON.parse(body))).digest("hex")]);
const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, sk);
process.stderr.write(`signing as ${getPublicKey(sk)}\n`);
console.log(`Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`);
