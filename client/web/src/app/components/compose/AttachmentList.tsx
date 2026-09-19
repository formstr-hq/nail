import { useRef } from 'react'
import { PaperclipIcon, XIcon, AlertIcon } from '@/app/components/ui/icons'
import { formatSize } from '@/app/lib/mail/attachments'
import type { ComposeAttachment } from '@/app/lib/mail/send'

/**
 * The composer's attach affordance + picked-file chips. Pure presenter —
 * state and the Android size gate live in `useComposerAttachments`.
 */
export function AttachmentList({
  attachments,
  notice,
  onDismissNotice,
  onAddFiles,
  onRemove,
}: {
  attachments: ComposeAttachment[]
  notice: string
  onDismissNotice: () => void
  onAddFiles: (files: FileList) => void
  onRemove: (index: number) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <div className="flex flex-col gap-1.5 border-t border-border px-3.5 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
          aria-label="Attach files"
        >
          <PaperclipIcon className="h-3.5 w-3.5" />
          Attach
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) onAddFiles(e.target.files)
            e.target.value = ''
          }}
        />

        {attachments.map((a, i) => (
          <span
            key={`${a.filename}-${i}`}
            className="flex items-center gap-1.5 rounded-md border border-border bg-foreground/5 px-2 py-1 text-[11.5px] text-foreground"
          >
            <span className="max-w-[10rem] truncate" title={a.filename}>
              {a.filename}
            </span>
            <span className="text-subtle">{formatSize(a.bytes.byteLength)}</span>
            <button
              type="button"
              onClick={() => onRemove(i)}
              aria-label={`Remove ${a.filename}`}
              className="text-muted-foreground hover:text-destructive"
            >
              <XIcon className="h-3 w-3" />
            </button>
          </span>
        ))}
      </div>

      {notice && (
        <div className="flex items-start gap-1.5 text-[11px] leading-relaxed text-amber-600 dark:text-amber-500">
          <AlertIcon className="mt-px h-3 w-3 flex-none" />
          <span className="flex-1">{notice}</span>
          <button type="button" onClick={onDismissNotice} className="text-muted-foreground hover:text-foreground">
            <XIcon className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  )
}
