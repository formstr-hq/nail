import { useState } from 'react'
import type { ActiveSigner } from '@formstr/signer'
import { BlossomServerManager } from '@/app/components/BlossomServerManager'
import { Button } from '@/app/components/ui/Button'
import { AlertIcon, CheckIcon } from '@/app/components/ui/icons'
import { testBlossomServer } from '@/app/lib/nostr/blossomServerTest'
import { publishBlossomServers } from '@/app/lib/nostr/blossomServers'

type Phase = 'editing' | 'confirming' | 'testing' | 'failed' | 'saving'

/**
 * Edit → confirm → test → save flow for the user's mail-attachment Blossom
 * server(s), shared by onboarding and the Settings "Attachments" section —
 * both need the exact same "ask permission before testing, only save on
 * success" behavior (per the plan), so it lives in one place rather than
 * two copies that could drift.
 *
 * Every server in the list must pass the round-trip test before Save is
 * enabled — a server that's about to be relied on to deliver attachments
 * gets verified, not assumed.
 */
export function BlossomServerSetup({
  initialServers,
  pubkey,
  active,
  onSaved,
  allowSkip,
  onSkip,
}: {
  initialServers: string[]
  pubkey: string
  active: ActiveSigner
  onSaved: (servers: string[]) => void
  allowSkip?: boolean
  onSkip?: () => void
}) {
  const [servers, setServers] = useState(initialServers)
  const [phase, setPhase] = useState<Phase>('editing')
  const [failures, setFailures] = useState<{ server: string; reason: string }[]>([])
  const [error, setError] = useState('')

  async function runTestThenSave() {
    setPhase('testing')
    setError('')
    setFailures([])

    const results = await Promise.all(
      servers.map(async (server) => ({ server, result: await testBlossomServer(server) })),
    )
    const failed = results
      .filter((r) => !r.result.ok)
      .map((r) => ({ server: r.server, reason: r.result.ok ? '' : r.result.reason }))

    if (failed.length) {
      setFailures(failed)
      setPhase('failed')
      return
    }

    setPhase('saving')
    try {
      await publishBlossomServers(servers, pubkey, active)
      onSaved(servers)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setPhase('editing')
    }
  }

  const busy = phase === 'testing' || phase === 'saving'

  return (
    <div className="flex flex-col gap-3">
      <BlossomServerManager servers={servers} onChange={setServers} />

      {phase === 'confirming' && (
        <div className="flex flex-col gap-2 rounded-md border border-input bg-muted px-3 py-2">
          <p className="text-[11.5px] leading-relaxed text-foreground">
            We're going to send a small encrypted test upload to{' '}
            {servers.length > 1 ? 'each of these servers' : servers[0]} and delete it right after, to
            confirm {servers.length > 1 ? 'they accept' : 'it accepts'} encrypted attachments.
          </p>
          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={runTestThenSave} disabled={!servers.length}>
              Test now
            </Button>
            <button
              type="button"
              onClick={() => setPhase('editing')}
              className="text-[11.5px] text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {phase === 'failed' && (
        <div className="flex flex-col gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2">
          {failures.map((f) => (
            <div key={f.server} className="flex items-start gap-1.5 text-[11.5px] text-destructive">
              <AlertIcon className="mt-px h-3.5 w-3.5 flex-none" />
              <span>
                <span className="font-mono">{f.server}</span>: {f.reason}
              </span>
            </div>
          ))}
        </div>
      )}

      {error && (
        <div className="flex items-start gap-1.5 text-[11.5px] text-destructive">
          <AlertIcon className="mt-px h-3.5 w-3.5 flex-none" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        {allowSkip ? (
          <button
            type="button"
            onClick={onSkip}
            disabled={busy}
            className="text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            Skip for now
          </button>
        ) : (
          <span />
        )}
        <Button
          variant="primary"
          onClick={() => setPhase('confirming')}
          disabled={busy || !servers.length || phase === 'confirming'}
        >
          {phase === 'testing' ? 'Testing…' : phase === 'saving' ? 'Saving…' : 'Test & Save'}
        </Button>
      </div>

      {phase === 'editing' && failures.length === 0 && (
        <p className="flex items-center gap-1 text-[11px] text-subtle">
          <CheckIcon className="h-3 w-3" />
          Tested before every save — nothing is stored until it passes.
        </p>
      )}
    </div>
  )
}
