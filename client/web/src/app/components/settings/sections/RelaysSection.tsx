import { ServerManager } from '@/app/components/ServerManager'
import { Field } from '@/app/components/settings/Field'
import { FORMSTR_RELAY_URL } from '@/app/lib/nostr/constants'

export function RelaysSection({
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
      label="Mail server"
      hint="Which server should store your mails? Your messages are encrypted before they reach it, and you can change this at any time."
    >
      {loading ? (
        <p className="text-[11.5px] text-subtle">Loading your mail server…</p>
      ) : (
        <ServerManager
          kind="mail"
          defaultServer={FORMSTR_RELAY_URL}
          defaultEnabled={defaultEnabled}
          onDefaultChange={onDefaultChange}
          extras={extras}
          onExtrasChange={onExtrasChange}
        />
      )}
    </Field>
  )
}
