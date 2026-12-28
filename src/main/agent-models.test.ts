import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { antigravityModelOptions, claudeModelOptions, readCodexModels } from './agent-models'

test('Claude names resolve to launchable ids without duplicating the default alias', () => {
  assert.deepEqual(claudeModelOptions([
    { value: 'default', resolvedModel: 'claude-opus-test', displayName: 'Default', description: 'Recommended' },
    { value: 'opus', resolvedModel: 'claude-opus-test', displayName: 'Opus Test', description: 'Complex tasks',
      supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'], supportsFastMode: true },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-test', displayName: 'Sonnet Test', description: 'Everyday tasks',
      supportsEffort: false, supportedEffortLevels: ['low'] },
    { value: 'legacy-model', displayName: 'Legacy', description: '' }
  ]), [
    { id: 'claude-opus-test', label: 'Opus Test', description: 'Complex tasks', isDefault: true, reasoningEfforts: ['low', 'high', 'max'], supportsFastMode: true },
    { id: 'claude-sonnet-test', label: 'Sonnet Test', description: 'Everyday tasks', isDefault: false, reasoningEfforts: [], supportsFastMode: false },
    { id: 'legacy-model', label: 'Legacy', description: '', isDefault: false, reasoningEfforts: undefined, supportsFastMode: false }
  ])
})

test('Antigravity groups advertised efforts by launchable family and keeps fixed models', () => {
  assert.deepEqual(antigravityModelOptions([
    'Fetching available models...',
    '\x1b[32mflash-high\tGemini Flash (High)\x1b[0m',
    'flash-low\tGemini Flash (Low)',
    'flash-high\tDuplicate',
    'orchestrator\tGemini Orchestrator',
    'not a model'
  ].join('\r\n')), [
    { id: 'flash', label: 'Gemini Flash', reasoningEfforts: ['low', 'high'] },
    { id: 'orchestrator', label: 'Gemini Orchestrator' }
  ])
})

test('Codex initializes, pages its visible models and exits without requesting inference', async () => {
  const child = spawn(process.execPath, ['-e', `
    const rl = require('node:readline').createInterface({input:process.stdin});
    rl.on('line', line => {
      const req = JSON.parse(line);
      if (req.method === 'initialized') return;
      if (req.method === 'initialize') {
        process.stdout.write('log line\\nnull\\n');
        console.log(JSON.stringify({id:req.id,result:{}}));
      } else if (req.method === 'model/list' && req.params.includeHidden === false) {
        const model = {model:'test-model',displayName:'Friendly Model',isDefault:true,additionalSpeedTiers:['fast'],supportedReasoningEfforts:[{reasoningEffort:'high'},null,{reasoningEffort:'low'}]};
        const result = req.params.cursor ? {data:[model,{model:'second',displayName:'Second Model',serviceTiers:[{id:'priority'}]},{model:'fixed',displayName:'Fixed'}],nextCursor:null} : {data:[model,{model:'hidden',displayName:'Hidden',hidden:true}],nextCursor:'page-2'};
        const output = JSON.stringify({id:req.id,result})+'\\n';
        process.stdout.write(output.slice(0,10));
        setTimeout(() => process.stdout.write(output.slice(10)), 5);
      } else process.exit(3);
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const exited = once(child, 'exit')
  assert.deepEqual(await readCodexModels(child), [
    { id: 'test-model', label: 'Friendly Model', description: undefined, isDefault: true, reasoningEfforts: ['low', 'high'], supportsFastMode: true },
    { id: 'second', label: 'Second Model', description: undefined, isDefault: false, reasoningEfforts: undefined, supportsFastMode: true },
    { id: 'fixed', label: 'Fixed', description: undefined, isDefault: false, reasoningEfforts: undefined, supportsFastMode: false }
  ])
  assert.equal((await exited)[0], 0)
})

test('Codex errors and timeouts close their discovery process', async () => {
  for (const error of [true, false]) {
    const child = spawn(process.execPath, ['-e', `
      process.stdin.on('data', () => ${error ? "console.log(JSON.stringify({id:1,error:{message:'test'}}))" : '{}'});
      process.stdin.on('end', () => process.exit(0));
    `], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const exited = once(child, 'exit')
    await assert.rejects(readCodexModels(child, error ? 5000 : 150), error ? /could not list models/ : /timed out/)
    await exited
  }
})
