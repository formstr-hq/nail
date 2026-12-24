import { useCallback, useEffect, useState } from 'react'
import type { ActiveSigner } from '@formstr/signer'
import { Button } from '@/app/components/ui/Button'
import { ChevronRightIcon } from '@/app/components/ui/icons'
import {
  fetchDomainDns,
  rotateDomainToken,
  verifyDomain,
  type DomainDnsRecords,
  type DomainStatus,
  type SeatView,
  type VerifyOutcome,
  type WorkspaceDomain,
} from '@/app/lib/api/workspace'
import { DnsPanel } from './DnsPanel'
import { MembersPanel } from './members'
import { SeatsPanel } from './billing'
import { SetupProgress } from './presenters'
import type { Toast } from './Snackbar'
import { buildSteps, nextTab, WORKSPACE_TABS, type WorkspaceTab } from './workspaceUi'
import {
  checkDnsRecords,
  doubledNameHint,
  hasDoubledRecord,
  type DnsCheckReport,
} from '@/app/lib/mail/dnsCheck'

/** Member seats are domain-scoped; fall back to the old pool/mirror for old servers. */
function seatViewFor(domain: WorkspaceDomain): SeatView {
  const pool = domain.member_seats ?? domain.seat_pool
  const total = pool?.total ?? domain.seats_total ?? 0
  const used = pool?.used ?? domain.seats_used ?? 0
  return {
    total,
    used,
    available: pool?.available ?? Math.max(0, total - used),
    domain_used: domain.addresses?.used ?? domain.seats_used ?? 0,
    member_seats: pool
      ? { total: pool.total, used: pool.used, available: pool.available }
      : undefined,
    addresses: domain.addresses,
    term: domain.term,
    members_to_renew: domain.members_to_renew,
  }
}

/**
 * One domain's workspace, split into tabs so the screen is not DNS + members +
 * billing all at once.
 *
 *  - **Setup** — DNS records and verify.
 *  - **Participants** — who holds which addresses, seats.
 *  - **Billing** — seat top-ups.
 *
 * The setup breadcrumb sits above the tabs, not inside one, so an owner can see
 * the whole path regardless of which tab is open; each crumb jumps to the tab
 * that finishes that step, and the Setup/Participants panels carry an explicit
 * "next" button so the flow never dead-ends on a tab.
 *
 * State (DNS, status, seat usage) lives here because the breadcrumb, the
 * Participants panel and the billing gate all read it; the panels stay
 * presenters.
 */
export function DomainDetail({
  active,
  domain,
  ownPubkey,
  notify,
  paymentsEnabled,
  onChanged,
}: {
  active: ActiveSigner
  domain: WorkspaceDomain
  ownPubkey: string
  notify: Toast
  /** False when the backend has paused seat purchases. */
  paymentsEnabled: boolean
  onChanged: () => Promise<void>
}) {
  const [tab, setTab] = useState<WorkspaceTab>('setup')
  const [dns, setDns] = useState<DomainDnsRecords | null>(null)
  const [status, setStatus] = useState<DomainStatus>(domain.status)
  const [verifiedAt, setVerifiedAt] = useState<string | null>(domain.verified_at ?? null)
  const [seats, setSeats] = useState<SeatView>(() => seatViewFor(domain))
  const handleSeats = useCallback((next: SeatView) => setSeats(next), [])
  // A purchase or another domain's activity can change the shared pool. The
  // parent reloads the domain list, so mirror those numbers into local state.
  // Deferred a microtask, like the other prop-sync effects here, to avoid a
  // synchronous setState in the effect body.
  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) setSeats(seatViewFor(domain))
    })
    return () => {
      alive = false
    }
  }, [domain])
  const [busy, setBusy] = useState(false)
  const [loadingDns, setLoadingDns] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  // Bumping this forces MembersPanel to refetch — after a seat purchase the
  // member/seat view must update without a full page refresh.
  const [membersRefresh, setMembersRefresh] = useState(0)
  // DNS health-check result (client-side, over DoH). Null until the owner runs
  // a check; used to mark each record and to gate the next step.
  const [dnsReport, setDnsReport] = useState<DnsCheckReport | null>(null)
  const [checkingDns, setCheckingDns] = useState(false)

  const goToTab = useCallback((t: WorkspaceTab) => {
    setTab(t)
    // Keep the workspace body at the top of the scroll container so the change
    // of section is visible, since the tab bar stays where it is.
    document.getElementById('workspace-tabs')?.scrollIntoView({ block: 'start' })
  }, [])

  const goToNext = useCallback(
    (t: WorkspaceTab) => {
      const next = nextTab(t)
      if (next) goToTab(next)
    },
    [goToTab],
  )

  const loadDns = useCallback(async () => {
    setLoadingDns(true)
    try {
      const res = await fetchDomainDns(active, domain.domain)
      setDns(res.dns)
      setStatus(res.status)
      setVerifiedAt(res.verified_at)
      // A fresh record set invalidates any previous check verdict.
      setDnsReport(null)
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setLoadingDns(false)
    }
  }, [active, domain.domain])

  useEffect(() => {
    // Deferred a microtask: `loadDns` sets loading state, and a synchronous
    // setState in an effect body causes cascading renders (the codebase's
    // useOwnedAddresses uses the same queueMicrotask pattern).
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadDns()
    })
    return () => {
      alive = false
    }
  }, [loadDns])

  async function runVerify() {
    setBusy(true)
    setMessage(null)
    try {
      const outcome: VerifyOutcome = await verifyDomain(active, domain.domain)
      if (outcome.status === 'verified') {
        // Reload DNS after verification: the DKIM key is generated *at*
        // activation, so the value fetched before it was a placeholder. Without
        // this refetch the signature looked missing even on success.
        await loadDns()
        notify(
          outcome.onboarding?.dkim === 'unavailable'
            ? 'Verified — but the DKIM key could not be generated. Mail may fail authentication until it is.'
            : `${domain.domain} verified — mail will start routing shortly.`,
        )
      } else if (outcome.status === 'no-token' && outcome.found.length) {
        setMessage(
          `Found a different TXT value: ${outcome.found.join(', ')} (expected ${outcome.expected})`,
        )
      } else if (outcome.status === 'no-token' || outcome.status === 'not-found') {
        // Nothing at the name. Before saying "wait", check the usual reason it
        // never shows up: the provider appended the domain a second time.
        const name = dns?.verify.name ?? `_mailstr-verify.${domain.domain}`
        setMessage(
          (await hasDoubledRecord(name, domain.domain, 'TXT'))
            ? doubledNameHint(name, domain.domain)
            : `No TXT record found at ${name} yet. DNS can take a few minutes to propagate — if you just added it, wait and retry.`,
        )
      } else {
        setMessage(outcome.message)
      }
      await onChanged()
    } catch (e) {
      // 503 = resolver trouble, not a wrong setup.
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function rotate() {
    setBusy(true)
    setMessage(null)
    try {
      const res = await rotateDomainToken(active, domain.domain)
      setDns(res.dns)
      setMessage('New token issued — update the TXT record.')
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // Client-side DNS health check over DoH. `checkDnsRecords` never throws (a
  // resolver outage becomes per-record `error`), so the owner always gets a
  // verdict rather than a silent failure.
  const runDnsCheck = useCallback(async () => {
    if (!dns) return
    setCheckingDns(true)
    try {
      setDnsReport(await checkDnsRecords(dns))
    } finally {
      setCheckingDns(false)
    }
  }, [dns])

  const domainUsed = seats.addresses?.used ?? seats.domain_used ?? domain.seats_used ?? 0
  const steps = buildSteps({ active: status === 'active', addressesUsed: domainUsed })
  const activeNow = status === 'active' && seats.term?.active !== false
  const hasSeats =
    seats.available > 0 &&
    (seats.addresses ? seats.addresses.used < seats.addresses.capacity : true)
  // The next step is gated on the mail records checking out: handing out
  // addresses before MX/SPF/DKIM/DMARC resolve correctly means mail silently
  // fails. The owner must run and pass the check first.
  const dnsReady = dnsReport?.ok === true

  return (
    <div className="flex min-w-0 flex-col">
      <div className="mb-1 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="eyebrow">Domain</div>
          <h2 className="truncate font-mono text-[14px] font-semibold">{domain.domain}</h2>
          <p className="mt-0.5 text-[11px] text-subtle">
            {seats.available} of {seats.total} member seats available on this domain
            {seats.addresses ? ` · addresses ${seats.addresses.used}/${seats.addresses.capacity}` : ''}
          </p>
        </div>
      </div>

      {/* The setup trail sits above the tabs: it is the map, the tabs are the
          rooms. Clicking a crumb jumps to the tab that finishes that step. */}
      <div className="mt-3">
        <SetupProgress steps={steps} onGoToStep={goToTab} />
      </div>

      {/* Tab bar. ARIA tablist so keyboard/AT users get the right semantics. */}
      <div
        id="workspace-tabs"
        role="tablist"
        aria-label="Workspace sections"
        className="mt-4 flex gap-1 border-b border-border"
      >
        {WORKSPACE_TABS.map((t) => {
          const selected = tab === t.id
          return (
            <button
              key={t.id}
              role="tab"
              type="button"
              aria-selected={selected}
              onClick={() => setTab(t.id)}
              className={[
                '-mb-px border-b-2 px-3 py-2 text-[13px] transition-colors duration-[120ms]',
                selected
                  ? 'border-primary font-semibold text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              ].join(' ')}
            >
              {t.label}
              {t.id === 'participants' && domainUsed > 0 && (
                <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-subtle">
                  {domainUsed}
                </span>
              )}
            </button>
          )
        })}
      </div>

      <div role="tabpanel" className="flex flex-col gap-5 pt-4">
        {tab === 'setup' && (
          <>
            <DnsPanel
              domain={domain.domain}
              dns={dns}
              status={status}
              verifiedAt={verifiedAt}
              busy={busy}
              message={message}
              loading={loadingDns}
              onVerify={() => void runVerify()}
              onRotate={() => void rotate()}
              report={dnsReport}
              checking={checkingDns}
              onCheck={() => void runDnsCheck()}
            />

            {/* The forward step is gated on the DNS health check: the owner must
                first confirm MX/SPF/DKIM/DMARC resolve correctly, so nobody
                hands out addresses on a domain whose mail silently fails. */}
            {activeNow ? (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  className="self-start"
                  onClick={() => goToNext('setup')}
                  disabled={!dnsReady}
                >
                  Continue to participants
                  <ChevronRightIcon className="h-3.5 w-3.5" />
                </Button>
                {!dnsReady && (
                  <p className="text-[11.5px] leading-relaxed text-subtle">
                    Run “Check my DNS” above and fix any issues before continuing.
                  </p>
                )}
              </>
            ) : (
              <p className="text-[11.5px] leading-relaxed text-subtle">
                Once the domain is verified, this tab continues to Participants,
                where you hand out addresses.
              </p>
            )}
          </>
        )}

        {tab === 'participants' && (
          <>
            <MembersPanel
              active={active}
              domain={domain}
              disabled={!activeNow}
              ownPubkey={ownPubkey}
              refreshToken={membersRefresh}
              onSeats={handleSeats}
              onChanged={async () => {
                await onChanged()
              }}
            />

            {/* Out of seats is the common blocker here; route to Billing so the
                fix is one click away, and to Billing again once seats exist.
                When purchases are paused, do not offer a "Buy seats" action
                that cannot complete. */}
            {paymentsEnabled || hasSeats ? (
              <Button
                size="sm"
                variant={hasSeats ? 'secondary' : 'primary'}
                className="self-start"
                onClick={() => goToNext('participants')}
              >
                {hasSeats ? 'Continue to billing' : 'Open billing'}
                <ChevronRightIcon className="h-3.5 w-3.5" />
              </Button>
            ) : (
              <p className="text-[11.5px] leading-relaxed text-subtle">
                Seat purchases are temporarily paused. You can keep using the
                seats already in your pool.
              </p>
            )}
          </>
        )}

        {tab === 'billing' && (
          <>
            {!hasSeats && (
              <p className="text-[11.5px] leading-relaxed text-subtle">
                This domain is out of member seats or address credits. Each person
                needs one seat; each seat includes two addresses, and packs add more.
                {paymentsEnabled &&
                  ' Buy seats below, then return to Participants to assign addresses.'}
              </p>
            )}
            <SeatsPanel
              active={active}
              domain={domain}
              seatPool={seats}
              disabled={!paymentsEnabled}
              onPurchased={async () => {
                // Refresh the domain list (shared pool changed) *and* the
                // member/seat view, so the new seats are visible immediately.
                setMembersRefresh((n) => n + 1)
                notify(`Workspace updated for ${domain.domain}`)
                await onChanged()
              }}
            />
          </>
        )}
      </div>
    </div>
  )
}
