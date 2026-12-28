import { useLayoutEffect, useRef, useState } from 'react'
import { SendHorizontal } from 'lucide-react'
import { AGENT_PRESETS, type Workspace } from '@shared/types'
import { useStore } from '../store'

type Target = 'all' | 'idle' | string

/** Sends one prompt to many agents at once: the quickest way to fan work out across the grid. */
export function BroadcastBar({ workspace }: { workspace: Workspace }): JSX.Element {
  const [text, setText] = useState('')
  const [target, setTarget] = useState<Target>('all')
  const input = useRef<HTMLTextAreaElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 400))
    observer.observe(input.current!)
    return () => observer.disconnect()
  }, [])
  const statuses = useStore((s) => s.statuses)

  const live = workspace.panes.filter((p) => statuses[p.id] === 'idle' || statuses[p.id] === 'working')
  const agentPanes = live.filter((p) => p.agent !== 'shell')
  const idle = agentPanes.filter((p) => statuses[p.id] === 'idle')
  const closed = target !== 'all' && target !== 'idle' && !workspace.panes.some((p) => p.id === target)
  const recipients = target === 'all' ? agentPanes : target === 'idle' ? idle : live.filter((p) => p.id === target)

  const send = (): void => {
    const prompt = text.trim()
    if (!prompt || !recipients.length) return
    for (const { id } of recipients) window.api.pty.sendPrompt(id, prompt)
    setText('')
  }

  return (
    <div className="broadcast">
      <select
        className="broadcast__target"
        aria-label="Send to"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
      >
        <option value="all">All agents ({agentPanes.length})</option>
        <option value="idle">Idle agents ({idle.length})</option>
        {closed && <option disabled value={target}>Pane closed · choose another</option>}
        {workspace.panes.map((p, i) => (
          <option key={p.id} value={p.id} disabled={!live.includes(p)}>
            Pane {i + 1}, {AGENT_PRESETS[p.agent].label}
          </option>
        ))}
      </select>
      <textarea
        ref={input}
        className="broadcast__input"
        aria-label="Prompt"
        rows={1}
        title="Enter sends, Shift+Enter adds a line."
        placeholder={recipients.length
          ? compact ? 'Prompt…' : 'Prompt the selected agents. Enter sends, Shift+Enter adds a line.'
          : 'No recipients ready. Choose another target or wait.'}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
            e.preventDefault()
            send()
          }
        }}
      />
      <button type="button" className="btn btn--primary broadcast__send" onClick={send} disabled={!text.trim() || !recipients.length}>
        <SendHorizontal size={14} />
        Send
      </button>
    </div>
  )
}
