import {
  AtSignIcon,
  InboxIcon,
  PaperclipIcon,
  PenIcon,
  SunIcon,
  KeyIcon,
  LockIcon,
  HelpIcon,
} from '@/app/components/ui/icons'

export type SectionId =
  | 'addresses'
  | 'workspace'
  | 'relays'
  | 'attachments'
  | 'composing'
  | 'folders'
  | 'encryption'
  | 'security'
  | 'appearance'
  | 'help'

export const SECTIONS: { id: SectionId; label: string; icon: typeof AtSignIcon }[] = [
  { id: 'addresses', label: 'Addresses', icon: AtSignIcon },
  { id: 'workspace', label: 'Workspace', icon: InboxIcon },
  { id: 'relays', label: 'Mail server', icon: InboxIcon },
  { id: 'attachments', label: 'Attachment server', icon: PaperclipIcon },
  { id: 'composing', label: 'Composing', icon: PenIcon },
  { id: 'folders', label: 'Folders & labels', icon: InboxIcon },
  { id: 'encryption', label: 'Encryption', icon: LockIcon },
  { id: 'security', label: 'Security', icon: KeyIcon },
  { id: 'appearance', label: 'Appearance', icon: SunIcon },
  { id: 'help', label: 'Help', icon: HelpIcon },
]