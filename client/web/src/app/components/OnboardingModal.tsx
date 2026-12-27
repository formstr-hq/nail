import { useEffect, useMemo, useRef, useState } from 'react'
import { useAccountStore } from '@/app/store/account'
import { useSettingsStore } from '@/app/store/settings'
import {
  fetchDmRelayList,
  publishDmRelays,
  sameRelayList,
} from '@/app/lib/nostr/relays'
import {
  fetchBlossomServerList,
  publishBlossomServers,
} from '@/app/lib/nostr/blossom'
import {
  DEFAULT_BLOSSOM_SERVERS,
  DEFAULT_RELAYS,
  FORMSTR_BLOSSOM_URL,
  FORMSTR_RELAY_URL,
} from '@/app/lib/nostr/constants'
import {
  effectiveServers,
  hasUsableServer,
  resolveServerChoice,
} from '@/app/lib/servers'
import { isFreshSignup, clearFreshSignup } from '@/app/lib/freshSignup'
import { markOnboardingSkipped } from '@/app/lib/onboardingSkip'
import type { InboxStatus } from '@/app/hooks/useInbox'
import { ServerManager } from '@/app/components/ServerManager'
import { Button } from '@/app/components/ui/Button'
import { AlertIcon, BrandGlyph } from '@/app/components/ui/icons'
import { Overlay } from '@/app/components/ui/Overlay'

// How hard we try to read the current lists before giving up. A read that
// comes back empty is only trustworthy once relays are actually reachable, so
// we retry a few times to let the connection come up, then show a clear error
// rather than guessing.
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 1500
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// loading     — reading the lists / waiting for relays to connect
// has-list    — an existing mail and/or attachment server list was read back;
//               confirm or tweak it (Skip allowed)
// no-list     — confidently no list (fresh key, or relays answered empty);
//               one-click confirm of the recommended servers (no Skip)
// unreachable — couldn't reach any relay after MAX_ATTEMPTS and don't know the
//               account is new, so we refuse to guess (publishing could
//               overwrite unread lists) and offer a retry
type Phase = 'loading' | 'has-list' | 'no-list' | 'unreachable'

/**
 * One-time server setup, shown on the first session an account has no
 * `settings.onboardedAt` (the flag lives in the NIP-44-encrypted settings
 * event, so "seen once" holds across devices).
 *
 * The user picks where their mail and attachments are stored. Formstr's
 * servers are on by default; turning one off requires another server and
 * shows a reliability warning.
 *
 * The hard part is telling "this account has no server lists" from "we
 * couldn't read them right now" — both come back empty, and getting it wrong
 * risks overwriting real lists with defaults. A brand-new key created through
 * our own login UI is known to have no list anywhere (`isFreshSignup`), and
 * otherwise an empty result is only trusted once the inbox has actually reached
 * relays (`status.phase === 'live'`). If neither holds after a few tries, we
 * show a retry instead of publishing.
 */
export function OnboardingModal({
  status,
  onSkipped,
}: {
  status: InboxStatus
  /** Let the app close this modal without writing anything to the relays. */
  onSkipped: () => void
}) {
  const { account, active } = useAccountStore()
  const { settings, save } = useSettingsStore()

  const [relayDefaultOn, setRelayDefaultOn] = useState(
    settings.formstrRelayEnabled !== false,
  )
  const [blossomDefaultOn, setBlossomDefaultOn] = useState(
    settings.formstrBlossomEnabled !== false,
  )
  const [relayExtras, setRelayExtras] = useState<string[]>([])
  const [blossomExtras, setBlossomExtras] = useState<string[]>([])
  // The effective lists we read when the modal opened. Empty means the account
  // had no list yet, so Confirm publishes the default set. Confirm only
  // publishes lists that actually changed.
  const initialRelaysRef = useRef<string[]>([])
  const initialBlossomsRef = useRef<string[]>([])
  // A key created on the landing (or our own login UI) provably has no list, so
  // we can trust "empty" even before relays connect. Stable per account.
  const accountPubkey = account?.pubkey
  const knownNew = useMemo(
    () => (accountPubkey ? isFreshSignup(accountPubkey) : false),
    [accountPubkey],
  )
  const [phase, setPhase] = useState<Phase>(knownNew ? 'no-list' : 'loading')
  const [runId, setRunId] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Did the inbox actually reach relays? That's what makes an empty result mean
  // "no list" rather than "couldn't check". Read through a ref so the retry loop
  // below sees the latest value without restarting on every status tick.
  const reachable = status.phase === 'live' && status.relays.length > 0
  const reachableRef = useRef(reachable)
  useEffect(() => {
    reachableRef.current = reachable
  }, [reachable])

  useEffect(() => {
    if (!account) return
    // A brand-new key provably has no lists — the state above already started
    // in `no-list`, so there is nothing to fetch.
    if (knownNew) return
    let alive = true
    ;(async () => {
      setPhase('loading')
      setError('')
      const confident = () => reachableRef.current
      for (let attempt = 0; attempt < MAX_ATTEMPTS && alive; attempt++) {
        let relayRes: { relays: string[]; hasList: boolean }
        let blossomRes: { servers: string[]; hasList: boolean }
        try {
          relayRes = await fetchDmRelayList(account.pubkey)
        } catch {
          relayRes = { relays: DEFAULT_RELAYS, hasList: false }
        }
        try {
          blossomRes = await fetchBlossomServerList(account.pubkey)
        } catch {
          blossomRes = { servers: DEFAULT_BLOSSOM_SERVERS, hasList: false }
        }
        if (!alive) return
        if (relayRes.hasList || blossomRes.hasList) {
          const relayChoice = resolveServerChoice(
            { servers: relayRes.relays, hasList: relayRes.hasList },
            FORMSTR_RELAY_URL,
            settings.formstrRelayEnabled,
          )
          const blossomChoice = resolveServerChoice(
            blossomRes,
            FORMSTR_BLOSSOM_URL,
            settings.formstrBlossomEnabled,
          )
          setRelayDefaultOn(relayChoice.defaultOn)
          setBlossomDefaultOn(blossomChoice.defaultOn)
          setRelayExtras(relayChoice.extras)
          setBlossomExtras(blossomChoice.extras)
          initialRelaysRef.current = relayRes.hasList ? relayChoice.current : []
          initialBlossomsRef.current = blossomRes.hasList ? blossomChoice.current : []
          setPhase('has-list')
          return
        }
        setRelayExtras([])
        setBlossomExtras([])
        initialRelaysRef.current = []
        initialBlossomsRef.current = []
        if (confident()) {
          setPhase('no-list')
          return
        }
        // Not confident yet — give relays a moment to connect, then re-check
        // before spending another attempt.
        await sleep(RETRY_DELAY_MS)
        if (!alive) return
        if (confident()) {
          setPhase('no-list')
          return
        }
      }
      if (alive) setPhase('unreachable')
    })()
    return () => {
      alive = false
    }
    // Keyed on pubkey, not the account object, so a store update that returns a
    // fresh object for the same account can't restart the loop. reachable is
    // read via ref inside the loop, not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.pubkey, runId, knownNew])

  async function finish(action: 'confirm' | 'skip') {
    if (!account) {
      setError('Your session is locked — sign in again.')
      return
    }
    // Skip is deliberately a local no-op on the network: no server-list writes
    // and no synced settings write either. The app remembers the dismissal for
    // this device only; another device still gets the setup prompt.
    if (action === 'skip') {
      markOnboardingSkipped(account.pubkey)
      clearFreshSignup()
      onSkipped()
      return
    }
    if (!active) {
      setError('Your session is locked — sign in again.')
      return
    }
    const effectiveRelays = effectiveServers(relayDefaultOn, FORMSTR_RELAY_URL, relayExtras)
    const effectiveBlossoms = effectiveServers(
      blossomDefaultOn,
      FORMSTR_BLOSSOM_URL,
      blossomExtras,
    )
    if (!effectiveRelays.length || !effectiveBlossoms.length) {
      setError('Add at least one server for mail and attachments')
      return
    }
    setBusy(true)
    setError('')
    try {
      // Re-reads are normal (the user may have edited the lists), but unchanged
      // lists are already stored. Publishing them again only churns the
      // replaceable events.
      if (!sameRelayList(effectiveRelays, initialRelaysRef.current)) {
        await publishDmRelays(effectiveRelays, account.pubkey, active, {
          includeDefault: relayDefaultOn,
        })
        initialRelaysRef.current = effectiveRelays
      }
      if (!sameRelayList(effectiveBlossoms, initialBlossomsRef.current)) {
        await publishBlossomServers(effectiveBlossoms, account.pubkey, active, {
          includeDefault: blossomDefaultOn,
        })
        initialBlossomsRef.current = effectiveBlossoms
      }
      // Stamping onboardedAt flips the gate in App and unmounts this screen.
      // A patch, not a full snapshot: a concurrent settings edit must survive.
      await save(
        {
          onboardedAt: Date.now(),
          formstrRelayEnabled: relayDefaultOn,
          formstrBlossomEnabled: blossomDefaultOn,
        },
        account.pubkey,
        active,
      )
      clearFreshSignup()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const showEditor = phase === 'has-list' || phase === 'no-list'
  const canConfirm =
    !busy &&
    showEditor &&
    hasUsableServer(relayDefaultOn, relayExtras) &&
    hasUsableServer(blossomDefaultOn, blossomExtras)

  const heading =
    phase === 'unreachable' ? "Couldn't reach your servers" : 'Set up your mail storage'
  const question = 'Which server should store your mails?'

  const description =
    phase === 'has-list'
      ? 'Choose where your encrypted mail and attachments are stored. Keep the recommended default, or add your own servers below.'
      : phase === 'no-list'
        ? "We recommend Formstr's servers so your encrypted mail and attachments are stored reliably. Turn them off or add your own — you'll need at least one server for each."
        : phase === 'unreachable'
          ? "We couldn't check your current servers after a few tries. Changing them now could overwrite an existing setup, so let's try again in a moment."
          : 'Checking your current servers…'

  return (
    <Overlay height="dialog" align="bottom-sheet" safe="bottom" className="bg-foreground/40 backdrop-blur-sm">
      <div className="flex max-h-[92vh] w-full flex-col overflow-hidden rounded-t-xl border border-border bg-card shadow-2xl md:max-w-md md:rounded-xl">
        <div className="flex flex-col items-center gap-2 border-b border-border px-5 py-5 text-center">
          <BrandGlyph size={30} />
          <h2 className="text-base font-semibold tracking-tight">{heading}</h2>
          <p className="max-w-xs text-[12px] leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>

        <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
          {phase === 'loading' && (
            <p className="text-[12px] text-subtle">Looking up your servers…</p>
          )}

          {phase === 'unreachable' && (
            <div className="flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-[11.5px] text-destructive">
                <span className="h-1.5 w-1.5 flex-none rounded-full bg-destructive" />
                Servers unreachable
              </span>
              <Button
                onClick={() => setRunId((n) => n + 1)}
                disabled={busy}
                className="flex-none"
              >
                Retry
              </Button>
            </div>
          )}

          {showEditor && (
            <>
              <section className="flex flex-col gap-2">
                <h3 className="text-[13px] font-semibold text-foreground">{question}</h3>
                <ServerManager
                  kind="mail"
                  defaultServer={FORMSTR_RELAY_URL}
                  defaultEnabled={relayDefaultOn}
                  onDefaultChange={setRelayDefaultOn}
                  extras={relayExtras}
                  onExtrasChange={setRelayExtras}
                />
              </section>

              <section className="flex flex-col gap-2 border-t border-border pt-4">
                <h3 className="text-[13px] font-semibold text-foreground">
                  Which server should store your attachments?
                </h3>
                <ServerManager
                  kind="attachments"
                  defaultServer={FORMSTR_BLOSSOM_URL}
                  defaultEnabled={blossomDefaultOn}
                  onDefaultChange={setBlossomDefaultOn}
                  extras={blossomExtras}
                  onExtrasChange={setBlossomExtras}
                />
              </section>

              <p className="text-[11px] leading-relaxed text-subtle">
                Everything is encrypted before it leaves this device and synced across your
                devices. You can change these servers any time from Settings.
              </p>
            </>
          )}
        </div>

        {error && (
          <div className="flex items-start gap-2 border-t border-border bg-destructive/10 px-5 py-2">
            <AlertIcon className="mt-px h-3.5 w-3.5 flex-none text-destructive" />
            <p className="text-[11.5px] leading-relaxed text-destructive">{error}</p>
          </div>
        )}

        {showEditor && (
          <div className="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
            {/* Skipping is only offered to someone who already has a server
                list — they're just re-confirming. A user with none must pick a
                set: skipping would leave them with no published list at all,
                undiscoverable to senders and other clients. The empty span keeps
                Confirm right-aligned when there's no skip control. */}
            {phase === 'has-list' ? (
              <button
                type="button"
                onClick={() => finish('skip')}
                disabled={busy}
                className="text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              >
                Skip for now
              </button>
            ) : (
              <span />
            )}
            <Button variant="primary" onClick={() => finish('confirm')} disabled={!canConfirm}>
              {busy ? 'Saving…' : 'Confirm servers'}
            </Button>
          </div>
        )}
      </div>
    </Overlay>
  )
}
