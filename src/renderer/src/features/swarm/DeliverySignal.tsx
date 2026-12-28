import { Clock3, FilePenLine, Gauge, Hand, MailWarning, Send } from 'lucide-react'
import type { DeliverySignal } from './task-monitor'

const icons = { draft: FilePenLine, approval: Hand, check: MailWarning, limit: Gauge, waiting: Clock3, sent: Send }

export function SignalIcon({ signal }: { signal: DeliverySignal }): JSX.Element {
  const Icon = icons[signal]
  return <Icon size={13} aria-hidden="true" />
}
