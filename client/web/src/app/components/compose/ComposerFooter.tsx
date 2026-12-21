import { Button } from '@/app/components/ui/Button'
import { LockIcon, LockOpenIcon, PaperclipIcon } from '@/app/components/ui/icons'
import type { NoEncryptReason } from '@/app/hooks/compose/useComposerEncryption'

/**
 * The composer footer: From picker on the left, the encryption lock + Send on
 * the right. On phones Send lives in the header instead (`showSend` false) so
 * the soft keyboard cannot cover it.
 */
export function ComposerFooter(props: {
  fromAddress: string
  fromOptions: string[]
  onFromChange: (address: string) => void
  hasAlias: boolean
  /** Open the in-app buy-address flow (the "Get an alias" nudge). */
  onBuyAddress: () => void
  /** The lock STATUS colors: encrypted → green, mixed → amber, off → red. */
  encrypt: boolean
  mixed: boolean
  canEncrypt: boolean
  missingKeysCount: number
  recipientsCount: number
  onToggleEncrypt: () => void
  onToggleLockInfo: () => void
  showLockInfo: boolean
  noEncryptReason: NoEncryptReason | null
  onDismissLockInfo: () => void
  onRunLockFix: () => void
  sending: boolean
  canSend: boolean
  onSend: () => void
  onAddAttachments: () => void
  showSend?: boolean
}) {
  const {
    fromAddress,
    fromOptions,
    onFromChange,
    hasAlias,
    onBuyAddress,
    encrypt,
    mixed,
    canEncrypt,
    missingKeysCount,
    recipientsCount,
    onToggleEncrypt,
    onToggleLockInfo,
    showLockInfo,
    noEncryptReason,
    onDismissLockInfo,
    onRunLockFix,
    sending,
    canSend,
    onSend,
    onAddAttachments,
    showSend = true,
  } = props

  return (
    <div className="flex items-center gap-3 border-t border-border px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="eyebrow">From</div>
        <select
          value={fromAddress}
          disabled={fromOptions.length === 0}
          // The closed select shows the selected address verbatim, and a long
          // alias is wider than a phone's From column — without truncation it
          // overflows the box and draws over the Send button. truncate clips it
          // with an ellipsis in Chromium's WebView (Capacitor); the dropdown
          // options below still show the full address, and title carries it for
          // long-press/hover.
          title={fromAddress || 'Add an address to send from'}
          onChange={(e) => onFromChange(e.target.value)}
          className="mt-0.5 w-full max-w-full truncate bg-transparent font-mono text-[10.5px] text-foreground focus:outline-none disabled:text-subtle"
        >
          {fromOptions.length === 0 ? (
            // The npub is never a usable From, so an account with no alias has
            // nothing to send from. Say so instead of showing a dead sender.
            <option value="" disabled>
              No sending address
            </option>
          ) : (
            <>
              {fromAddress === '' && (
                // A reply whose original mailbox isn't owned starts here. Keep
                // the select on an explicit placeholder so Send cannot fall
                // through to an unrelated default.
                <option value="" disabled>
                  Choose a sending address
                </option>
              )}
              {fromOptions.map((a) => (
                <option key={a} value={a} className="font-mono">
                  {a}
                </option>
              ))}
            </>
          )}
        </select>
        {/* No purchased alias yet: the npub is not a usable sender, so there
            is nothing to send from until the user gets an alias. Opens the
            in-app buy flow — it used to new-tab to "/", where the landing's
            returning-owner redirect would bounce an owner straight back to
            the inbox. */}
        {!hasAlias && (
          <button
            type="button"
            onClick={onBuyAddress}
            className="mt-1 inline-block text-[10.5px] text-muted-foreground underline hover:text-foreground"
          >
            Get an alias →
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={onAddAttachments}
        disabled={sending}
        title="Attach files"
        aria-label="Attach files"
        className="flex h-8 w-8 flex-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <PaperclipIcon className="h-4 w-4" />
      </button>
      <div className="relative flex-none">
        <button
          type="button"
          // A lock STATUS indicator: green closed lock when this message will
          // be encrypted, red open lock when it won't. Green → click toggles
          // encryption off; red → click reveals WHY it's off (a popover with
          // the reason, and a CTA to set up a key when that's the fix).
          onClick={() => {
            if (encrypt) onToggleEncrypt()
            else if (canEncrypt) onToggleEncrypt()
            else onToggleLockInfo()
          }}
          aria-label={
            encrypt
              ? mixed
                ? 'Partly encrypted — details'
                : 'Encrypted — click to turn off'
              : 'Not encrypted — why?'
          }
          title={
            encrypt
              ? mixed
                ? `Mixed: encrypted for ${recipientsCount - missingKeysCount}, plaintext for ${missingKeysCount}`
                : 'Encrypted with PGP — click to turn off'
              : canEncrypt
                ? 'Not encrypted — click to encrypt'
                : 'Not encrypted — click to see why'
          }
          className={[
            'flex h-8 w-8 items-center justify-center rounded-md transition-colors',
            encrypt && !mixed
              ? 'text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-500'
              : encrypt && mixed
                ? 'text-amber-600 hover:bg-amber-500/10 dark:text-amber-500'
                : 'text-destructive hover:bg-destructive/10',
          ].join(' ')}
        >
          {encrypt ? <LockIcon className="h-4 w-4" /> : <LockOpenIcon className="h-4 w-4" />}
        </button>

        {showLockInfo && noEncryptReason && (
          <>
            {/* Click-away layer so the popover closes on any outside click. */}
            <div className="fixed inset-0 z-40" onClick={onDismissLockInfo} />
            <div className="absolute bottom-full right-0 z-50 mb-2 w-60 rounded-md border border-border bg-card p-3 shadow-lg">
              <div className="flex items-start gap-2">
                <LockOpenIcon
                  className={`mt-px h-3.5 w-3.5 flex-none ${encrypt && mixed ? 'text-amber-600 dark:text-amber-500' : 'text-destructive'}`}
                />
                <p className="text-[11.5px] leading-relaxed text-foreground">
                  {noEncryptReason.text}
                </p>
              </div>
              {noEncryptReason.action && (
                <Button
                  size="sm"
                  variant="primary"
                  className="mt-2 w-full"
                  onClick={onRunLockFix}
                >
                  {noEncryptReason.cta}
                </Button>
              )}
            </div>
          </>
        )}
      </div>
      {showSend && (
        <Button variant="primary" onClick={onSend} disabled={!canSend}>
          {sending ? 'Sending…' : 'Send'}
        </Button>
      )}
    </div>
  )
}