import type { ProtocolSigner } from '@protocol'
import type { FileSigner } from '@formstr/drive-sdk'
import { formatSize } from './attachments'

/**
 * Most a single message may carry. Files are held in memory while they are
 * encrypted, so an unbounded pick could take the tab down.
 */
export const MAX_ATTACHMENTS_BYTES = 100 * 1024 * 1024

/** Why these files cannot be sent together, or null when they can. */
export function attachmentLimitError(sizes: readonly number[]): string | null {
  const total = sizes.reduce((sum, size) => sum + size, 0)
  if (total <= MAX_ATTACHMENTS_BYTES) return null
  return (
    `Attachments can be up to ${formatSize(MAX_ATTACHMENTS_BYTES)} per message, ` +
    `and these add up to ${formatSize(total)}. Remove a file or send them separately.`
  )
}

export interface PendingAttachment {
  filename: string
  contentType: string
  data: Uint8Array
}

export interface AttachmentUploadProgress {
  /** 1-based position of this file in the send. */
  index: number
  total: number
  filename: string
  phase: 'encrypting' | 'uploading' | 'done'
  /** Uploaded / total ciphertext bytes while uploading. */
  uploadedBytes?: number
  totalBytes?: number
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

export interface UploadedAttachment extends UploadedAttachmentMeta {
  /** Every server that accepted the ciphertext. */
  servers: string[]
  chunkSize: number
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

/**
 * Stand-in for a file that is not uploaded yet, as long as the real one will
 * be, so the message size can be checked before uploading anything.
 */
export function placeholderUpload(
  attachment: PendingAttachment,
  servers: readonly string[],
): UploadedAttachment {
  const hash = '0'.repeat(64)
  const longest = servers.reduce((a, b) => (b.length > a.length ? b : a), '')
  return {
    url: `${longest}/${hash}`,
    filename: attachment.filename.trim() || 'attachment',
    contentType: attachment.contentType.trim() || 'application/octet-stream',
    encryptionKey: hash,
    blobHash: hash,
    unencryptedFileHash: hash,
    size: attachment.data.byteLength,
    chunkSize: 0,
    servers: [...servers],
  }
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
 * Best-effort removal of uploaded blobs after a send that never went out. The
 * uploader signs, once for all files. A server may refuse; what is left behind
 * is ciphertext nobody holds a key to, so failures are not worth surfacing.
 */
export async function deleteUploadedBlobs(
  hashes: readonly string[],
  options: { servers: readonly string[]; signer: ProtocolSigner },
): Promise<void> {
  if (hashes.length === 0) return
  try {
    const { createBlossomAuthorization, createFetchBlossomTransport } = await import(
      '@formstr/drive-sdk'
    )
    const transport = createFetchBlossomTransport()
    if (!transport.delete) return
    const authorization = await createBlossomAuthorization(
      signerFor(options.signer),
      'delete',
      hashes,
      'Delete unsent Mailstr attachments',
      600,
      () => Math.floor(Date.now() / 1000),
    )
    await Promise.allSettled(
      options.servers.flatMap((server) =>
        hashes.map((hash) => transport.delete!({ server, hash, authorization })),
      ),
    )
  } catch (error) {
    console.warn('[mail] could not remove unsent attachments:', messageFrom(error))
  }
}

/**
 * Encrypt each attachment with the drive-sdk's NIP-FS format and upload the
 * ciphertext to the user's chosen attachment servers. If any file fails, or the
 * send is cancelled, everything uploaded so far is removed again.
 */
export async function uploadMailAttachments(
  attachments: readonly PendingAttachment[],
  options: {
    servers: readonly string[]
    signer: ProtocolSigner
    signal?: AbortSignal
    onProgress?: (progress: AttachmentUploadProgress) => void
  },
): Promise<UploadedAttachment[]> {
  if (attachments.length === 0) return []
  if (options.servers.length === 0) {
    throw new Error('Choose an attachment server in Settings before sending attachments.')
  }

  const { encryptFile, uploadEncryptedFile, createFetchBlossomTransport } = await import(
    '@formstr/drive-sdk'
  )
  const signer = signerFor(options.signer)
  const transport = createFetchBlossomTransport()
  const uploaded: UploadedAttachment[] = []
  // Includes the blob in flight: a cancelled replicate may already have landed
  // on some servers without telling us which.
  const attempted: string[] = []

  for (const [offset, attachment] of attachments.entries()) {
    const index = offset + 1
    const total = attachments.length
    const filename = attachment.filename.trim() || 'attachment'
    const contentType = attachment.contentType.trim() || 'application/octet-stream'
    try {
      options.signal?.throwIfAborted()
      options.onProgress?.({ index, total, filename, phase: 'encrypting' })
      const encrypted = await encryptFile(attachment.data)
      options.signal?.throwIfAborted()
      attempted.push(encrypted.blobHash)
      // Emit an immediate uploading state too: XHR upload progress is not
      // guaranteed to fire (and never does on tiny local uploads), but the
      // request is already in flight and the user should see that.
      options.onProgress?.({
        index,
        total,
        filename,
        phase: 'uploading',
        uploadedBytes: 0,
        totalBytes: encrypted.bytes.byteLength * options.servers.length,
      })
      const upload = await uploadEncryptedFile(encrypted, {
        signer,
        transport,
        servers: options.servers,
        // Store a copy on every selected server so one outage does not lose the
        // file; the metadata points at the first server that accepted it.
        strategy: 'replicate',
        onProgress: (progress) =>
          options.onProgress?.({
            index,
            total,
            filename,
            phase: 'uploading',
            uploadedBytes: progress.completedBytes,
            totalBytes: progress.totalBytes,
          }),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const primary = upload.landed[0]
      if (!primary) throw new Error('No attachment server accepted the upload')
      const url = `${primary.replace(/\/+$/, '')}/${encrypted.blobHash}`
      uploaded.push({
        url,
        filename,
        contentType,
        encryptionKey: encrypted.encryptionKey,
        blobHash: encrypted.blobHash,
        unencryptedFileHash: encrypted.unencryptedFileHash,
        size: encrypted.size,
        chunkSize: encrypted.chunkSize,
        servers: upload.landed,
      })
      options.onProgress?.({ index, total, filename, phase: 'done' })
    } catch (error) {
      void deleteUploadedBlobs(attempted, options)
      if (options.signal?.aborted) throw error
      throw new Error(`Could not upload attachment "${filename}": ${messageFrom(error)}`)
    }
  }

  return uploaded
}
