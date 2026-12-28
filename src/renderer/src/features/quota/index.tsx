import { startDispatch } from './dispatch'
import { startQuota } from './store'
import './quota.css'

/**
 * Quota feature: reads each agent's remaining plan usage and splits To do tasks across agents in
 * proportion to it. Readings, Run plan's queue and auto-dispatch live at module level, so they keep
 * working while the view is closed.
 */
startQuota()
startDispatch()

export { QuotaView } from './QuotaView'
/** Compact per-agent usage bars for the top bar. */
export { QuotaMeter } from './QuotaMeter'
