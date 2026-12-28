import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listSkills } from './skills'

const put = (file: string, text: string): void => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

test('discovers skills, commands, prompts and workflows, project before user, de-duplicated', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-root-'))
  const home = mkdtempSync(join(tmpdir(), 'skills-home-'))
  put(join(root, '.claude/skills/deploy/SKILL.md'), '---\nname: deploy\ndescription: Ship it\n---\nbody')
  put(join(home, '.claude/skills/deploy/SKILL.md'), '---\ndescription: user copy\n---\n')
  put(join(home, '.claude/skills/plain/SKILL.md'), '# Plain skill\nmore')
  put(join(root, '.claude/commands/git/commit.md'), 'Make a commit\nsecond')
  put(join(root, '.claude/commands/review.md'), '---\ndescription: >\n  Review the\n  code\n---\n')
  put(join(home, '.codex/skills/agent-models/SKILL.md'), '---\nname: agent-models\ndescription: Pick models\n---\n')
  put(join(home, '.codex/skills/.system/SKILL.md'), 'hidden')
  put(join(root, '.agents/skills/local/SKILL.md'), 'x')
  put(join(home, '.codex/prompts/fix.md'), 'Fix things')
  put(join(root, '.agent/workflows/ship.md'), '---\ndescription: Ship workflow\n---\n')
  const list = await listSkills(root, home, {})
  const find = (name: string, source: string) => list.find((s) => s.name === name && s.source === source)
  assert.equal(list.filter((s) => s.name === 'deploy').length, 1)
  assert.deepEqual([find('deploy', 'claude-skill')?.scope, find('deploy', 'claude-skill')?.description], ['project', 'Ship it'])
  assert.equal(find('plain', 'claude-skill')?.description, 'Plain skill')
  assert.equal(find('git:commit', 'claude-command')?.description, 'Make a commit')
  assert.equal(find('review', 'claude-command')?.description, 'Review the code')
  assert.deepEqual(find('agent-models', 'codex-skill')?.agents, ['codex'])
  assert.equal(find('.system', 'codex-skill'), undefined)
  assert.equal(find('local', 'codex-skill')?.scope, 'project')
  assert.equal(find('fix', 'codex-prompt')?.scope, 'user')
  assert.deepEqual(find('ship', 'antigravity-workflow')?.agents, ['antigravity'])
  assert.deepEqual(find('compact', 'builtin')?.agents, ['claude', 'codex'])
  const names = list.map((s) => s.name)
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)))
})

test('honours CLAUDE_CONFIG_DIR and never throws on missing folders', async () => {
  const cfg = mkdtempSync(join(tmpdir(), 'skills-cfg-'))
  put(join(cfg, 'skills/zed/SKILL.md'), 'Zed')
  const list = await listSkills(join(tmpdir(), 'does-not-exist-xyz'), join(tmpdir(), 'nope-home'), { CLAUDE_CONFIG_DIR: cfg })
  assert.ok(list.some((s) => s.name === 'zed' && s.source === 'claude-skill'))
  assert.deepEqual((await listSkills('', join(tmpdir(), 'nope-home'), {})).map((s) => s.name), ['compact'])
})
