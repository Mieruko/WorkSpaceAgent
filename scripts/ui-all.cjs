// Run "node scripts/ui-all.cjs [out]" after a build: every UI script, a few at a time.
// Each script has its own temporary profile. Output is printed when a script ends, so logs never mix.
const { spawn } = require('node:child_process')
const path = require('node:path')

const out = process.argv[2] || 'out'
const jobs = [
  ['ui-features.cjs', out], ['ui-account-cycle.cjs', out], ['ui-armed-resume.cjs', out], ['ui-features.cjs', out, 'delivery'],
  ['ui-swarm-mission.cjs', out], ['ui-swarm-delivery.cjs', out], ['ui-swarm-load.cjs', out],
  ['ui-features.cjs', out, 'recovery'], ['ui-features.cjs', out, 'restart-swarm'], ['ui-features.cjs', out, 'edges'], ['ui-features.cjs', out, 'review'],
  ['ui-features.cjs', out, 'overview'], ['ui-features.cjs', out, 'acceptance'], ['code-ui.cjs', out]
]
const queue = [...jobs]
let failed = 0

function run(job) {
  return new Promise(resolve => {
    const started = Date.now()
    const child = spawn(process.execPath, [path.join(__dirname, job[0]), ...job.slice(1)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const output = []
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output.push(data))
    child.on('error', error => output.push(Buffer.from(String(error))))
    child.on('close', code => {
      if (code !== 0) failed++
      console.log(`\n${code === 0 ? 'PASS' : 'FAIL'} ${job.join(' ')} (${((Date.now() - started) / 1000).toFixed(1)}s)\n${Buffer.concat(output).toString('utf8').trimEnd()}`)
      resolve()
    })
  })
}

async function worker() { while (queue.length) await run(queue.shift()) }
// Terminals and timing checks need free CPU, so do not start everything at once.
Promise.all([worker(), worker(), worker()]).then(() => {
  console.log(`\n${jobs.length - failed}/${jobs.length} UI scripts passed`)
  process.exit(failed ? 1 : 0)
})
