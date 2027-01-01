/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { nip19 } from 'nostr-tools'
import '@/app/components/test-utils'
import type { WorkspaceDomain } from '@/app/lib/api/workspace'

const api = vi.hoisted(() => ({
  fetchMembers: vi.fn(),
  addAddressHolder: vi.fn(),
  removeAddressHolder: vi.fn(),
  revokeMember: vi.fn(),
  revokeMemberAddress: vi.fn(),
}))
vi.mock('@/app/lib/api/workspace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/api/workspace')>()),
  ...api,
}))

vi.mock('@/lib/payments/seatLimits', () => ({
  fetchWorkspacePricing: vi.fn().mockResolvedValue({
    seat: { priceSats: 50, priceUsdCents: 99, maxQuantity: 1000 },
    alias: { priceSats: 20, priceUsdCents: 49, maxQuantity: 1000 },
  }),
}))

import { MembersPanel } from './members'

const OWNER = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const active = { signEvent: vi.fn() } as never
const domain: WorkspaceDomain = {
  id: 1,
  domain: 'acme.com',
  owner_pubkey: OWNER,
  status: 'active',
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchMembers.mockResolvedValue({
    members: [
      {
        id: 1,
        domain_id: 1,
        pubkey: OWNER,
        role: 'owner',
        status: 'active',
        addresses: [],
      },
    ],
    seats: {
      total: 0,
      used: 1,
      available: 0,
      domain_used: 0,
      member_seats: { total: 0, used: 1, available: 0 },
      aliases: { total: 0, used: 0, available: 0 },
    },
  })
})

async function renderPanel(user: ReturnType<typeof userEvent.setup>, open = true) {
  render(
    <MembersPanel
      active={active}
      domain={domain}
      disabled={false}
      ownPubkey={OWNER}
      onChanged={() => {}}
    />,
  )
  await waitFor(() => expect(api.fetchMembers).toHaveBeenCalled())
  await screen.findByRole('button', { name: /manage users and addresses/i })
  if (open) {
    await user.click(screen.getByRole('button', { name: /manage users and addresses/i }))
    await screen.findAllByRole('button', { name: /add to cart/i })
  }
}

describe('MembersPanel cart', () => {
  it('shows existing users and alias mappings on the Participants tab', async () => {
    const user = userEvent.setup()
    api.fetchMembers.mockResolvedValue({
      members: [
        {
          id: 1,
          domain_id: 1,
          pubkey: OWNER,
          role: 'owner',
          status: 'active',
          addresses: [
            {
              id: 1,
              member_id: 1,
              nip05_id: 1,
              status: 'active',
              address: 'team@acme.com',
              local_part: 'team',
              is_public: true,
              holders: [{ id: 1, pubkey: OWNER, is_public: true }],
            },
          ],
        },
      ],
      seats: {
        total: 1,
        used: 1,
        available: 0,
        domain_used: 1,
        member_seats: { total: 1, used: 1, available: 0 },
        aliases: { total: 1, used: 1, available: 0 },
        first_purchase: false,
      },
    })
    await renderPanel(user, false)
    expect(screen.getByRole('heading', { name: 'Users' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Aliases' })).toBeInTheDocument()
    expect(screen.getAllByText('team@acme.com').length).toBeGreaterThan(0)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /manage users and addresses/i }))
    expect(screen.getByRole('dialog', { name: /manage users and addresses/i })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('does not show the first-cart alias hint on a migrated domain', async () => {
    const user = userEvent.setup()
    api.fetchMembers.mockResolvedValue({
      members: [
        {
          id: 1,
          domain_id: 1,
          pubkey: OWNER,
          role: 'owner',
          status: 'active',
          addresses: [
            {
              id: 1,
              member_id: 1,
              nip05_id: 1,
              status: 'active',
              address: 'team@acme.com',
              local_part: 'team',
              is_public: true,
              holders: [{ id: 1, pubkey: OWNER, is_public: true }],
            },
          ],
        },
      ],
      seats: {
        total: 1,
        used: 1,
        available: 0,
        domain_used: 1,
        member_seats: { total: 1, used: 1, available: 0 },
        aliases: { total: 1, used: 1, available: 0 },
        first_purchase: false,
      },
    })
    await renderPanel(user)
    expect(
      await screen.findByText(/add a user or an alias to see the price breakup/i),
    ).toBeInTheDocument()
    expect(screen.queryByText(/alias is needed/i)).not.toBeInTheDocument()
  })

  it('updates the price breakup as users and aliases are added to the cart', async () => {
    const user = userEvent.setup()
    await renderPanel(user)

    // Add a user to the cart: the owner seat + this user both need seats.
    await user.type(screen.getByLabelText('Identity pubkey'), nip19.npubEncode(BOB))
    await user.click(screen.getAllByRole('button', { name: /add to cart/i })[0])
    expect(await screen.findByText(/2 × user seat/i)).toBeInTheDocument()
    expect(screen.getAllByText(/\$1\.98/).length).toBeGreaterThan(0)

    // Assign an alias to the new user: one alias is added to the same cart.
    await user.type(screen.getByPlaceholderText('alias'), 'team')
    await user.click(screen.getByRole('checkbox', { name: /bbbbbbbb/i }))
    await user.click(screen.getAllByRole('button', { name: /add to cart/i })[1])
    expect(await screen.findByText(/1 × alias/i)).toBeInTheDocument()
    expect(screen.getAllByText(/\$2\.47/).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /generate invoice/i })).toBeInTheDocument()
  })

  it('shows that an alias is needed until one is added', async () => {
    const user = userEvent.setup()
    await renderPanel(user)

    await user.type(screen.getByLabelText('Identity pubkey'), BOB)
    await user.click(screen.getAllByRole('button', { name: /add to cart/i })[0])
    expect(await screen.findByText(/alias is needed to continue/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /generate invoice/i })).not.toBeInTheDocument()
  })

  it('charges subsequent additions even when paid capacity is unused', async () => {
    const user = userEvent.setup()
    api.fetchMembers.mockResolvedValue({
      members: [
        {
          id: 1,
          domain_id: 1,
          pubkey: OWNER,
          role: 'owner',
          status: 'active',
          addresses: [],
        },
      ],
      seats: {
        total: 5,
        used: 1,
        available: 4,
        domain_used: 0,
        member_seats: { total: 5, used: 1, available: 4 },
        aliases: { total: 5, used: 0, available: 5 },
        first_purchase: false,
      },
    })
    await renderPanel(user)

    await user.type(screen.getByPlaceholderText('alias'), 'sales')
    await user.click(screen.getByRole('checkbox', { name: /aaaaaaaa/i }))
    await user.click(screen.getAllByRole('button', { name: /add to cart/i })[1])
    expect(await screen.findByText(/1 × alias/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /generate invoice/i })).toBeInTheDocument()
  })
})
