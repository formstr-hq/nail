import { useState } from 'react'
import { FORMSTR_BLOSSOM_URL } from '@/app/lib/nostr/constants'

function serverLabel(server: string): string {
  return server === FORMSTR_BLOSSOM_URL ? 'Formstr' : server.replace(/^https?:\/\//, '')
}

/**
 * Says where this message's files will be uploaded, and lets the user leave
 * servers out. At least one always stays ticked.
 */
export function AttachmentServerPicker({
  servers,
  selected,
  disabled,
  onToggle,
}: {
  /** The user's attachment servers; null while loading. */
  servers: string[] | null
  selected: string[]
  disabled: boolean
  onToggle: (server: string) => void
}) {
  const [open, setOpen] = useState(false)
  if (!servers) {
    return (
      <p className="text-[10.5px] leading-relaxed text-subtle">
        Files are encrypted and uploaded when you send.
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-1.5 text-[10.5px] leading-relaxed text-subtle">
      <p className="break-words">
        Encrypted, then uploaded to{' '}
        <span className="text-foreground">
          {selected.map(serverLabel).join(', ') || 'no server'}
        </span>{' '}
        when you send.
        {servers.length > 1 && (
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            className="ml-1.5 font-medium text-foreground underline underline-offset-2"
          >
            {open ? 'Done' : 'Choose servers'}
          </button>
        )}
      </p>
      {open && servers.length > 1 && (
        <fieldset
          disabled={disabled}
          className="flex max-h-28 flex-col gap-1 overflow-y-auto rounded-md border border-border bg-muted px-2.5 py-2"
        >
          <legend className="sr-only">Upload this message&apos;s files to</legend>
          {servers.map((server) => {
            const checked = selected.includes(server)
            return (
              <label key={server} className="flex items-center gap-2 text-[11.5px] text-foreground">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={checked && selected.length === 1}
                  onChange={() => onToggle(server)}
                  className="h-3.5 w-3.5 flex-none accent-primary"
                />
                <span className="min-w-0 truncate" title={server}>
                  {serverLabel(server)}
                </span>
              </label>
            )
          })}
        </fieldset>
      )}
      {servers.length > 1 && selected.length === 1 && (
        <p>Only one copy will be kept. If that server goes down, the files can&apos;t be opened.</p>
      )}
    </div>
  )
}
