/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { nip19 } from 'nostr-tools'
import '@/app/components/test-utils'
import { DnsPanel } from './DnsPanel'
import { SetupProgress, VerifyStatus } from './presenters'
import { AddMemberForm } from './members'
import { SeatsPanel } from './billing'
import { DomainsPanel } from './DomainsPanel'
import { MemberRow } from './memberRow'
import { buildSteps } from './workspaceUi'
import type { DomainDnsRecords, WorkspaceDomain, WorkspaceMember } from '@/app/lib/api/workspace'

vi.mock('@/lib/payments/seatLimits', () => ({
  fetchSeatLimits: vi.fn().mockResolvedValue({
    minSeats: 1,
    maxSeats: 1000,
    seatPriceUsd: 99,
  }),
  fetchWorkspacePricing: vi.fn().mockResolvedValue({
    memberSeat: {
      priceSats: 50,
      priceUsdCents: 99,
      termDays: 365,
      minSeats: 1,
      maxSeats: 1000,
    },
    addressPack: {
      priceSats: 100,
      priceUsdCents: 199,
      addressesPerPack: 5,
      minPacks: 1,
      maxPacks: 1000,
    },
  }),
}))

const HEX = 'a'.repeat(64)
const NPUB = nip19.npubEncode(HEX)

const DNS: DomainDnsRecords = {
  verify: { name: '_mailstr-verify.acme.com', type: 'TXT', value: 'token-123' },
  mx: { name: 'acme.com', type: 'MX', value: 'mails.stg.mailstr.app', priority: 10 },
  spf: { name: 'acme.com', type: 'TXT', value: 'v=spf1 mx ~all' },
  dkim: { name: 'dkim._domainkey.acme.com', type: 'TXT', value: 'v=DKIM1; k=rsa; p=ABC' },
  dmarc: {
    name: '_dmarc.acme.com',
    type: 'TXT',
    value: 'v=DMARC1; p=reject; rua=mailto:postmaster@acme.com',
  },
}

function renderDns(status: 'pending' | 'active') {
  return render(
    <DnsPanel
      domain="acme.com"
      dns={DNS}
      status={status}
      verifiedAt={status === 'active' ? '2026-01-01T00:00:00Z' : null}
      busy={false}
      message={null}
      loading={false}
      onVerify={() => {}}
      onRotate={() => {}}
    />,
  )
}

describe('VerifyStatus', () => {
  it('says Verified with the date when active, Pending otherwise', () => {
    const { rerender } = render(<VerifyStatus status="pending" />)
    expect(screen.getByText(/pending verification/i)).toBeInTheDocument()
    rerender(<VerifyStatus status="active" verifiedAt="2026-01-01T00:00:00Z" />)
    expect(screen.getByText(/verified/i)).toBeInTheDocument()
  })
})

describe('DnsPanel', () => {
  it('shows the verification record first, and hides mail records until verified', () => {
    renderDns('pending')
    expect(screen.getByText('token-123')).toBeInTheDocument()
    // MX/SPF/DKIM/DMARC are not rendered yet.
    expect(screen.queryByText(/mails\.stg\.mailstr\.app/)).not.toBeInTheDocument()
    expect(screen.queryByText(/v=DKIM1/)).not.toBeInTheDocument()
  })

  it('reveals MX/SPF/DKIM/DMARC once verified, with the live DKIM value', () => {
    renderDns('active')
    expect(screen.getByText(/mails\.stg\.mailstr\.app/)).toBeInTheDocument()
    expect(screen.getByText(/v=DKIM1; k=rsa; p=ABC/)).toBeInTheDocument()
    expect(screen.getByText(/v=DMARC1; p=reject/)).toBeInTheDocument()
  })

  // Once proven, the proof record is noise — its job is done.
  it('drops the verification record once the domain is active', () => {
    renderDns('active')
    expect(screen.queryByText('token-123')).not.toBeInTheDocument()
  })

  // A non-technical owner should never have to transcribe a long value.
  it('offers a copy button for every record field', () => {
    renderDns('active')
    // 4 mail records x (Type, Name, Value), plus the MX priority — each copyable.
    expect(screen.getAllByRole('button', { name: /^copy /i }).length).toBe(13)
  })

  // Most providers append the domain to whatever is typed in Name, so the
  // full name would be published twice; the short form leads.
  it('shows names the way DNS providers want them, with the full name as a fallback', () => {
    renderDns('active')
    expect(screen.getAllByText('@', { selector: 'code' })).toHaveLength(2) // MX + SPF
    expect(screen.getByText('_dmarc', { selector: 'code' })).toBeInTheDocument()
    expect(screen.getByText('dkim._domainkey', { selector: 'code' })).toBeInTheDocument()
    expect(screen.queryByText('_dmarc.acme.com', { selector: 'code' })).not.toBeInTheDocument()
    expect(screen.getByText(/Full name: _dmarc\.acme\.com/)).toBeInTheDocument()
    expect(screen.getAllByText(/@ means acme\.com itself/)).toHaveLength(2)
  })

  it('gives the MX priority its own field instead of prefixing the value', () => {
    renderDns('active')
    expect(screen.getByText('mails.stg.mailstr.app', { selector: 'code' })).toBeInTheDocument()
    expect(screen.getByText('10', { selector: 'code' })).toBeInTheDocument()
    expect(screen.queryByText('10 mails.stg.mailstr.app')).not.toBeInTheDocument()
  })

  it('shows the verification name without the domain', () => {
    renderDns('pending')
    expect(screen.getByText('_mailstr-verify', { selector: 'code' })).toBeInTheDocument()
  })

  it('lets an owner reveal the mail records before verification', async () => {
    const user = userEvent.setup()
    renderDns('pending')
    await user.click(screen.getByRole('button', { name: /show them now/i }))
    expect(screen.getByText(/v=DKIM1/)).toBeInTheDocument()
  })

  it('labels each record field and offers an info note', () => {
    renderDns('active')
    // Each record is broken into Type/Name/Value, each its own labelled field.
    expect(screen.getAllByText('Type').length).toBe(4)
    expect(screen.getAllByText('MX').length).toBeGreaterThanOrEqual(1)
    // Each record carries its own info affordance.
    expect(screen.getAllByLabelText(/about the .* record/i).length).toBe(4)
  })
})

describe('AddMemberForm', () => {
  it('fills the signed-in identity with "Add my identity"', async () => {
    const user = userEvent.setup()
    render(
      <AddMemberForm
        active={{} as never}
        domain="acme.com"
        disabled={false}
        ownPubkey={HEX}
        onAssigned={() => {}}
      />,
    )
    expect(screen.getByLabelText('Identity pubkey')).toHaveValue('')
    await user.click(screen.getByRole('button', { name: /add my identity/i }))
    expect(screen.getByLabelText('Identity pubkey')).toHaveValue(NPUB)
  })

  it('explains that hex and npub are the same key', () => {
    render(
      <AddMemberForm
        active={{} as never}
        domain="acme.com"
        disabled={false}
        ownPubkey={HEX}
        onAssigned={() => {}}
      />,
    )
    expect(screen.getByText(/same key in raw form/i)).toBeInTheDocument()
  })
})

describe('SeatsPanel', () => {
  it('shows the domain member seats and address credits', () => {
    const domain: WorkspaceDomain = {
      id: 1,
      domain: 'acme.com',
      owner_pubkey: HEX,
      status: 'active',
      member_seats: { total: 10, used: 5, available: 5 },
      addresses: { used: 3, capacity: 12, included: 10, bought: 2 },
      term: { started_at: '2026-01-01T00:00:00Z', expires_at: '2027-01-01T00:00:00Z', active: true },
    }
    render(
      <SeatsPanel
        active={{ signEvent: vi.fn() } as never}
        domain={domain}
        seatPool={{
          total: 10,
          used: 5,
          available: 5,
          member_seats: domain.member_seats,
          addresses: domain.addresses,
          term: domain.term,
        }}
        onPurchased={async () => {}}
      />,
    )
    expect(screen.getByText(/5 available/)).toBeInTheDocument()
    expect(screen.getByText(/one seat per person on this domain/i)).toBeInTheDocument()
    expect(screen.getByText(/Addresses: 3 used of 12/i)).toBeInTheDocument()
    expect(screen.getByText(/10 included with seats, 2 from packs/i)).toBeInTheDocument()
    expect(screen.getByText(/Address packs do not expire/i)).toBeInTheDocument()
  })

  it('shows the pause notice instead of the buy controls when purchases are disabled', () => {
    const domain: WorkspaceDomain = {
      id: 1,
      domain: 'acme.com',
      owner_pubkey: HEX,
      status: 'active',
      member_seats: { total: 10, used: 5, available: 5 },
    }
    render(
      <SeatsPanel
        active={{ signEvent: vi.fn() } as never}
        domain={domain}
        seatPool={{ total: 10, used: 5, available: 5, member_seats: domain.member_seats }}
        disabled
        onPurchased={async () => {}}
      />,
    )
    expect(screen.getByText(/purchases are temporarily paused/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /buy member seats/i })).not.toBeInTheDocument()
  })

  it('shows the address pack price and the renewal control', async () => {
    const user = userEvent.setup()
    const domain: WorkspaceDomain = {
      id: 1,
      domain: 'acme.com',
      owner_pubkey: HEX,
      status: 'active',
      member_seats: { total: 4, used: 2, available: 2 },
      addresses: { used: 1, capacity: 4, included: 4, bought: 0 },
      term: {
        started_at: '2026-01-01T00:00:00Z',
        expires_at: '2027-01-01T00:00:00Z',
        active: true,
      },
      members_to_renew: 2,
    }
    render(
      <SeatsPanel
        active={{ signEvent: vi.fn() } as never}
        domain={domain}
        seatPool={{
          total: 4,
          used: 2,
          available: 2,
          member_seats: domain.member_seats,
          addresses: domain.addresses,
          term: domain.term,
          members_to_renew: 2,
        }}
        onPurchased={async () => {}}
      />,
    )
    await screen.findByText(/Adds 5 addresses/i)
    const packInput = screen.getByLabelText('Address packs to buy')
    await user.clear(packInput)
    await user.type(packInput, '2')
    expect(screen.getByText(/Adds 10 addresses/i)).toBeInTheDocument()
    expect(screen.getByText('$3.98')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /extend one year \(2 members\)/i })).toBeInTheDocument()
  })
})

describe('DomainsPanel', () => {
  it('replaces the add-domain form with a pause notice when sign-ups are disabled', () => {
    render(
      <DomainsPanel
        domains={[]}
        selected={null}
        loading={false}
        signupsEnabled={false}
        onSelect={() => {}}
        onAdded={async () => {}}
        onDelete={() => {}}
      />,
    )
    expect(screen.getByText(/temporarily paused/i)).toBeInTheDocument()
    expect(screen.queryByLabelText('Domain name')).not.toBeInTheDocument()
  })
})

describe('SetupProgress', () => {
  it('renders a breadcrumb trail with the current step emphasised', () => {
    render(<SetupProgress steps={buildSteps({ active: false, addressesUsed: 0 })} />)
    const trail = screen.getByRole('list', { name: /setup progress/i })
    // Every step appears as a crumb, and the current one is marked.
    expect(within(trail).getByText('Add your domain')).toBeInTheDocument()
    expect(within(trail).getByText('Publish the DNS records')).toBeInTheDocument()
    expect(trail.querySelector('[aria-current="step"]')).toHaveTextContent(
      'Publish the DNS records',
    )
  })

  it('jumps to the tab owning a step when its crumb is clicked', async () => {
    const user = userEvent.setup()
    const onGoToStep = vi.fn()
    render(
      <SetupProgress
        steps={buildSteps({ active: true, addressesUsed: 0 })}
        onGoToStep={onGoToStep}
      />,
    )
    // "Assign addresses" lives on the Participants tab.
    await user.click(screen.getByRole('button', { name: /assign addresses/i }))
    expect(onGoToStep).toHaveBeenCalledWith('participants')
  })
})

describe('MemberRow', () => {
  it('lists every address a member holds, each revocable', () => {
    const member: WorkspaceMember = {
      id: 1,
      domain_id: 12,
      pubkey: 'b'.repeat(64),
      role: 'member',
      status: 'active',
      nip05_id: 5,
      addresses: [
        { id: 1, member_id: 1, nip05_id: 5, status: 'active', address: 'alice@acme.com', local_part: 'alice' },
        { id: 2, member_id: 1, nip05_id: 6, status: 'active', address: 'contact@acme.com', local_part: 'contact' },
      ],
    }
    const onRevoke = vi.fn()
    const { container } = render(
      <MemberRow
        member={member}
        domain="acme.com"
        busy={false}
        onRevokeAddress={onRevoke}
        onAddHolder={async () => {}}
        onRemoveHolder={() => {}}
        onRemove={() => {}}
      />,
    )
    expect(within(container).getByText('alice@acme.com')).toBeInTheDocument()
    expect(within(container).getByText('contact@acme.com')).toBeInTheDocument()
    expect(container.querySelectorAll('button[aria-label^="Revoke"]').length).toBe(2)
  })
})
