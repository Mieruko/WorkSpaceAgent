import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reconcileSwarmModel, type SwarmDraftMember } from '@shared/features/swarm'
import type { AgentModelCatalog } from '@shared/types'
import { readDraft, writeDraft } from './drafts'

test('drafts are kept per key for the session even without localStorage; empty text removes one', () => {
  writeDraft('mission:w1', 'Dịch phim sang tiếng Việt')
  writeDraft('chat:s1:user', 'xong chưa')
  assert.equal(readDraft('mission:w1'), 'Dịch phim sang tiếng Việt')
  assert.equal(readDraft('chat:s1:user'), 'xong chưa')
  assert.equal(readDraft('mission:w2'), '')
  writeDraft('mission:w1', '')
  assert.equal(readDraft('mission:w1'), '')
})

test('saved effort and speed follow model capabilities, including the default model', () => {
  const catalog: AgentModelCatalog = { models: [
    { id: 'primary', label: 'Primary', isDefault: true, reasoningEfforts: ['low', 'high'], supportsFastMode: true },
    { id: 'basic', label: 'Basic', reasoningEfforts: ['low'] }
  ] }
  const lead: SwarmDraftMember = { name: 'Lead', role: 'coordinator', agent: 'codex', model: '', reasoningEffort: 'high', speed: 'fast' }
  assert.equal(reconcileSwarmModel(lead, catalog), lead)
  assert.equal(reconcileSwarmModel(lead, { models: [], error: 'offline' }), lead)
  const basic = reconcileSwarmModel({ ...lead, model: 'basic' }, catalog)
  assert.deepEqual([basic.model, basic.reasoningEffort, basic.speed], ['basic', undefined, undefined])
  assert.equal(reconcileSwarmModel({ ...basic, reasoningEffort: 'low' }, catalog).reasoningEffort, 'low')
  assert.deepEqual([lead.reasoningEffort, lead.speed], ['high', 'fast'])
})

test('older Antigravity drafts keep their effort when catalog variants are grouped', () => {
  const catalog: AgentModelCatalog = { models: [{ id: 'neon', label: 'Neon', reasoningEfforts: ['low', 'high'] }] }
  const legacy: SwarmDraftMember = { name: 'Atlas', role: 'builder', agent: 'antigravity', model: 'neon-high' }
  const migrated = reconcileSwarmModel(legacy, catalog)
  assert.deepEqual([migrated.model, migrated.reasoningEffort, migrated.speed], ['neon', 'high', undefined])
  assert.equal(reconcileSwarmModel(migrated, catalog), migrated)
  const current: SwarmDraftMember = { ...legacy, model: 'neon' }
  assert.equal(reconcileSwarmModel(current, catalog), current)
})
