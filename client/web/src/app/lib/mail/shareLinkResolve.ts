import { decryptFileBytes, decryptSharedFileMetadata } from '@formstr/drive-sdk'
import { queryLocal } from '@/app/lib/nostr/localRelay'
import { DEFAULT_RELAYS } from '@/app/lib/nostr/constants'
import type { ShareLinkTarget } from './shareLink'

/**
 * Resolves a share link (see `shareLink.ts`) all the way to plaintext bytes —
 * fetches the shared-file metadata event off Nostr, decrypts it with the
 * link's key to recover the drive-sdk `File` object, then downloads and
 * decrypts the blob it points at.
 *
 * This is what makes the attachments.txt route "seamless" (per instruction):
 * a reader never sees a literal text file full of links — `resolveAttachment`
 * calls this transparently for any attachment built from one, exactly like
 * it already does for a direct `imeta`-tag attachment.
 */
export async function resolveSharedFileAttachment(
  target: ShareLinkTarget,
  decryptionKey: string,
): Promise<Uint8Array> {
  const relays = target.relays?.length ? target.relays : DEFAULT_RELAYS
  const events = await queryLocal(
    [{ kinds: [target.kind], authors: [target.pubkey], '#d': [target.identifier], limit: 1 }],
    { relays },
  )
  if (!events.length) {
    throw new Error('Could not find the shared file — its Nostr event was not found on the expected relays.')
  }
  const latest = events.sort((a, b) => b.created_at - a.created_at)[0]

  const file = decryptSharedFileMetadata(latest.content, decryptionKey)

  const errors: string[] = []
  for (const server of file.servers) {
    try {
      const res = await fetch(`${server.replace(/\/+$/, '')}/${file.blobHash}`, {
        referrerPolicy: 'no-referrer',
      })
      if (!res.ok) throw new Error(`refused the download (${res.status})`)
      const blob = new Uint8Array(await res.arrayBuffer())
      return await decryptFileBytes(blob, file)
    } catch (e) {
      errors.push(`${server}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  throw new Error(`Could not download the shared file from any server.\n${errors.join('\n')}`)
}
