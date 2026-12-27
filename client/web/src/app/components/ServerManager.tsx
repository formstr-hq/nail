import { useState } from 'react'
import { Button, IconButton } from '@/app/components/ui/Button'
import { AlertIcon, ExternalLinkIcon, PlusIcon, XIcon } from '@/app/components/ui/icons'
import {
  BLOSSOM_PUBLIC_INDEX_URL,
  RELAY_PUBLIC_INDEX_URL,
  normalizeAttachmentServer,
  normalizeMailServer,
  normalizeServerUrl,
} from '@/app/lib/servers'


const inputClass =
  'h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-[12px] text-foreground placeholder:text-subtle focus:outline-none'

type ServerKind = 'mail' | 'attachments'

const COPY: Record<
  ServerKind,
  {
    noun: string
    placeholder: string
    invalid: string
    duplicate: string
    defaultDescription: string
    indexUrl: string
    indexLabel: string
    normalize: (raw: string) => string | null
  }
> = {
  mail: {
    noun: 'mail',
    placeholder: 'wss://relay.example.com',
    invalid: 'Enter a server address starting with wss://',
    duplicate: 'That server is already in the list',
    defaultDescription:
      'Run by Formstr. Recommended for reliable delivery and easy recovery on every device.',
    indexUrl: RELAY_PUBLIC_INDEX_URL,
    indexLabel: 'Browse public mail servers',
    normalize: normalizeMailServer,
  },
  attachments: {
    noun: 'attachment',
    placeholder: 'https://blossom.example.com',
    invalid: 'Enter a server address starting with https://',
    duplicate: 'That server is already in the list',
    defaultDescription:
      'Run by Formstr. Recommended for reliable attachment storage and easy recovery.',
    indexUrl: BLOSSOM_PUBLIC_INDEX_URL,
    indexLabel: 'Browse public attachment servers',
    normalize: normalizeAttachmentServer,
  },
}

/**
 * Edit the servers that store a user's mail or attachments.
 *
 * Formstr's server is the default and is on until explicitly turned off. The
 * UI never uses protocol names: it asks which server should store the user's
 * mail/attachments and explains the reliability trade-off of turning the
 * default off.
 */
export function ServerManager({
  kind,
  defaultServer,
  defaultEnabled,
  onDefaultChange,
  extras,
  onExtrasChange,
}: {
  kind: ServerKind
  /** The recommended default server address. */
  defaultServer: string
  /** True unless the user explicitly turned the default off. */
  defaultEnabled: boolean
  onDefaultChange: (enabled: boolean) => void
  /** User-added servers, excluding the default server. */
  extras: string[]
  onExtrasChange: (extras: string[]) => void
}) {
  const copy = COPY[kind]
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  function addServer() {
    const url = copy.normalize(draft)
    if (!url) {
      setError(copy.invalid)
      return
    }
    const all = [defaultServer, ...extras].map((s) => normalizeServerUrl(s).toLowerCase())
    if (all.includes(url.toLowerCase())) {
      setError(copy.duplicate)
      return
    }
    onExtrasChange([...extras, url])
    setDraft('')
    setError('')
  }

  return (
    <div className="flex flex-col gap-3">
      <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border bg-card px-3 py-2.5">
        <input
          type="checkbox"
          checked={defaultEnabled}
          onChange={(e) => onDefaultChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 flex-none accent-primary"
          aria-label={`Use Formstr's default ${copy.noun} server`}
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-medium text-foreground">Formstr</span>
            <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              Recommended
            </span>
          </span>
          <span className="mt-0.5 block break-all font-mono text-[11px] text-muted-foreground">
            {defaultServer}
          </span>
          <span className="mt-1 block text-[11px] leading-relaxed text-subtle">
            {copy.defaultDescription}
          </span>
        </span>
      </label>

      {!defaultEnabled && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2"
        >
          <AlertIcon className="mt-px h-3.5 w-3.5 flex-none text-destructive" />
          <p className="text-[11.5px] leading-relaxed text-destructive">
            <strong>Reliability warning:</strong> without Formstr&apos;s default server, your{' '}
            {copy.noun === 'mail' ? 'messages' : 'attachments'} could become unavailable if your
            other server goes offline.{' '}
            {extras.length === 0
              ? 'Add at least one other server before continuing.'
              : 'Keep at least one reliable backup server in your list.'}
          </p>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <span className="eyebrow">Other servers</span>
        <ul className="flex flex-col gap-1">
          {extras.length === 0 && (
            <li className="text-[11.5px] text-subtle">No other servers added.</li>
          )}
          {extras.map((server) => (
            <li
              key={server}
              className="flex items-center gap-2 rounded-md border border-input bg-muted px-3 py-1.5"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{server}</span>
              <IconButton
                title={`Remove ${server}`}
                onClick={() => onExtrasChange(extras.filter((x) => x !== server))}
              >
                <XIcon className="h-3.5 w-3.5" />
              </IconButton>
            </li>
          ))}
        </ul>

        <div className="flex items-center gap-2">
          <input
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              if (error) setError('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                addServer()
              }
            }}
            placeholder={copy.placeholder}
            aria-label={`Add another ${copy.noun} server`}
            className={inputClass}
          />
          <Button onClick={addServer} disabled={!draft.trim()} className="flex-none">
            <PlusIcon className="h-3.5 w-3.5" />
            Add
          </Button>
        </div>

        {error && <p className="text-[11.5px] text-destructive">{error}</p>}

        <a
          href={copy.indexUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 self-start text-[11.5px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          {copy.indexLabel}
          <ExternalLinkIcon className="h-3 w-3" />
        </a>
      </div>
    </div>
  )
}
