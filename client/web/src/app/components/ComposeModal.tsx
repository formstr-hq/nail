import { useEffect, useMemo, useRef, useState } from 'react'
import { useAccountStore } from '@/app/store/account'
import { useSettingsStore } from '@/app/store/settings'
import { useMailStore } from '@/app/store/mail'
import { sendMail, isUnregisteredSenderError } from '@/app/lib/mail/send'
import { protocolSigner } from '@/app/lib/nostr/protocol-signer'
import {
  attachmentLimitError,
  type AttachmentUploadProgress,
  type PendingAttachment,
} from '@/app/lib/mail/attachmentUpload'
import {
  signatureBlock,
  parseRecipients,
  deriveFromAddress,
  deriveFromOptions,
} from '@/app/lib/mail/composeFields'
import type { ResolveContext } from '@/app/lib/mail/resolve'
import type { Draft } from '@/app/lib/mail/draft'
import { useContacts } from '@/app/hooks/useContacts'
import { useIsDesktop } from '@/app/hooks/useIsDesktop'
import { useComposerEncryption, noEncryptReason } from '@/app/hooks/compose/useComposerEncryption'
import { useAttachmentServers } from '@/app/hooks/compose/useAttachmentServers'
import { useRecipientAutocomplete } from '@/app/hooks/compose/useRecipientAutocomplete'
import { ownKeypairFor } from '@/app/lib/pgp/keyring'
import { getSessionPassphrase, setSessionPassphrase } from '@/app/lib/pgp/session'
import { ComposerMinimized, ComposerHeader, DiscardBanner } from '@/app/components/compose/ComposerChrome'
import { RecipientField, SubjectField } from '@/app/components/compose/RecipientField'
import {
  ErrorBanner,
  FromUnavailableBanner,
  DiscoveryBanner,
  EncryptedBanner,
  AliasFix,
  BridgeResolvingBanner,
  BridgeUnavailableBanner,
} from '@/app/components/compose/StatusBanners'
import { ComposerFooter } from '@/app/components/compose/ComposerFooter'
import {
  ComposerAttachments,
  type ComposerAttachment,
} from '@/app/components/compose/ComposerAttachments'
import { AttachmentServerPicker } from '@/app/components/compose/AttachmentServerPicker'
import { PaperclipIcon } from '@/app/components/ui/icons'

interface ComposeModalProps {
  onClose: () => void
  ctx: ResolveContext
  /** Non-null once bridge resolution settled with no usable outbound bridge —
   *  external recipients cannot be delivered this session; surfaced instead of
   *  only logged (D4). */
  bridgeError?: string | null
  /** True while any bridge probe is still in flight — distinct from a failed
   *  resolution, so the composer doesn't claim unavailability prematurely. */
  bridgeResolving?: boolean
  draft?: Draft
  /** The user's own addresses, so the recipient picker never suggests them. */
  selfAddresses: string[]
  /** Registered NIP-05 aliases this account owns — the only Froms the bridge
   *  will accept for external recipients. Used to word the guard message and
   *  to keep the npub out of the bridge path. */
  ownedAliases: string[]
  // Minimized state is owned by the parent so the "Write" action can restore an
  // already-open composer instead of silently replacing its draft.
  minimized: boolean
  setMinimized: (minimized: boolean) => void
  /** Opens Settings on the Encryption tab — the CTA when the user has no key. */
  onOpenEncryptionSettings: () => void
  /** Opens the in-app buy-address flow (the "Get an alias" CTAs). */
  onBuyAddress: () => void
}

export function ComposeModal({
  onClose,
  ctx,
  bridgeError,
  bridgeResolving,
  draft,
  selfAddresses,
  ownedAliases,
  minimized,
  setMinimized,
  onOpenEncryptionSettings,
  onBuyAddress,
}: ComposeModalProps) {
  const { account, active } = useAccountStore()
  const { settings } = useSettingsStore()
  const inboxFilter = useMailStore((s) => s.inboxFilter)
  const contacts = useContacts(selfAddresses)
  const isDesktop = useIsDesktop()

  // The signature is a stored setting that nothing used to apply. Prefilling
  // it rather than appending at send time means the sender can see and edit
  // what goes out, instead of it appearing only in the recipient's copy.
  const [to, setTo] = useState(draft?.to ?? '')
  const [subject, setSubject] = useState(draft?.subject ?? '')
  const [body, setBody] = useState(
    () => `${signatureBlock(settings.signature)}${draft?.body ?? ''}`,
  )
  // The prefilled baseline the body is measured against for dirtiness. The
  // FIRST value is a ref (a late-arriving signature must not shift it), and the
  // signature-fold effect below keeps it in lockstep. `baseline` state mirrors
  // the ref for render-time comparison without accessing the ref in render.
  const initialBodyRef = useRef(body)
  const [baseline, setBaseline] = useState(body)
  const [sending, setSending] = useState(false)
  const [attachmentProgress, setAttachmentProgress] = useState<AttachmentUploadProgress | null>(
    null,
  )
  const [error, setError] = useState('')
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const uploadServers = useAttachmentServers({
    pubkey: account?.pubkey,
    settings,
    enabled: attachments.length > 0,
  })
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  // A local From pick always wins over the derived default. Keeping it here
  // (rather than mirroring it into the sidebar's inbox filter) means composing
  // from an alias never changes which inbox the user is reading — and a reply's
  // pinned From is not undone by unrelated sidebar navigation.
  const [pickedFrom, setPickedFrom] = useState<string | null>(null)

  const toRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // Set only while attachments can still be cancelled (before delivery starts).
  const uploadAbortRef = useRef<AbortController | null>(null)

  // A reply pins the account address the original message was delivered to;
  // only an explicit pick in this composer can override it. If that mailbox is
  // not one the account can send from, do NOT fall back to another alias —
  // start with no From and make the user choose explicitly.
  const preferredFrom = pickedFrom ?? draft?.from
  const mustChooseFrom = Boolean(draft?.fromUnavailable) && !pickedFrom

  const fromAddress = useMemo(
    () =>
      mustChooseFrom
        ? ''
        : deriveFromAddress({
            preferredFrom,
            inboxFilter,
            selfAddresses,
            senderAddress: settings.senderAddress,
            ownedAliases,
          }),
    [
      mustChooseFrom,
      preferredFrom,
      inboxFilter,
      selfAddresses,
      settings.senderAddress,
      ownedAliases,
    ],
  )
  const fromOptions = useMemo(
    () => deriveFromOptions(selfAddresses, fromAddress),
    [selfAddresses, fromAddress],
  )

  const recipients = useMemo(() => parseRecipients(to), [to])
  const hasAlias = ownedAliases.length > 0

  const encryption = useComposerEncryption({
    settings,
    fromAddress,
    recipients,
    discover: true,
  })
  const { canEncrypt, encrypt, mixed, missingKeys, discovering, hasFromKey, setUserOverride } =
    encryption
  const reason = noEncryptReason({
    encrypt,
    mixed,
    missingKeys,
    hasFromKey,
    recipientCount: recipients.length,
    fromAddress,
    onOpenEncryptionSettings,
  })
  // Anchored popover explaining the red lock; toggled by clicking it.
  const [showLockInfo, setShowLockInfo] = useState(false)

  // --- recipient autocomplete over past correspondents ---
  const autocomplete = useRecipientAutocomplete({
    to,
    contacts,
    onPick: setTo,
    toInputRef: toRef,
  })

  // A reply already knows its recipient, so the cursor belongs in the body.
  useEffect(() => {
    if (draft?.to) bodyRef.current?.focus()
    else toRef.current?.focus()
  }, [draft?.to])

  // The signature loads after mount, so fold it into the body once it arrives —
  // but only while the body still matches the baseline, so this never clobbers
  // text the user has typed. Moving the baseline in lockstep keeps `isDirty`
  // honest.
  useEffect(() => {
    const nextInitial = `${signatureBlock(settings.signature)}${draft?.body ?? ''}`
    if (nextInitial === initialBodyRef.current) return
    if (body === initialBodyRef.current) setBody(nextInitial)
    initialBodyRef.current = nextInitial
    setBaseline(nextInitial)
  }, [settings.signature, draft?.body, body])

  // Anything the user typed beyond what was prefilled.
  const isDirty =
    to !== (draft?.to ?? '') ||
    subject !== (draft?.subject ?? '') ||
    body !== baseline ||
    attachments.length > 0

  function addFiles(files: FileList | null) {
    if (!files?.length) return
    const limitError = attachmentLimitError(
      [...attachments, ...Array.from(files)].map((f) => f.size),
    )
    if (limitError) {
      setError(limitError)
      return
    }
    const next: ComposerAttachment[] = Array.from(files).map((file) => ({
      id: crypto.randomUUID(),
      file,
      filename: file.name || 'attachment',
      contentType: file.type || 'application/octet-stream',
      size: file.size,
    }))
    setAttachments((current) => [...current, ...next])
    setError('')
  }

  function cancelUpload() {
    uploadAbortRef.current?.abort()
  }

  function requestClose() {
    // Closing mid-upload stops the send but keeps the draft on screen, so
    // nothing goes out behind a closed composer and nothing typed is lost.
    if (uploadAbortRef.current) {
      cancelUpload()
      setConfirmingDiscard(true)
      return
    }
    if (isDirty && !sending) setConfirmingDiscard(true)
    else onClose()
  }
  // Latest values for the window-level Escape/mousedown effects, which must not
  // re-bind the listeners on every keystroke. Synced in an effect (writing a ref
  // during render is a React violation).
  const closeStateRef = useRef({ isDirty, sending, requestClose })
  useEffect(() => {
    closeStateRef.current = { isDirty, sending, requestClose }
  })

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      // Escape backs out of the confirmation first, so it can never be the
      // key that discards a draft.
      if (confirmingDiscard) setConfirmingDiscard(false)
      else if (minimized) setMinimized(false)
      else closeStateRef.current.requestClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmingDiscard, minimized, setMinimized])

  // On desktop the composer is a docked panel that leaves the rest of the app
  // usable, so clicking away should tuck it out of the way rather than nag —
  // a draft is never lost, just minimized. On phones the panel is a full sheet
  // whose backdrop is the way out, so that path (below) still closes.
  useEffect(() => {
    if (minimized) return
    function onPointerDown(e: MouseEvent) {
      if (!window.matchMedia('(min-width: 768px)').matches) return
      if (panelRef.current?.contains(e.target as Node)) return
      setMinimized(true)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [minimized, setMinimized])

  async function handleSend() {
    // A subject is not required — RFC 2822 allows an empty one, and the reader
    // shows "(no subject)". Only a recipient and a usable From are mandatory:
    // sending with no From would only fail ownership in send.ts.
    if (!account || !active || !to.trim() || !fromAddress) return
    const toList = parseRecipients(to)
    setSending(true)
    setError('')
    const abort = attachments.length > 0 ? new AbortController() : null
    uploadAbortRef.current = abort
    try {
      // The From alias's own key signs any encrypted body; unlock it if locked.
      // Encryption itself happens in send.ts (once — see ADR-006), but the
      // passphrase prompt belongs here, where the composer knows the From alias
      // and can surface a blocked send.
      const fromKey = ownKeypairFor(settings, fromAddress)
      let passphrase =
        fromKey?.passphraseProtected ? getSessionPassphrase(fromKey.fingerprint) ?? undefined : undefined
      if (encrypt && fromKey?.passphraseProtected && !passphrase) {
        const entered = window.prompt('Enter your PGP key passphrase to sign this message')
        if (!entered) {
          setError('A passphrase is required to sign and send an encrypted message.')
          setSending(false)
          return
        }
        setSessionPassphrase(fromKey.fingerprint, entered)
        passphrase = entered
      }

      let pendingAttachments: PendingAttachment[] | undefined
      let attachmentServers: string[] | undefined
      if (attachments.length > 0) {
        pendingAttachments = await Promise.all(
          attachments.map(async (attachment) => ({
            filename: attachment.filename,
            contentType: attachment.contentType,
            data: new Uint8Array(await attachment.file.arrayBuffer()),
          })),
        )
        attachmentServers = await uploadServers.resolveSelected()
        if (attachmentServers.length === 0) {
          throw new Error(
            uploadServers.servers?.length
              ? 'Choose at least one server for your attachments.'
              : 'Choose an attachment server in Settings before sending attachments.',
          )
        }
        setAttachmentProgress({
          index: 1,
          total: attachments.length,
          filename: attachments[0].filename,
          phase: 'encrypting',
        })
      }

      await sendMail({
        from: { address: fromAddress },
        senderPubkey: account.pubkey,
        to: toList,
        subject,
        body,
        inReplyTo: draft?.inReplyTo,
        references: draft?.references,
        attachments: pendingAttachments,
        attachmentServers,
        onAttachmentProgress: setAttachmentProgress,
        signal: abort?.signal,
        onDelivering: () => {
          uploadAbortRef.current = null
          setAttachmentProgress(null)
        },
        ctx,
        signer: protocolSigner(active),
        // The backend's owned-alias list, so a stale/transient NIP-05 probe
        // cannot reject an address this account demonstrably owns.
        ownedAliases,
        // NIP-98 auth for the bridge send-wrap API (see lib/mail/deliver.ts).
        active,
        // The composer lock state, not the body: send.ts applies PGP exactly
        // once, per-recipient, to the plaintext body. Passing an armored body
        // as well (the old shape) nested two layers.
        encrypt,
        pgpPassphrase: passphrase,
        pgp: {
          pgpKeys: settings.pgpKeys,
          pgpKeyring: settings.pgpKeyring,
        },
      })
      onClose()
    } catch (e) {
      setError(
        abort?.signal.aborted
          ? 'Sending cancelled. Your draft and attachments are still here.'
          : e instanceof Error
            ? e.message
            : String(e),
      )
    } finally {
      uploadAbortRef.current = null
      setSending(false)
      setAttachmentProgress(null)
    }
  }

  // One-click fix for the bridge-sender bounce: switch this composer to an
  // owned alias without changing the inbox the user is reading. Clearing the
  // error lets the banner fall away once the sender is legal again.
  function switchToAlias() {
    if (ownedAliases.length === 0) return
    setPickedFrom(ownedAliases[0])
    setError('')
  }

  if (minimized) {
    return <ComposerMinimized subject={subject} onRestore={() => setMinimized(false)} />
  }

  const canSend = Boolean(to.trim()) && Boolean(fromAddress) && !sending
  // Phones put Send in the top bar (Gmail-style) so the keyboard never hides
  // it; desktop keeps it in the footer next to From and the lock.
  const sendInHeader = !isDesktop

  return (
    <div
      // Full-screen sheet on phones; a docked panel from md up. On desktop the
      // wrapper lets clicks through (`md:pointer-events-none`) so the rest of
      // the app stays usable while composing — the outside-click-to-minimize
      // effect above handles tucking the panel away. On phones the backdrop is
      // solid and is the way out of the sheet.
      // Phones: a full-screen sheet (the windowed bottom-sheet felt cramped).
      // md+: a docked panel from the bottom-right that leaves the app usable.
      className="pointer-events-auto fixed inset-0 z-50 flex flex-col bg-foreground/20 md:pointer-events-none md:items-end md:justify-end md:bg-transparent md:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="New message"
        // Full height on phones (safe-area padded top and bottom so the header
        // clears the notch and the footer clears the home bar; the insets are 0
        // on desktop, so these are inert there); a fixed docked card from md up.
        className="pointer-events-auto safe-top safe-bottom flex h-full w-full flex-col overflow-hidden border border-border bg-card shadow-2xl md:h-[32rem] md:max-w-xl md:rounded-xl"
      >
        <ComposerHeader
          isReply={Boolean(draft?.inReplyTo)}
          onMinimize={() => setMinimized(true)}
          onClose={requestClose}
          send={sendInHeader ? { sending, canSend, onSend: handleSend } : undefined}
        />

        {confirmingDiscard && (
          <DiscardBanner
            onKeep={() => setConfirmingDiscard(false)}
            onDiscard={onClose}
          />
        )}

        <div className="flex flex-col divide-y divide-border border-b border-border">
          <RecipientField
            to={to}
            toInputRef={toRef}
            onToChange={(value) => {
              setTo(value)
              autocomplete.resetActiveSuggestion()
            }}
            onFocus={autocomplete.onRecipientFocus}
            onBlur={autocomplete.onRecipientBlur}
            onKeyDown={autocomplete.onRecipientKeyDown}
            suggestions={autocomplete.suggestions}
            activeIndex={autocomplete.activeIndex}
            onPickSuggestion={autocomplete.applySuggestion}
          />
          <SubjectField subject={subject} onChange={setSubject} />
        </div>

        <textarea
          ref={bodyRef}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Write your message"
          className="min-h-[8rem] flex-1 resize-none bg-transparent px-3.5 py-3 text-[13.5px] leading-relaxed text-foreground placeholder:text-subtle focus:outline-none"
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          aria-label="Choose files to attach"
          className="hidden"
          onChange={(e) => {
            addFiles(e.target.files)
            e.target.value = ''
          }}
        />

        <ComposerAttachments
          attachments={attachments}
          disabled={sending}
          onRemove={(id) => setAttachments((current) => current.filter((a) => a.id !== id))}
        >
          <AttachmentServerPicker
            servers={uploadServers.servers}
            selected={uploadServers.selected}
            disabled={sending}
            onToggle={uploadServers.toggle}
          />
        </ComposerAttachments>

        {sending && attachmentProgress && (
          <div
            role="status"
            aria-live="polite"
            className="mx-3.5 mb-2 flex flex-col gap-1.5 rounded-md border border-border bg-muted px-3 py-2"
          >
            <div className="flex items-center gap-2 text-[11.5px] text-foreground">
              <PaperclipIcon className="h-3.5 w-3.5 flex-none text-subtle" />
              <span className="min-w-0 flex-1 truncate">
                {attachmentProgress.phase === 'encrypting' &&
                  `Encrypting ${attachmentProgress.filename}…`}
                {attachmentProgress.phase === 'uploading' &&
                  `Uploading ${attachmentProgress.filename} to your attachment server…`}
                {attachmentProgress.phase === 'done' &&
                  `Uploaded ${attachmentProgress.filename}`}
              </span>
              <span className="flex-none font-mono text-[10px] text-subtle">
                {attachmentProgress.index} / {attachmentProgress.total}
              </span>
              <button
                type="button"
                onClick={cancelUpload}
                className="flex-none text-[11.5px] font-medium text-foreground underline underline-offset-2"
              >
                Cancel
              </button>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-background">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-150"
                style={{
                  width: `${
                    attachmentProgress.phase === 'done'
                      ? 100
                      : attachmentProgress.phase === 'uploading' &&
                          attachmentProgress.totalBytes
                        ? Math.min(
                            99,
                            Math.round(
                              ((attachmentProgress.uploadedBytes ?? 0) /
                                attachmentProgress.totalBytes) *
                                100,
                            ),
                          )
                        : 8
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {error && (
          <ErrorBanner
            error={error}
            fix={isUnregisteredSenderError(error) ? <AliasFix alias={ownedAliases[0]} onSwitch={switchToAlias} onBuyAddress={onBuyAddress} /> : undefined}
          />
        )}

        {mustChooseFrom && <FromUnavailableBanner />}

        {bridgeResolving && !bridgeError && <BridgeResolvingBanner />}

        {bridgeError && <BridgeUnavailableBanner message={bridgeError} />}

        {discovering && !encrypt && <DiscoveryBanner />}

        {encrypt && (
          <EncryptedBanner
            mixed={mixed}
            encryptedCount={recipients.length - missingKeys.length}
            missingKeys={missingKeys}
          />
        )}

        <ComposerFooter
          fromAddress={fromAddress}
          fromOptions={fromOptions}
          onFromChange={(address) => {
            // Local to this composer: choosing the sender must not switch the
            // inbox being read, and a reply's pinned From must not change just
            // because the sidebar moved.
            setPickedFrom(address)
            setError('')
          }}
          hasAlias={hasAlias}
          onBuyAddress={onBuyAddress}
          encrypt={encrypt}
          mixed={mixed}
          canEncrypt={canEncrypt}
          missingKeysCount={missingKeys.length}
          recipientsCount={recipients.length}
          onToggleEncrypt={() => {
            if (encrypt) setUserOverride(false)
            else setUserOverride(true)
          }}
          onToggleLockInfo={() => setShowLockInfo((v) => !v)}
          showLockInfo={showLockInfo}
          noEncryptReason={reason}
          onDismissLockInfo={() => setShowLockInfo(false)}
          onRunLockFix={() => {
            setShowLockInfo(false)
            reason?.action?.()
          }}
          sending={sending}
          canSend={canSend}
          onSend={handleSend}
          onAddAttachments={() => fileInputRef.current?.click()}
          showSend={!sendInHeader}
        />
      </div>
    </div>
  )
}