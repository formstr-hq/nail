import { BlossomServerSetup } from '@/app/components/settings/BlossomServerSetup'
import { DEFAULT_BLOSSOM_SERVER } from '@/app/lib/nostr/blossomServers'
import { BrandGlyph } from '@/app/components/ui/icons'
import type { ActiveSigner } from '@formstr/signer'

/**
 * Second onboarding step, shown right after relay confirmation and before
 * `onboardedAt` is stamped — asks for a preferred Blossom server (used to
 * upload large mail attachments), pre-filled with the default, tested before
 * being saved. Reuses `BlossomServerSetup` (also used in Settings) so the
 * ask-first/test/save behavior is identical in both places.
 */
export function BlossomOnboardingStep({
  pubkey,
  active,
  onDone,
}: {
  pubkey: string
  active: ActiveSigner
  onDone: () => void
}) {
  return (
    <div className="flex max-h-[92vh] w-full flex-col overflow-hidden rounded-t-xl border border-border bg-card shadow-2xl md:max-w-md md:rounded-xl">
      <div className="flex flex-col items-center gap-2 border-b border-border px-5 py-5 text-center">
        <BrandGlyph size={30} />
        <h2 className="text-base font-semibold tracking-tight">Attachment server</h2>
        <p className="max-w-xs text-[12px] leading-relaxed text-muted-foreground">
          Large attachments you send are uploaded here, encrypted. This is a recommended default —
          accept it, or use your own.
        </p>
      </div>

      <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        <BlossomServerSetup
          initialServers={[DEFAULT_BLOSSOM_SERVER]}
          pubkey={pubkey}
          active={active}
          onSaved={onDone}
          allowSkip
          onSkip={onDone}
        />
      </div>
    </div>
  )
}
