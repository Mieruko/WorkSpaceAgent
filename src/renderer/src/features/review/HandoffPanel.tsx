import { useRef, useState } from 'react'
import { ClipboardCopy, FileText } from 'lucide-react'
import { freshnessLabel, type Against, type Freshness } from './evidence'
import { handoffMarkdown, type HandoffReport } from './report'
import './review.css'

export function FreshnessBadge({ value, against }: { value: Freshness; against?: Against }): JSX.Element {
  return <span className={`rv-fresh rv-fresh--${value}`}>{freshnessLabel(value, against)}</span>
}

/**
 * Preview first, copy second. Nothing is written to disk or sent anywhere. An open preview follows the task, so the
 * copied text never describes an earlier state; while files are being read, copying waits.
 */
export function HandoffPanel({ report, ready }: { report: () => HandoffReport; ready: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState({ text: '', message: '' })
  const shown = useRef('')
  if (open && ready) shown.current = handoffMarkdown(report())
  const text = shown.current
  return <section className="rv-handoff">
    <div className="kb-review-section-head"><h3>Handoff report</h3>
      <button type="button" className="kb-button" aria-expanded={open} disabled={!ready && !open} onClick={() => setOpen(!open)}>
        <FileText size={13} aria-hidden="true" />{open ? 'Hide preview' : 'Preview report'}</button>
      {open && <button type="button" className="kb-button kb-button-primary" disabled={!ready} onClick={() => {
        navigator.clipboard.writeText(text).then(() => setCopied({ text, message: 'Copied.' }), () => setCopied({ text, message: 'Could not copy. Select the text and press Ctrl+C.' }))
      }}><ClipboardCopy size={13} aria-hidden="true" />Copy Markdown</button>}
    </div>
    <p className="kb-hint">Goal, changes, criteria, checks and next steps. Accounts, local paths, keys and terminal output are left out.{' '}
      <span role="status">{open && !ready ? 'Updating…' : copied.text !== text ? copied.message === 'Copied.' && 'The report changed after you copied it.' : copied.message}</span></p>
    {open && <textarea className="rv-report" aria-label="Handoff report preview" readOnly rows={16} value={text} />}
  </section>
}
