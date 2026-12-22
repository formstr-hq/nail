import { useMailStore } from '@/app/store/mail'
import { useAccountStore } from '@/app/store/account'
import { useMailActions } from '@/app/hooks/useMailActions'
import { useSenderIdentity } from '@/app/hooks/useSenderIdentity'
import { useEffectiveSenders } from '@/app/hooks/useEffectiveSenders'
import { matchesAlias } from '@/app/lib/mail/aliasFilter'
import { showsSigningKey } from '@/app/lib/mail/senderProof'
import type { Email, EmailFolder } from '@/app/types/mail'
import { useSettingsStore } from '@/app/store/settings'
import { foldersOf, resolveFolder } from '@/app/lib/mail/folders'
import type { InboxStatus } from '@/app/hooks/useInbox'
import { useMemo, useState } from 'react'
import { cx } from '@/app/components/ui/cx'
import { SenderProofLine } from '@/app/components/ui/SenderProof'
import { SearchIcon, InboxIcon, AlertIcon, RefreshIcon, LockIcon } from '@/app/components/ui/icons'
import { Button, IconButton } from '@/app/components/ui/Button'
import { ConfirmButton } from '@/app/components/ui/ConfirmButton'

const FOLDER_LABEL: Record<EmailFolder, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
}

/** What an empty folder should say. Each one names the action that fills it. */
const EMPTY_COPY: Record<EmailFolder, { title: string; body: string }> = {
  inbox: {
    title: 'No mail yet',
    body: 'Messages sent to your address land here. Share your address to get started.',
  },
  sent: { title: 'Nothing sent yet', body: 'Messages you send will be kept here.' },
  archive: { title: 'Archive is empty', body: 'Messages you archive are filed here.' },
  spam: { title: 'No spam', body: 'Messages marked as spam are held here.' },
  trash: { title: 'Trash is empty', body: 'Deleted messages wait here before they go.' },
}

function formatDate(ts: number): string {
  const d = new Date(ts * 1000)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  }
  return d.toLocaleDateString([], { year: 'numeric', month: 'short' })
}

function EmailRow({ email, read, selected }: { email: Email; read: boolean; selected: boolean }) {
  const setSelected = useMailStore((s) => s.setSelected)
  const { markRead } = useMailActions()
  // Live sender identity: a bridge/NIP-05 verdict that lands after this row
  // first painted must update it, so it is derived here per row, not frozen
  // on the stored email.
  const { proof, from } = useSenderIdentity(email)

  function handleClick() {
    setSelected(email.id)
    markRead(email.id)
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-current={selected ? 'true' : undefined}
      className={cx(
        'w-full border-b border-l-2 border-b-border px-3.5 py-2.5 text-left',
        'transition-colors duration-[120ms]',
        selected
          ? 'border-l-primary bg-accent'
          : read
            ? 'border-l-transparent hover:bg-accent/50'
            : 'border-l-primary/40 hover:bg-accent/50',
      )}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span
          className={cx(
            'truncate text-[12.5px]',
            read ? 'font-medium text-foreground' : 'font-bold text-foreground',
            // A sender shown by key is rendered as one.
            showsSigningKey(proof) && 'font-mono text-[11.5px]',
          )}
        >
          {from.name || from.address}
        </span>
        <span className="flex-none font-mono text-[10px] tabular-nums text-subtle">
          {formatDate(email.timestamp)}
        </span>
      </div>

      <div
        className={cx(
          'mt-px flex items-center gap-1 truncate text-[12.5px]',
          read ? 'text-muted-foreground' : 'font-semibold text-foreground',
        )}
      >
        {/* An end-to-end encrypted body: a green closed lock before the
            subject. The subject itself travels in the clear (headers are not
            PGP-protected), so this marks the CONTENT's protection, and the
            tooltip says exactly that rather than implying more. */}
        {email.body.includes('-----BEGIN PGP MESSAGE-----') && (
          <span
            title="End-to-end encrypted"
            aria-label="End-to-end encrypted"
            className="flex-none text-emerald-600 dark:text-emerald-500"
          >
            <LockIcon className="h-3 w-3" />
          </span>
        )}
        <span className="truncate">{email.subject}</span>
      </div>

      {(email.remote && !email.remote.loaded
        ? 'Large message stored remotely'
        : email.body.trim().slice(0, 240)) && (
        <div className="mt-px truncate text-[11.5px] text-subtle">
          {email.remote && !email.remote.loaded
            ? 'Large message stored remotely'
            : email.body.trim().slice(0, 240)}
        </div>
      )}

      {email.partial && (
        <div className="mt-0.5 font-mono text-[10px] text-subtle">
          Receiving {email.partial.have}/{email.partial.total} parts…
        </div>
      )}

      <div className="mt-1.5">
        <SenderProofLine proof={proof} />
      </div>
    </button>
  )
}

/** Centred message for the three non-list states. Same shape each time. */
function ListState({
  icon,
  title,
  body,
  action,
}: {
  icon: React.ReactNode
  title: string
  body: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 py-12 text-center">
      <div className="text-subtle">{icon}</div>
      <p className="text-[13px] font-semibold text-foreground">{title}</p>
      <p className="max-w-[34ch] text-[11.5px] leading-relaxed text-muted-foreground">{body}</p>
      {action}
    </div>
  )
}

export function EmailList({ status, onRetry }: { status: InboxStatus; onRetry: () => void }) {
  const {
    emails,
    mailState,
    folder,
    selectedId,
    query,
    setQuery,
    inboxFilter,
    selectionClearedReason,
    clearSelectionClearedReason,
  } = useMailStore()
  const myPubkey = useAccountStore((s) => s.account?.pubkey)
  const settings = useSettingsStore((s) => s.settings)
  const folders = useMemo(() => foldersOf(settings), [settings])
  const folderLabel =
    folders.find((f) => f.id === folder)?.name ??
    FOLDER_LABEL[folder as EmailFolder] ??
    folder
  const emptyCopy = EMPTY_COPY[folder as EmailFolder] ?? {
    title: 'Nothing here',
    body: 'No messages in this folder.',
  }
  const effectiveFrom = useEffectiveSenders()
  const { deleteForever } = useMailActions()
  // Spin the icon briefly on tap so the refresh reads as "doing something" even
  // when the cache answers instantly and nothing visibly changes.
  const [refreshing, setRefreshing] = useState(false)
  function handleRefresh() {
    onRetry()
    setRefreshing(true)
    setTimeout(() => setRefreshing(false), 800)
  }

  const inFolder = useMemo(
    () =>
      Object.values(emails)
        .filter((e) => {
          // Scope to the selected alias first, so every folder count and list
          // reflects the inbox the user picked.
          if (!matchesAlias(e, inboxFilter, effectiveFrom.get(e.id))) return false
          const flags = mailState[e.id]
          // One resolver for the whole spec: explicit folder (including an
          // explicit 'inbox' override), then the first matching folder by
          // position. Spam is an ordinary match, not a label.
          const resolved = resolveFolder(e, flags, folders)
          if (resolved) return folder === resolved
          // Unfiled: the natural mailbox. Sent = the self-copy we wrap to
          // ourselves; Inbox = everything else.
          if (folder === 'sent') return e.senderPubkey === myPubkey
          if (folder === 'inbox') return e.senderPubkey !== myPubkey
          return false
        })
        .sort((a, b) => b.timestamp - a.timestamp),
    [emails, mailState, folder, folders, inboxFilter, myPubkey, effectiveFrom],
  )

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return inFolder
    // Search the raw header text: the derived sender may be the npub for an
    // unbacked message, and a user searching the name they saw in the list
    // should still find it. `aliasFilter`/contacts use the effective sender.
    return inFolder.filter((e) =>
      [e.subject, e.body, e.fromHeader.name ?? '', e.fromHeader.address]
        .join(' ')
        .toLowerCase()
        .includes(needle),
    )
  }, [inFolder, query])

  const readOf = (e: Email) => mailState[e.id]?.read ?? e.read
  const unread = inFolder.filter((e) => !readOf(e)).length

  return (
    <div className="flex h-full flex-col overflow-hidden bg-surface-list">
      <header className="border-b border-border px-3.5 py-3">
        <div className="flex items-center justify-between gap-2 pb-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="eyebrow flex-none">{folderLabel}</span>
            {inboxFilter && (
              <span
                className="min-w-0 truncate font-mono text-[10px] text-subtle"
                title={inboxFilter}
              >
                {inboxFilter}
              </span>
            )}
          </div>
          <div className="flex flex-none items-center gap-2">
            {unread > 0 && (
              <span className="font-mono text-[10px] font-semibold tabular-nums text-primary">
                {unread} unread
              </span>
            )}
            {folder === 'trash' && inFolder.length > 0 && (
              // Scoped to the alias in view (inFolder), like every other count
              // and list in this folder: what you see is what gets purged.
              <ConfirmButton
                size="sm"
                label="Empty trash"
                confirmLabel={`Delete ${inFolder.length} forever?`}
                title="Permanently delete every message in this trash view"
                onConfirm={() => {
                  for (const e of inFolder) deleteForever(e.id)
                }}
              />
            )}
            <IconButton title="Refresh mail" onClick={handleRefresh}>
              <RefreshIcon className={cx('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            </IconButton>
          </div>
        </div>
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search mail"
            aria-label={`Search ${folderLabel}`}
            className="h-8 w-full rounded-md border border-border bg-card pl-8 pr-2.5 text-[12px] text-foreground placeholder:text-subtle focus:outline-none"
          />
        </div>
      </header>

      {selectionClearedReason === 'deleted' && (
        <div className="flex items-start gap-2 border-b border-border bg-muted/40 px-3.5 py-2">
          <AlertIcon className="mt-px h-3.5 w-3.5 flex-none text-muted-foreground" />
          <p className="flex-1 text-[11.5px] leading-relaxed text-muted-foreground">
            The open message was deleted on another device, so it was removed here too.
          </p>
          <button
            type="button"
            onClick={clearSelectionClearedReason}
            className="flex-none text-[11.5px] font-semibold text-primary"
          >
            Dismiss
          </button>
        </div>
      )}

      {status.phase === 'error' ? (
        <ListState
          icon={<AlertIcon className="h-6 w-6" />}
          title="Can't reach your mail server"
          body={status.message}
          action={
            <Button size="sm" onClick={onRetry} className="mt-1">
              Try again
            </Button>
          }
        />
      ) : filtered.length > 0 ? (
        <div className="flex-1 overflow-y-auto">
          {filtered.map((email) => (
            <EmailRow
              key={email.id}
              email={email}
              read={readOf(email)}
              selected={selectedId === email.id}
            />
          ))}
        </div>
      ) : query.trim() ? (
        <ListState
          icon={<SearchIcon className="h-6 w-6" />}
          title="No matches"
          body={`Nothing in ${folderLabel} matches “${query.trim()}”.`}
          action={
            <Button size="sm" onClick={() => setQuery('')} className="mt-1">
              Clear search
            </Button>
          }
        />
      ) : status.phase === 'connecting' || status.decoding > 0 ? (
        <ListState
          icon={<InboxIcon className="h-6 w-6 animate-pulse" />}
          title={status.phase === 'connecting' ? 'Connecting to your mail server' : 'Reading your mail'}
          body={
            status.decoding > 0
              ? // Each wrap costs a signer call, so this is genuinely slow
                // behind a bunker. Naming the count makes the wait legible.
                `Decrypting ${status.decoding} ${status.decoding === 1 ? 'message' : 'messages'}. Each one is unsealed with your key.`
              : 'Looking for your mail.'
          }
        />
      ) : (
        <ListState
          icon={<InboxIcon className="h-6 w-6" />}
          title={emptyCopy.title}
          body={emptyCopy.body}
        />
      )}
    </div>
  )
}
