import { useState } from 'react'
import { Button, IconButton } from '@/app/components/ui/Button'
import { XIcon, PlusIcon } from '@/app/components/ui/icons'

const inputClass =
  'h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-[12px] text-foreground placeholder:text-subtle focus:outline-none'

function normalizeServer(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'https:') return null
    return trimmed
  } catch {
    return null
  }
}

/**
 * Edit a list of Blossom server URLs — add, remove, validate. Mirrors
 * `RelayManager` exactly, for the same reason: shared by the onboarding
 * step and the Settings "Attachments" section so both read and write the
 * list the same way. Unlike relays, only one server is expected in
 * practice (the send path uses the first-success-wins order), but the list
 * shape leaves room for a fallback.
 */
export function BlossomServerManager({
  servers,
  onChange,
}: {
  servers: string[]
  onChange: (servers: string[]) => void
}) {
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  function addServer() {
    const url = normalizeServer(draft)
    if (!url) {
      setError('Enter an https:// Blossom server URL')
      return
    }
    if (servers.some((s) => s.toLowerCase() === url.toLowerCase())) {
      setError('That server is already in the list')
      return
    }
    onChange([...servers, url])
    setDraft('')
    setError('')
  }

  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-1">
        {servers.length === 0 && (
          <li className="text-[11.5px] text-subtle">No servers yet — add one below.</li>
        )}
        {servers.map((s) => (
          <li
            key={s}
            className="flex items-center gap-2 rounded-md border border-input bg-muted px-3 py-1.5"
          >
            <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{s}</span>
            <IconButton title={`Remove ${s}`} onClick={() => onChange(servers.filter((x) => x !== s))}>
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
          placeholder="https://blossom.example.com"
          className={inputClass}
        />
        <Button onClick={addServer} disabled={!draft.trim()} className="flex-none">
          <PlusIcon className="h-3.5 w-3.5" />
          Add
        </Button>
      </div>

      {error && <p className="text-[11.5px] text-destructive">{error}</p>}
    </div>
  )
}
