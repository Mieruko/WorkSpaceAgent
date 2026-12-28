import type { Swarm, SwarmQuality, SwarmQualityInput, SwarmTask } from '../../shared/features/swarm'

/** Validate Lead's assessment; WSA checks consistency/versioning, Lead judges the product evidence. */
export function assessQuality(swarm: Swarm, by: string, input: SwarmQualityInput, revision: string, tasks: SwarmTask[], now: number): SwarmQuality {
  if (!Number.isInteger(input.expected_version) || input.expected_version !== (swarm.quality?.version ?? 0)) throw new Error('Stale quality version. Read current quality before deciding.')
  if (typeof input.reason !== 'string' || !input.reason.trim()) throw new Error('Explain why criteria or direction changed and the impact on the original mission.')
  if (input.max_parallel !== undefined && input.max_parallel !== null && (!Number.isInteger(input.max_parallel) || input.max_parallel < 0 || input.max_parallel > 1000)) throw new Error('max_parallel must be a non-negative integer or null for available capacity.')
  if (!Array.isArray(input.criteria) || !input.criteria.length || input.criteria.length > 100) throw new Error('Define 1-100 product acceptance criteria.')
  const ids = new Set<string>()
  const criteria = input.criteria.map((c) => {
    if (!c || typeof c.id !== 'string' || !c.id.trim() || ids.has(c.id) || typeof c.requirement !== 'string' || !c.requirement.trim()) throw new Error('Criteria need unique ids and observable requirements.')
    ids.add(c.id)
    if (!['unverified', 'verified', 'failing', 'deferred'].includes(c.status)) throw new Error('Invalid criterion status.')
    if ((c.status === 'verified' || c.status === 'failing') && (typeof c.evidence !== 'string' || !c.evidence.trim())) throw new Error('Verified/failing requirements need traceable evidence.')
    if (c.status === 'deferred' && (typeof c.reason !== 'string' || !c.reason.trim())) throw new Error('Deferred requirements need a reason and impact.')
    if ((c.status === 'verified' || c.status === 'failing') && (input.revision !== revision || c.revision !== revision)) throw new Error('Evidence must match the current code revision from inspect_task.')
    return structuredClone(c)
  })
  const list = (value: unknown): value is string[] => Array.isArray(value) && value.every((s) => typeof s === 'string' && !!s.trim())
  const assessment = input.revision ? {
    revision: input.revision, integration: input.integration ?? [], remaining: input.remaining ?? [], report: input.report ?? ''
  } : undefined
  if (assessment && (assessment.revision !== revision || !list(assessment.integration) || !list(assessment.remaining))) throw new Error('Assessment must refer to current code and contain evidence/remaining-work lists.')
  if (input.complete) {
    if (!assessment || !assessment.integration.length || !assessment.report.trim()) throw new Error('Completion needs integration/user-flow evidence and a final report, beyond build/unit tests.')
    if (criteria.some((c) => c.status !== 'verified' && c.status !== 'deferred')) throw new Error('Unverified/failing requirements remain. Continue work or explicitly defer with impact.')
    if (criteria.some((c) => c.status === 'deferred') && !assessment.remaining.length) throw new Error('Final report must disclose deferred/missing work.')
    if (tasks.some((t) => !['done', 'cancelled'].includes(t.status))) throw new Error('Resolve outstanding task decisions before declaring completion.')
    if (tasks.some((t) => t.status === 'done' && !t.accepted)) throw new Error('Task execution is not Lead acceptance.')
  }
  const { history: _history, ...previous } = swarm.quality ?? {} as SwarmQuality
  return { version: (swarm.quality?.version ?? 0) + 1, criteria, reason: input.reason.trim(), by, at: now,
    maxParallel: input.max_parallel === null ? undefined : input.max_parallel ?? swarm.quality?.maxParallel,
    history: [...(swarm.quality?.history ?? []), ...(swarm.quality ? [structuredClone(previous) as Omit<SwarmQuality, 'history'>] : [])],
    status: input.complete ? 'complete' : 'in_progress', ...(assessment ? { assessment } : {}) }
}
