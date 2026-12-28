import type { SwarmBudget, SwarmMemberUsage, SwarmSpend } from '@shared/features/swarm'

/** 950 → "950", 1500 → "1.5k", 138_400 → "138k", 41_230_000 → "41.2M". */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1e4) return `${(n / 1000).toFixed(1)}k`
  if (n < 1e6) return `${Math.round(n / 1000)}k`
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`
}

export const fmtUsd = (n: number): string => `$${n < 10 ? n.toFixed(2) : n.toFixed(1)}`

/** The Codex plan window that is closest to running out. */
export function worstQuota(u: SwarmMemberUsage): { label: string; percent: number } | undefined {
  if (u.quota5h === undefined && u.quotaWeek === undefined) return undefined
  const five = u.quota5h ?? 0
  const week = u.quotaWeek ?? 0
  return five >= week ? { label: '5h', percent: five } : { label: 'week', percent: week }
}

/** Every detail, for a hover title. */
export function usageTitle(u: SwarmMemberUsage): string {
  const lines = [
    `${u.model ?? 'Model unknown'}: ${u.requests} model calls`,
    `Conversation now: ${fmtTokens(u.context)} tokens${u.contextWindow ? ` of ${fmtTokens(u.contextWindow)}` : ''}`,
    `Read ${fmtTokens(u.input)} tokens, wrote ${fmtTokens(u.output)}`,
    u.usd !== undefined ? `About ${fmtUsd(u.usd)} at API prices (not what a subscription bills)` : 'No price known for this model'
  ]
  if (u.quota5h !== undefined) lines.push(`Codex plan: 5-hour ${Math.round(u.quota5h)}%, weekly ${Math.round(u.quotaWeek ?? 0)}%`)
  return lines.join('\n')
}

/** "$12.40 · 41.2M tokens", with " of $30" / " of 50M" for the parts a budget limits. */
export function spendText(spend: SwarmSpend, budget?: SwarmBudget): string {
  const usd = `${spend.unpriced ? '≥ ' : ''}${fmtUsd(spend.usd)}${budget?.usd ? ` of ${fmtUsd(budget.usd)}` : ''}`
  const tokens = `${fmtTokens(spend.tokens)}${budget?.tokens ? ` of ${fmtTokens(budget.tokens)}` : ''} tokens`
  return `${usd} · ${tokens}`
}
