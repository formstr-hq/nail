import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ProtocolSigner } from '@protocol'

const driveMocks = vi.hoisted(() => ({
  encryptFile: vi.fn(),
  uploadEncryptedFile: vi.fn(),
  deleteBlob: vi.fn(async () => {}),
  createBlossomAuthorization: vi.fn(async () => 'Nostr auth'),
  createFetchBlossomTransport: vi.fn(() => ({ delete: driveMocks.deleteBlob })),
}))

vi.mock('@formstr/drive-sdk', () => driveMocks)

import { buildImetaTag, uploadMailAttachments } from './attachmentUpload'

const signer: ProtocolSigner = {
  getPublicKey: vi.fn(async () => 'a'.repeat(64)),
  nip44Encrypt: vi.fn(),
  nip44Decrypt: vi.fn(),
  signEvent: vi.fn(async (event) => ({ ...event, id: 'id', sig: 'sig' })),
}

beforeEach(() => {
  driveMocks.deleteBlob.mockClear()
  driveMocks.encryptFile.mockReset()
  driveMocks.uploadEncryptedFile.mockReset()
  driveMocks.encryptFile.mockResolvedValue({
    bytes: new Uint8Array([1, 2, 3]),
    blobHash: 'b'.repeat(64),
    encryptionKey: 'c'.repeat(64),
    unencryptedFileHash: 'd'.repeat(64),
    size: 3,
    chunkSize: 65536,
  })
  driveMocks.uploadEncryptedFile.mockResolvedValue({
    landed: ['https://blossom.example', 'https://backup.example'],
    failures: [],
  })
})

describe('buildImetaTag', () => {
  it('writes the NIP-FS fields the reader parses', () => {
    const tag = buildImetaTag({
      url: 'https://blossom.example/blob',
      filename: 'notes.txt',
      contentType: 'text/plain',
      encryptionKey: 'c'.repeat(64),
      blobHash: 'b'.repeat(64),
      unencryptedFileHash: 'd'.repeat(64),
      size: 42,
    })
    expect(tag).toEqual([
      'imeta',
      'url https://blossom.example/blob',
      'filename notes.txt',
      'm text/plain',
      'size 42',
      `x ${'b'.repeat(64)}`,
      `ox ${'d'.repeat(64)}`,
      `decryption-key ${'c'.repeat(64)}`,
    ])
  })
})

describe('uploadMailAttachments', () => {
  it('encrypts, uploads to every selected server, and builds one imeta per file', async () => {
    const uploaded = await uploadMailAttachments(
      [{ filename: 'notes.txt', contentType: 'text/plain', data: new Uint8Array([1, 2, 3]) }],
      { servers: ['https://blossom.example', 'https://backup.example'], signer },
    )

    expect(uploaded).toHaveLength(1)
    expect(uploaded[0].servers).toEqual(['https://blossom.example', 'https://backup.example'])
    expect(buildImetaTag(uploaded[0])).toContain('url https://blossom.example/' + 'b'.repeat(64))
    expect(driveMocks.uploadEncryptedFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        servers: ['https://blossom.example', 'https://backup.example'],
        strategy: 'replicate',
      }),
    )
    const uploadSigner = driveMocks.uploadEncryptedFile.mock.calls[0][1].signer as {
      signEvent: (e: { kind: number }) => Promise<unknown>
    }
    await uploadSigner.signEvent({ kind: 24242 })
    expect(signer.signEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 24242, pubkey: 'a'.repeat(64) }),
    )
  })

  it('reports encrypting, uploading and done progress', async () => {
    driveMocks.uploadEncryptedFile.mockImplementation(async (_encrypted, ctx) => {
      ctx.onProgress?.({ operation: 'upload', completedBytes: 2, totalBytes: 3 })
      return { landed: ['https://blossom.example'], failures: [] }
    })
    const progress: unknown[] = []
    await uploadMailAttachments(
      [{ filename: 'notes.txt', contentType: 'text/plain', data: new Uint8Array([1, 2, 3]) }],
      {
        servers: ['https://blossom.example'],
        signer,
        onProgress: (p) => progress.push(p),
      },
    )
    expect(progress).toEqual([
      { index: 1, total: 1, filename: 'notes.txt', phase: 'encrypting' },
      {
        index: 1,
        total: 1,
        filename: 'notes.txt',
        phase: 'uploading',
        uploadedBytes: 0,
        totalBytes: 3,
      },
      {
        index: 1,
        total: 1,
        filename: 'notes.txt',
        phase: 'uploading',
        uploadedBytes: 2,
        totalBytes: 3,
      },
      { index: 1, total: 1, filename: 'notes.txt', phase: 'done' },
    ])
  })

  it('removes blobs from every server when cancelled mid-upload', async () => {
    const abort = new AbortController()
    driveMocks.uploadEncryptedFile.mockImplementation(async () => {
      abort.abort()
      throw abort.signal.reason
    })
    await expect(
      uploadMailAttachments(
        [{ filename: 'a.txt', contentType: 'text/plain', data: new Uint8Array([1]) }],
        {
          servers: ['https://blossom.example', 'https://backup.example'],
          signer,
          signal: abort.signal,
        },
      ),
    ).rejects.toThrow(/aborted/i)
    await vi.waitFor(() => expect(driveMocks.deleteBlob).toHaveBeenCalledTimes(2))
  })

  it('fails clearly when no attachment server is configured', async () => {
    await expect(
      uploadMailAttachments(
        [{ filename: 'a.txt', contentType: 'text/plain', data: new Uint8Array([1]) }],
        { servers: [], signer },
      ),
    ).rejects.toThrow(/attachment server/i)
  })

  it('names the file when a server refuses the upload', async () => {
    driveMocks.uploadEncryptedFile.mockRejectedValue(new Error('all servers failed'))
    await expect(
      uploadMailAttachments(
        [{ filename: 'photo.jpg', contentType: 'image/jpeg', data: new Uint8Array([1]) }],
        { servers: ['https://blossom.example'], signer },
      ),
    ).rejects.toThrow(/photo\.jpg.*all servers failed/i)
  })
})
