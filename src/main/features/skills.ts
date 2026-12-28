import { promises as fs } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type { SwarmAgent, SwarmSkill, SwarmSkillSource } from '../../shared/features/swarm'

const MAX_SKILLS = 300
const HEAD_BYTES = 4096
const MAX_DESC = 200
const MAX_DEPTH = 4

type Scope = SwarmSkill['scope']

async function head(file: string): Promise<string | undefined> {
  let fh: fs.FileHandle | undefined
  try {
    fh = await fs.open(file, 'r')
    const buf = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return undefined
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

async function dirents(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

const clipDesc = (s: string): string | undefined => {
  const one = s.replace(/\s+/g, ' ').trim()
  if (!one) return undefined
  return one.length > MAX_DESC ? `${one.slice(0, MAX_DESC - 1)}…` : one
}

/** name/description from a leading `---` YAML block (simple `key: value` and `key: >` / `|` forms), plus the body. */
function parseFile(text: string): { name?: string; description?: string; body: string } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { body: text }
  const lines = m[1].split(/\r?\n/)
  const out: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):[ \t]*(.*)$/.exec(lines[i])
    if (!kv) continue
    let v = kv[2].trim()
    if (/^[>|][+-]?$/.test(v)) {
      const parts: string[] = []
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim())
      v = parts.join(' ')
    } else {
      v = v.replace(/^(["'])(.*)\1$/, '$2')
    }
    out[kv[1]] = v
  }
  return { name: out.name, description: out.description, body: text.slice(m[0].length) }
}

const firstLine = (body: string): string | undefined => {
  for (const l of body.split(/\r?\n/)) {
    const t = l.replace(/^#+\s*/, '').trim()
    if (t) return t
  }
  return undefined
}

const AGENTS_OF: Record<SwarmSkillSource, SwarmAgent[]> = {
  'claude-skill': ['claude'],
  'claude-command': ['claude'],
  'codex-skill': ['codex'],
  'codex-prompt': ['codex'],
  'antigravity-workflow': ['antigravity'],
  builtin: ['claude', 'codex']
}

/** `<dir>/<name>/SKILL.md` */
async function skillFolders(dir: string, source: SwarmSkillSource, scope: Scope): Promise<SwarmSkill[]> {
  const out: SwarmSkill[] = []
  for (const e of await dirents(dir)) {
    if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue
    const text = await head(join(dir, e.name, 'SKILL.md'))
    if (text === undefined) continue
    const p = parseFile(text)
    out.push({ name: p.name?.trim() || e.name, description: clipDesc(p.description ?? firstLine(p.body) ?? ''), source, agents: AGENTS_OF[source], scope })
  }
  return out
}

/** Markdown files under `dir`; subfolders join the name with ":" when `nested`. */
async function markdownFiles(dir: string, source: SwarmSkillSource, scope: Scope, nested: boolean, prefix = '', depth = 0): Promise<SwarmSkill[]> {
  const out: SwarmSkill[] = []
  for (const e of await dirents(dir)) {
    if (e.name.startsWith('.')) continue
    if (e.isDirectory()) {
      if (nested && depth < MAX_DEPTH) out.push(...(await markdownFiles(join(dir, e.name), source, scope, nested, `${prefix}${e.name}:`, depth + 1)))
      continue
    }
    if (!e.name.toLowerCase().endsWith('.md')) continue
    const text = await head(join(dir, e.name))
    if (text === undefined) continue
    const p = parseFile(text)
    out.push({ name: `${prefix}${e.name.slice(0, -3)}`, description: clipDesc(p.description ?? firstLine(p.body) ?? ''), source, agents: AGENTS_OF[source], scope })
  }
  return out
}

/**
 * Skills and commands the agent CLIs can run in a workspace: Claude skills/commands, Codex skills/prompts,
 * Antigravity workflows and a safe built-in. Project entries come before user ones; one entry per (name, source).
 * Never throws; missing folders are empty.
 */
export async function listSkills(root: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): Promise<SwarmSkill[]> {
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codexDir = env.CODEX_HOME || join(home, '.codex')
  const jobs: Array<Promise<SwarmSkill[]>> = [
    skillFolders(join(root, '.claude', 'skills'), 'claude-skill', 'project'),
    markdownFiles(join(root, '.claude', 'commands'), 'claude-command', 'project', true),
    skillFolders(join(root, '.agents', 'skills'), 'codex-skill', 'project'),
    skillFolders(join(root, '.codex', 'skills'), 'codex-skill', 'project'),
    markdownFiles(join(root, '.agent', 'workflows'), 'antigravity-workflow', 'project', false),
    markdownFiles(join(root, '.agents', 'workflows'), 'antigravity-workflow', 'project', false),
    skillFolders(join(claudeDir, 'skills'), 'claude-skill', 'user'),
    markdownFiles(join(claudeDir, 'commands'), 'claude-command', 'user', true),
    skillFolders(join(codexDir, 'skills'), 'codex-skill', 'user'),
    markdownFiles(join(codexDir, 'prompts'), 'codex-prompt', 'user', false)
  ]
  const parts = await Promise.all(jobs.map((p) => p.catch(() => [] as SwarmSkill[])))
  const all: SwarmSkill[] = [
    ...parts.flat(),
    { name: 'compact', description: 'Compact the conversation to free context', source: 'builtin', agents: ['claude', 'codex'], scope: 'builtin' }
  ]
  const seen = new Set<string>()
  const out: SwarmSkill[] = []
  for (const s of all) {
    const key = `${s.source}\0${s.name}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!s.description) delete s.description
    out.push(s)
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source))
  return out.slice(0, MAX_SKILLS)
}

/** Where a skill's instructions live, for a CLI that cannot run it natively. Undefined when unknown. */
export function skillPathHint(skill: string, source: SwarmSkillSource, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  if (!/^[\w.-]+$/.test(skill)) return undefined
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codexDir = env.CODEX_HOME || join(home, '.codex')
  switch (source) {
    case 'claude-skill': return join(claudeDir, 'skills', skill, 'SKILL.md')
    case 'claude-command': return join(claudeDir, 'commands', `${skill}.md`)
    case 'codex-skill': return join(codexDir, 'skills', skill, 'SKILL.md')
    case 'codex-prompt': return join(codexDir, 'prompts', `${skill}.md`)
    default: return undefined
  }
}
