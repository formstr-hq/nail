import { ServerManager } from '@/app/components/ServerManager'
import { Field } from '@/app/components/settings/Field'
import { FORMSTR_BLOSSOM_URL } from '@/app/lib/nostr/constants'

export function AttachmentsSection({
  defaultEnabled,
  onDefaultChange,
  extras,
  onExtrasChange,
  loading,
}: {
  defaultEnabled: boolean
  onDefaultChange: (enabled: boolean) => void
  extras: string[]
  onExtrasChange: (extras: string[]) => void
  loading: boolean
}) {
  return (
    <Field
      label="Attachment server"
      hint="Which server should store your attachments? Files are encrypted before upload and downloaded only when you open them."
    >
      {loading ? (
        <p className="text-[11.5px] text-subtle">Loading your attachment server…</p>
      ) : (
        <ServerManager
          kind="attachments"
          defaultServer={FORMSTR_BLOSSOM_URL}
          defaultEnabled={defaultEnabled}
          onDefaultChange={onDefaultChange}
          extras={extras}
          onExtrasChange={onExtrasChange}
        />
      )}
    </Field>
  )
}
