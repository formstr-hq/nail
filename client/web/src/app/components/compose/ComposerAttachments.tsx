import { formatSize } from '@/app/lib/mail/attachments'
import { IconButton } from '@/app/components/ui/Button'
import { PaperclipIcon, XIcon } from '@/app/components/ui/icons'

export interface ComposerAttachment {
  id: string
  file: File
  filename: string
  contentType: string
  size: number
}

/**
 * Files queued in the composer. They are encrypted and uploaded to the user's
 * attachment server when Send is pressed, not at pick time — removing one
 * before sending costs nothing.
 */
export function ComposerAttachments({
  attachments,
  disabled,
  onRemove,
}: {
  attachments: ComposerAttachment[]
  /** True while sending: the files are already on their way, so removing one
   *  from the list would not stop it going out. */
  disabled: boolean
  onRemove: (id: string) => void
}) {
  if (attachments.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5 border-t border-border px-3.5 py-2">
      {attachments.map((attachment) => (
        <div
          key={attachment.id}
          className="flex items-center gap-2 rounded-md border border-border bg-muted px-2.5 py-1.5"
        >
          <PaperclipIcon className="h-3.5 w-3.5 flex-none text-subtle" />
          <span
            className="min-w-0 flex-1 truncate text-[12px] text-foreground"
            title={attachment.filename}
          >
            {attachment.filename}
          </span>
          <span className="flex-none font-mono text-[10px] text-subtle">
            {formatSize(attachment.size)}
          </span>
          <IconButton
            title={`Remove ${attachment.filename}`}
            aria-label={`Remove ${attachment.filename}`}
            disabled={disabled}
            onClick={() => onRemove(attachment.id)}
          >
            <XIcon className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      ))}
      <p className="text-[10.5px] leading-relaxed text-subtle">
        Files are encrypted and uploaded when you send.
      </p>
    </div>
  )
}
