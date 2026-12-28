import type { SwarmAgent, SwarmCommandInvocation, SwarmMember, SwarmMessage, SwarmSkill, SwarmSkillSource } from '@shared/features/swarm'
import type { SwarmSavedCommand } from '@shared/types'

/** Pure logic of the swarm composer: @mentions, the "/" menu, skill grouping and who a message goes to. */

export const ALL = 'all'
const NAME = /^[\w-]{1,40}$/
const MENTION = /^@([\w-]+)/

const lower = (s: string): string => s.toLowerCase()

/** Names the user can mention: every member, plus "all". Matching is case-insensitive; the canonical spelling is returned. */
function canonical(token: string, names: string[]): string | undefined {
  if (lower(token) === ALL) return ALL
  return names.find((n) => lower(n) === lower(token))
}

/** The @mentions at the very start of the text (several allowed), and what follows them. */
export function leadingMentions(text: string, names: string[]): { targets: string[]; rest: string } {
  const targets: string[] = []
  let rest = text.replace(/^\s+/, '')
  for (;;) {
    const m = MENTION.exec(rest)
    const name = m && canonical(m[1], names)
    if (!m || !name) break
    if (!targets.includes(name)) targets.push(name)
    rest = rest.slice(m[0].length).replace(/^\s+/, '')
  }
  return { targets, rest }
}

/** Every known @mention anywhere in the text (start, or after whitespace), in order, without repeats. */
export function allMentions(text: string, names: string[]): string[] {
  const found: string[] = []
  for (const m of text.matchAll(/(^|\s)@([\w-]+)/g)) {
    const name = canonical(m[2], names)
    if (name && !found.includes(name)) found.push(name)
  }
  return found
}

export type TriggerKind = 'mention' | 'slash'
export interface Trigger {
  kind: TriggerKind
  query: string
  /** Range of the typed token (including its @ or /) in the text. */
  start: number
  end: number
}

/**
 * What the caret is typing: `@query` at the start or after whitespace, or `/query` at the start of the message
 * (after optional leading @mentions). Undefined when neither.
 */
export function activeTrigger(text: string, caret: number, names: string[]): Trigger | undefined {
  const before = text.slice(0, caret)
  const at = /(^|\s)@([\w-]*)$/.exec(before)
  if (at) return { kind: 'mention', query: at[2], start: caret - at[2].length - 1, end: caret }
  const { rest } = leadingMentions(before, names)
  const slash = /^\/([\w-]*)$/.exec(rest)
  if (slash) return { kind: 'slash', query: slash[1], start: caret - slash[1].length - 1, end: caret }
  return undefined
}

/** Prefix matches first, then substring matches; each keeps its original order. Empty query keeps everything. */
export function rank<T>(items: T[], query: string, name: (item: T) => string): T[] {
  const q = lower(query.trim())
  if (!q) return items
  const prefix: T[] = []
  const inside: T[] = []
  for (const item of items) {
    const n = lower(name(item))
    if (n.startsWith(q)) prefix.push(item)
    else if (n.includes(q)) inside.push(item)
  }
  return [...prefix, ...inside]
}

/** Text with a typed token replaced (`@Na` → `@Name `). */
export function replaceToken(text: string, trigger: Trigger, replacement: string): { text: string; caret: number } {
  const after = text.slice(trigger.end)
  const out = text.slice(0, trigger.start) + replacement + after.replace(/^[ \t]/, '')
  return { text: out, caret: trigger.start + replacement.length }
}

/** Drops the @mentions at the start of the text. */
export function stripLeadingMentions(text: string, names: string[]): string {
  return leadingMentions(text, names).rest
}

/** Text with these members as leading @mentions (replacing any leading ones). */
export function withLeadingMentions(text: string, names: string[], targets: string[]): string {
  const rest = stripLeadingMentions(text, names)
  return targets.length ? `${targets.map((t) => `@${t}`).join(' ')} ${rest}` : rest
}

// ---- skills ----

export interface SkillEntry {
  source: SwarmSkillSource
  agents: SwarmAgent[]
  scope: SwarmSkill['scope']
  description?: string
}

/** Skills with the same name from different sources, as one row. */
export interface SkillGroup {
  name: string
  description?: string
  entries: SkillEntry[]
  agents: SwarmAgent[]
  scopes: SwarmSkill['scope'][]
}

export function groupSkills(skills: SwarmSkill[]): SkillGroup[] {
  const groups = new Map<string, SkillGroup>()
  for (const s of skills) {
    const key = lower(s.name)
    let g = groups.get(key)
    if (!g) {
      g = { name: s.name, entries: [], agents: [], scopes: [] }
      groups.set(key, g)
    }
    g.entries.push({ source: s.source, agents: s.agents, scope: s.scope, description: s.description })
    g.description ??= s.description
    for (const a of s.agents) if (!g.agents.includes(a)) g.agents.push(a)
    if (!g.scopes.includes(s.scope)) g.scopes.push(s.scope)
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** The source to send for this agent: an entry the agent supports natively, else undefined. */
export function sourceFor(group: SkillGroup, agent: SwarmAgent): SwarmSkillSource | undefined {
  const own = group.entries.filter((e) => e.agents.includes(agent))
  // A project skill beats a user one beats a builtin when an agent has several.
  const order = { project: 0, user: 1, builtin: 2 } as const
  return own.sort((a, b) => order[a.scope] - order[b.scope])[0]?.source
}

/** Members who would receive a message to these targets. */
export function recipientsOf(targets: string[], members: SwarmMember[]): SwarmMember[] {
  if (targets.includes(ALL)) return members
  return members.filter((m) => targets.includes(m.name))
}

/** False when none of the recipients' agents has the skill natively (it goes out as an instruction). */
export function supportedBy(group: SkillGroup, recipients: SwarmMember[]): boolean {
  return recipients.length === 0 || recipients.some((m) => sourceFor(group, m.agent))
}

// ---- recent / saved ----

export interface RecentMessage {
  text: string
  to: string
  command?: SwarmCommandInvocation
}

/** The user's last distinct messages in a swarm, newest first. */
export function recentMessages(messages: SwarmMessage[], swarmId: string, limit = 8): RecentMessage[] {
  const out: RecentMessage[] = []
  const seen = new Set<string>()
  const mine = messages.filter((m) => m.swarmId === swarmId && m.from === 'user').sort((a, b) => b.at - a.at)
  for (const m of mine) {
    const key = `${m.to}\u0000${m.text.trim()}`
    if (!m.text.trim() || seen.has(key)) continue
    seen.add(key)
    out.push({ text: m.text, to: m.to, command: m.command })
    if (out.length >= limit) break
  }
  return out
}

/** Why a saved-command name cannot be used, or undefined when it is fine. `ownId` is excluded from the uniqueness check. */
export function commandNameError(name: string, saved: SwarmSavedCommand[], ownId?: string): string | undefined {
  if (!NAME.test(name)) return 'Use 1–40 letters, digits, _ or -.'
  if (saved.some((c) => c.id !== ownId && lower(c.name) === lower(name))) return 'A saved command already has this name.'
  return undefined
}

// ---- sending ----

/** `/name args` after the leading mentions, or undefined for a plain message. */
export function parseSlash(text: string, names: string[]): { name: string; args: string } | undefined {
  const { rest } = leadingMentions(text, names)
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(rest.trim())
  return m ? { name: m[1], args: (m[2] ?? '').trim() } : undefined
}

export interface PlannedSend {
  to: string
  text: string
  command?: SwarmCommandInvocation
}

/**
 * Who gets what. Recipients are the leading and in-text @mentions (every member mentioned → 'all'), else `fallback`.
 * Leading mentions are removed from the text. A `/skill` goes with its invocation, using the source each recipient's
 * agent supports; recipients with different sources are sent one by one. `carried` is the invocation of a saved
 * command or recent message, used while the text still starts with its `/skill`.
 */
export function planSend(input: {
  text: string
  fallback: string
  members: SwarmMember[]
  skills: SkillGroup[]
  carried?: SwarmCommandInvocation
}): PlannedSend[] {
  const names = input.members.map((m) => m.name)
  const mentioned = allMentions(input.text, names)
  let targets = mentioned.length ? mentioned : [input.fallback]
  if (targets.includes(ALL) || (names.length > 0 && names.every((n) => targets.includes(n)))) targets = [ALL]

  const body = stripLeadingMentions(input.text, names).trim()
  const slash = parseSlash(body, names)
  if (!slash) return targets.map((to) => ({ to, text: body }))

  const group = input.skills.find((g) => lower(g.name) === lower(slash.name))
  const carried = input.carried && lower(input.carried.skill) === lower(slash.name) ? input.carried : undefined
  const text = slash.args ? `/${slash.name} ${slash.args}` : `/${slash.name}`
  const invoke = (source: SwarmSkillSource): SwarmCommandInvocation => ({ skill: group?.name ?? slash.name, source, ...(slash.args ? { args: slash.args } : {}) })

  if (!group) {
    if (!carried) return targets.map((to) => ({ to, text }))
    const command: SwarmCommandInvocation = { skill: carried.skill, source: carried.source, ...(slash.args ? { args: slash.args } : {}) }
    return targets.map((to) => ({ to, text, command }))
  }

  const fallbackSource = group.entries[0].source
  const sourceOf = (m: SwarmMember): SwarmSkillSource => sourceFor(group, m.agent) ?? fallbackSource
  const plans: PlannedSend[] = []
  for (const to of targets) {
    const members = recipientsOf([to], input.members)
    const sources = new Set(members.map(sourceOf))
    if (to === ALL && sources.size > 1) {
      for (const m of members) plans.push({ to: m.name, text, command: invoke(sourceOf(m)) })
    } else {
      plans.push({ to, text, command: invoke(members.length ? sourceOf(members[0]) : fallbackSource) })
    }
  }
  return plans
}
