import type { ProtocolSigner } from '@protocol'
import type { FileSigner } from '@formstr/drive-sdk'

export interface PendingAttachment {
  filename: string
  contentType: string
  data: Uint8Array
}

export interface UploadedAttachmentMeta {
  url: string
  filename: string
  contentType: string
  encryptionKey: string
  blobHash: string
  unencryptedFileHash: string
  size: number
}

/**
 * Build the NIP-92 `imeta` tag the reader parses back into an attachment.
 * Uses the NIP-FS (drive-sdk segmented AES-GCM) fields: `x`/`ox`/`size` and
 * `decryption-key` (no `decryption-nonce`).
 */
export function buildImetaTag(meta: UploadedAttachmentMeta): string[] {
  return [
    'imeta',
    `url ${meta.url}`,
    `filename ${meta.filename}`,
    `m ${meta.contentType}`,
    `size ${meta.size}`,
    `x ${meta.blobHash}`,
    `ox ${meta.unencryptedFileHash}`,
    `decryption-key ${meta.encryptionKey}`,
  ]
}

function signerFor(protocolSigner: ProtocolSigner): FileSigner {
  let pubkeyPromise: Promise<string> | undefined
  const getPublicKey = () => (pubkeyPromise ??= protocolSigner.getPublicKey())
  return {
    getPublicKey,
    signEvent: async (template) =>
      protocolSigner.signEvent({ ...template, pubkey: await getPublicKey() }),
  }
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Encrypt each attachment with the drive-sdk's NIP-FS format and upload the
 * ciphertext to the user's chosen attachment servers. Returns one `imeta` tag
 * per file for the mail rumor; the same tags are carried on every recipient's
 * wrap so any Mailstr reader can fetch the file from its Blossom server.
 */
export async function uploadMailAttachments(
  attachments: readonly PendingAttachment[],
  options: {
    servers: readonly string[]
    signer: ProtocolSigner
    signal?: AbortSignal
  },
): Promise<string[][]> {
  if (attachments.length === 0) return []
  if (options.servers.length === 0) {
    throw new Error('Choose an attachment server in Settings before sending attachments.')
  }

  const { encryptFile, uploadEncryptedFile, createFetchBlossomTransport } = await import(
    '@formstr/drive-sdk'
  )
  const signer = signerFor(options.signer)
  const transport = createFetchBlossomTransport()
  const tags: string[][] = []

  for (const attachment of attachments) {
    const filename = attachment.filename.trim() || 'attachment'
    const contentType = attachment.contentType.trim() || 'application/octet-stream'
    try {
      const encrypted = await encryptFile(attachment.data)
      const upload = await uploadEncryptedFile(encrypted, {
        signer,
        transport,
        servers: options.servers,
        // Store a copy on every selected server so one outage does not lose the
        // file; the metadata points at the first server that accepted it.
        strategy: 'replicate',
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const primary = upload.landed[0]
      if (!primary) throw new Error('No attachment server accepted the upload')
      const url = `${primary.replace(/\/+$/, '')}/${encrypted.blobHash}`
      tags.push(
        buildImetaTag({
          url,
          filename,
          contentType,
          encryptionKey: encrypted.encryptionKey,
          blobHash: encrypted.blobHash,
          unencryptedFileHash: encrypted.unencryptedFileHash,
          size: encrypted.size,
        }),
      )
    } catch (error) {
      throw new Error(`Could not upload attachment "${filename}": ${messageFrom(error)}`)
    }
  }

  return tags
}
