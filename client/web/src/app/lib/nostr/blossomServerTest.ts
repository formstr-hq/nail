import { generateSecretKey, finalizeEvent, getPublicKey } from 'nostr-tools/pure'
import {
  createBlossomAuthorization,
  createFetchBlossomTransport,
  encryptFile,
  decryptFileBytes,
} from '@formstr/drive-sdk'
import type { File as DriveFile } from '@formstr/drive-sdk'

export type BlossomServerTestResult = { ok: true } | { ok: false; reason: string }

function trimServer(server: string): string {
  return server.replace(/\/+$/, '')
}

/**
 * Signs a BUD-01 `delete` authorization directly — `@formstr/drive-sdk`'s
 * `createBlossomAuthorization` only covers `upload`/`get` (the operations the
 * SDK itself needs), so this mirrors its shape by hand for the one extra verb
 * this probe needs.
 */
async function deleteAuthHeader(secretKey: Uint8Array, hash: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const event = finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [
        ['t', 'delete'],
        ['x', hash],
        ['expiration', String(now + 300)],
      ],
      content: 'Delete test blob',
    },
    secretKey,
  )
  return `Nostr ${btoa(JSON.stringify(event))}`
}

/**
 * Does this Blossom server accept encrypted uploads? A `HEAD /upload`
 * (BUD-06) capability check alone isn't enough — plenty of real servers
 * implement upload without implementing that probe endpoint, and the thing
 * that actually matters is whether it stores and returns our ciphertext
 * unmodified. So this uploads a small random encrypted blob with a
 * throwaway keypair, downloads it back, verifies the bytes round-trip, and
 * deletes it — leaving nothing behind either way.
 *
 * Called only after the user has explicitly confirmed the test (composer/
 * settings UI asks first) — it does perform real network requests.
 */
export async function testBlossomServer(server: string): Promise<BlossomServerTestResult> {
  const trimmed = trimServer(server)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'Not a valid URL' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Must be an https URL' }
  }

  const probe = crypto.getRandomValues(new Uint8Array(32))
  const encrypted = await encryptFile(probe)
  const secretKey = generateSecretKey()
  const pubkey = getPublicKey(secretKey)
  const signer = {
    async getPublicKey() {
      return pubkey
    },
    async signEvent(template: Parameters<typeof finalizeEvent>[0]) {
      return finalizeEvent(template, secretKey)
    },
  }
  const transport = createFetchBlossomTransport()

  try {
    await transport.upload({
      server: trimmed,
      bytes: encrypted.bytes,
      authorization: await createBlossomAuthorization(
        signer,
        'upload',
        [encrypted.blobHash],
        'Test upload',
        300,
        () => Math.floor(Date.now() / 1000),
      ),
    })
  } catch (e) {
    return { ok: false, reason: `Upload was refused: ${e instanceof Error ? e.message : String(e)}` }
  }

  try {
    const downloaded = await transport.download({
      server: trimmed,
      hash: encrypted.blobHash,
      expectedSize: encrypted.bytes.byteLength,
    })
    const file: DriveFile = {
      name: 'probe',
      type: 'application/octet-stream',
      parent: '',
      uploadedAt: 0,
      servers: [trimmed],
      encryptionKey: encrypted.encryptionKey,
      encryptionAlgorithm: 'aes-gcm',
      blobHash: encrypted.blobHash,
      unencryptedFileHash: encrypted.unencryptedFileHash,
      size: encrypted.size,
      chunkSize: encrypted.chunkSize,
    }
    const plaintext = await decryptFileBytes(downloaded, file)
    if (plaintext.length !== probe.length || !plaintext.every((b, i) => b === probe[i])) {
      return { ok: false, reason: 'The server returned different bytes than we uploaded' }
    }
  } catch (e) {
    return {
      ok: false,
      reason: `Could not read the test upload back: ${e instanceof Error ? e.message : String(e)}`,
    }
  } finally {
    // Best-effort: this is a throwaway keypair and a throwaway blob either
    // way, so a failed cleanup doesn't change the test's verdict.
    try {
      await fetch(`${trimmed}/${encrypted.blobHash}`, {
        method: 'DELETE',
        headers: { Authorization: await deleteAuthHeader(secretKey, encrypted.blobHash) },
      })
    } catch {
      // Ignored — see comment above.
    }
  }

  return { ok: true }
}
