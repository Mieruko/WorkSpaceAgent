const { Arch } = require('electron-builder')
const { listPackage, statFile } = require('@electron/asar')
const { execFile } = require('node:child_process')
const { accessSync, constants, statSync } = require('node:fs')
const { join } = require('node:path')
const { promisify } = require('node:util')

const sdk = '@anthropic-ai/claude-agent-sdk'
const pty = '@lydell/node-pty'

function nativeFile(archive, ownerPackage, dependencyFile) {
  const entries = new Set(listPackage(archive).map((entry) => entry.slice(1)))
  const nested = join('node_modules', ownerPackage, 'node_modules', dependencyFile)
  const entry = entries.has(nested) ? nested : join('node_modules', dependencyFile)
  const header = statFile(archive, entry)
  const unpacked = join(`${archive}.unpacked`, entry)
  if (!header.unpacked || !statSync(unpacked).size) {
    throw new Error(`Missing or incomplete unpacked file ${entry}`)
  }
  if (process.platform !== 'win32' && !entry.endsWith('.node')) accessSync(unpacked, constants.X_OK)
  return unpacked
}

function claudeBinary(archive, platform, arch) {
  const file = platform === 'win32' ? 'claude.exe' : 'claude'
  return nativeFile(archive, sdk, join(`${sdk}-${platform}-${arch}`, file))
}

async function afterPack({ appOutDir, arch, electronPlatformName: platform, packager }) {
  const target = `${platform}-${Arch[arch]}`
  const resources = packager.getResourcesDir(appOutDir)
  const archive = join(resources, 'app.asar')
  const ptyFiles = platform === 'win32' ? ['conpty.node', 'conpty_console_list.node'] : ['pty.node']
  if (platform === 'darwin') ptyFiles.push('spawn-helper')

  try {
    statFile(archive, join('node_modules', sdk, 'sdk.mjs'))
    for (const file of ptyFiles) {
      nativeFile(archive, pty, join(`${pty}-${target}`, file))
    }
    claudeBinary(archive, platform, Arch[arch])
  } catch (error) {
    throw new Error(`Invalid native dependencies for ${target}: ${error.message}. Build on that OS and architecture after npm ci --include=optional.`)
  }

  // Apple Silicon requires valid signatures on native code. Builder can replace
  // this local signature with a configured Developer ID before creating the DMG.
  if (platform === 'darwin' && arch === Arch.arm64) {
    const bundle = join(appOutDir, `${packager.appInfo.productFilename}.app`)
    await promisify(execFile)('codesign', ['--force', '--deep', '--sign', '-', bundle])
  }
  console.log(`Verified packaged PTY and Claude SDK files for ${target}`)
}

module.exports = { afterPack, claudeBinary }
