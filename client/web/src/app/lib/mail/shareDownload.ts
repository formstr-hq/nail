import type { FileEventStore } from '@formstr/drive-sdk'
import { getLocalRelay } from '@/app/lib/nostr/localRelay'

/**
 * Download the file behind a Formstr Drive share link without leaving the app.
 *
 * The link is all that is needed: it names the share event and carries the key
 * that opens it. Everything in it was chosen by the sender, so only secure
 * relays and servers are contacted, and never with the reader's identity.
 */

const isSecure = (url: string, protocol: 'wss:' | 'https:') => {
  try {
    return new URL(url).protocol === protocol
  } catch {
    return false
  }
}

/** Reads go through the app's own relay worker, plus the relays in the link. */
const readStore: FileEventStore = {
  observe: (filters, handlers, options) =>
    getLocalRelay().observe(filters, handlers, {
      ...options,
      relays: (options?.relays ?? []).filter((relay) => isSecure(relay, 'wss:')),
    }),
  publishEvent: () => Promise.reject(new Error('Share links are read-only')),
}

export async function downloadSharedFile(shareUrl: string): Promise<Uint8Array> {
  const { createFetchBlossomTransport, downloadFile, resolveShare, ShareNotFoundError } =
    await import('@formstr/drive-sdk')

  let share: Awaited<ReturnType<typeof resolveShare>>
  try {
    share = await resolveShare(shareUrl, { store: readStore })
  } catch (error) {
    if (error instanceof ShareNotFoundError) {
      throw new Error(
        'Could not find this file. The link may have expired, or your connection may be down. Try again in a moment.',
        { cause: error },
      )
    }
    throw error
  }
  if (share.kind === 'revoked') throw new Error('The sender has stopped sharing this file.')

  const servers = share.file.servers.filter((server) => isSecure(server, 'https:'))
  if (!servers.length) throw new Error('This file has no secure server to download from.')
  try {
    // Tries each server in turn, and checks the file against its hashes.
    const blob = await downloadFile(
      { ...share.file, servers },
      {
        transport: createFetchBlossomTransport((input, init) =>
          fetch(input, { ...init, referrerPolicy: 'no-referrer' }),
        ),
      },
    )
    return new Uint8Array(await blob.arrayBuffer())
  } catch (error) {
    const hosts = servers.map((server) => new URL(server).host).join(', ')
    throw new Error(
      `Could not download this file from ${hosts}. It may have been removed, or the server may be down.`,
      { cause: error },
    )
  }
}
