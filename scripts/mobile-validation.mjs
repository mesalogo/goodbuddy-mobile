#!/usr/bin/env node
/**
 * Mobile verification gates.
 *
 * The gate has two layers: a full V1 machine gate for the release candidate and
 * the narrower external/device stories that remain separately owned.
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const ledgerPath = join(root, 'verification/mobile-ledger.json')
const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
const [command, ...args] = process.argv.slice(2)

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function fileHash(path) {
  return existsSync(path) ? sha256(readFileSync(path)) : null
}

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function allFiles(directory) {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? allFiles(path) : [path]
  })
}

function matches(pattern, path) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '.*').replaceAll('*', '[^/]*')
  return new RegExp(`^${escaped}$`).test(path)
}

function stateMachineResult(state, passed) {
  if (!passed) return 'machine-fail'
  if (state.id === 'V1-01.PAIRING_CONTRACT' || state.id === 'V1-01.ENROLLMENT_RECOVERY') return 'machine-pass'
  if (state.id === 'V1-01.UI_SCAN_FLOW') return 'machine-partial'
  if (state.id === 'V1-01.DEVICE_LIFECYCLE') return 'machine-partial'
  return 'machine-candidate'
}

function statesFor(files) {
  const states = ledger.features.flatMap(feature => feature.states)
  const selected = states.filter(state => state.sourcePatterns.some(pattern => files.some(file => matches(pattern, file))))
  return selected.length ? selected : states
}

function sourceInputs() {
  return [
    'package.json',
    'package-lock.json',
    'app.json',
    'src/server/connection.ts',
    'src/server/ConnectionPanel.tsx',
    'src/server/native-connection.ts',
    'tests/server-connection.test.ts',
    'verification/mobile-ledger.json',
    'scripts/mobile-validation.mjs'
  ]
}

function proofKey(extra = {}) {
  const input = {
    source: Object.fromEntries(sourceInputs().map(path => [path, fileHash(join(root, path))])),
    git: { head: git(['rev-parse', 'HEAD']), branch: git(['branch', '--show-current']) },
    environment: { node: process.version, platform: process.platform, arch: process.arch },
    ...extra
  }
  return { input, key: sha256(JSON.stringify(input)) }
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

if (command === 'impact') {
  const files = args.length ? args.map(path => relative(root, resolve(root, path))) : []
  const states = statesFor(files)
  print({
    kind: 'mobile-impact-plan',
    featureScope: ledger.scope,
    changedFiles: files,
    fallbackToAllStates: files.length > 0 && states.length === ledger.features.flatMap(feature => feature.states).length,
    states: states.map(state => ({
      id: state.id,
      title: state.title,
      testFiles: state.testFiles,
      layers: state.layers,
      humanRequired: Object.values(state.layers).some(value => value.startsWith('required'))
    })),
    proof: proofKey({ changedFiles: files }).key,
    limitations: ['This first pilot uses explicit source patterns; native dependency and design-frame graphs are not yet inferred.']
  })
  process.exit(0)
}

if (command === 'external') {
  const apkIndex = args.indexOf('--apk')
  const serverIndex = args.indexOf('--server')
  const adbIndex = args.indexOf('--adb')
  const apk = apkIndex >= 0 ? args[apkIndex + 1] : ''
  const server = serverIndex >= 0 ? args[serverIndex + 1] : ''
  const adb = adbIndex >= 0 ? args[adbIndex + 1] : 'adb'
  if (!apk || !server) {
    console.error('Usage: node scripts/mobile-validation.mjs external --apk PATH --server URL [--adb PATH] [--output DIR]')
    process.exit(2)
  }
  const androidHome = process.env.ANDROID_HOME ?? '/opt/homebrew/share/android-commandlinetools'
  const outputIndex = args.indexOf('--output')
  const output = resolve(outputIndex >= 0 ? args[outputIndex + 1] : join(root, 'verification/runs', `v1-01-external-${new Date().toISOString().replaceAll(':', '-')}`))
  mkdirSync(output, { recursive: true })
  const commandArgs = ['scripts/verify-v1-pilot.sh', '--apk', resolve(root, apk), '--server', server, '--adb', adb]
  const started = Date.now()
  const result = spawnSync('bash', commandArgs, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ANDROID_HOME: androidHome } })
  writeFileSync(join(output, 'external-verification.log'), `${result.stdout ?? ''}${result.stderr ?? ''}`)
  const proof = proofKey({ feature: 'V1-01', external: { apk: fileHash(resolve(root, apk)), server, adb } })
  const receipt = {
    kind: 'mobile-external-readback-receipt',
    version: 1,
    feature: 'V1-01',
    proofKey: proof.key,
    proofInputs: proof.input,
    command: commandArgs,
    exit: result.status ?? 1,
    seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
    log: 'external-verification.log',
    layers: { environment: result.status === 0 ? 'pass' : 'fail', operation: result.status === 0 ? 'pass' : 'fail', business: result.status === 0 ? 'partial' : 'pending', experience: 'pending', human: 'required' },
    result: result.status === 0 ? 'external-readback-pass' : 'external-readback-fail',
    limitations: ['This verifies the signed APK, pilot Server health/readiness and installed package. It does not prove optical QR scanning or first-use usability.']
  }
  writeFileSync(join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
  print(receipt)
  process.exit(result.status ?? 1)
}

if (command === 'android-story') {
  const outputIndex = args.indexOf('--output')
  const output = outputIndex >= 0 ? args[outputIndex + 1] : join(root, 'verification/runs', `v1-01-android-${new Date().toISOString().replaceAll(':', '-')}`)
  const forwarded = args.filter((value, index) => value !== '--output' && index !== outputIndex + 1)
  const commandArgs = ['scripts/android-v1-01-story.py', ...forwarded, '--output', resolve(root, output)]
  const result = spawnSync('python3', commandArgs, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  process.stdout.write(result.stdout ?? '')
  process.stderr.write(result.stderr ?? '')
  process.exit(result.status ?? 1)
}

if (command !== 'gate') {
  console.error('Usage: node scripts/mobile-validation.mjs impact [files...] | gate [--output DIR] | external --apk PATH --server URL [--adb PATH] | android-story [--adb PATH] [--serial ID] [--output DIR]')
  process.exit(2)
}

const outputFlag = args.indexOf('--output')
const output = resolve(outputFlag >= 0 ? args[outputFlag + 1] : join(root, 'verification/runs', `v1-${new Date().toISOString().replaceAll(':', '-')}`))
mkdirSync(output, { recursive: true })
const states = ledger.features.flatMap(feature => feature.states)
const run = (name, commandArgs) => {
  const started = Date.now()
  const result = spawnSync(commandArgs[0], commandArgs.slice(1), { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 })
  writeFileSync(join(output, `${name}.log`), `${result.stdout ?? ''}${result.stderr ?? ''}`)
  return { name, command: commandArgs, exit: result.status ?? 1, seconds: Number(((Date.now() - started) / 1000).toFixed(2)), log: `${name}.log` }
}

const steps = [
  run('git-diff-check', ['git', 'diff', '--check']),
  run('typecheck', ['npm', 'run', 'typecheck']),
  run('full-host-tests', ['npm', 'test']),
  run('expo-install-check', ['npx', 'expo', 'install', '--check']),
  run('android-js-export', ['npx', 'expo', 'export', '--platform', 'android'])
]
const appConfig = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'))
const appIdentity = {
  version: appConfig.expo.version,
  versionCode: appConfig.expo.android.versionCode,
  package: appConfig.expo.android.package
}
const proof = proofKey({
  feature: 'V1',
  gate: 'full-machine',
  states: states.map(state => state.id),
  appIdentity,
  workingTree: git(['status', '--porcelain'])
})
const passed = steps.every(step => step.exit === 0)
const receipt = {
  kind: 'mobile-validation-receipt',
  version: 1,
  feature: 'V1',
  gate: 'full-machine',
  appIdentity,
  states: states.map(state => ({ id: state.id, result: stateMachineResult(state, passed), layers: state.layers })),
  proofKey: proof.key,
  proofInputs: proof.input,
  steps,
  workflowCoverage: [
    { id: 'local-contracts-and-persistence', result: passed ? 'machine-pass' : 'machine-fail', evidence: ['full-host-tests', 'typecheck'] },
    { id: 'android-javascript-bundle', result: steps.find(step => step.name === 'android-js-export')?.exit === 0 ? 'machine-pass' : 'machine-fail', evidence: ['android-js-export'] },
    { id: 'v1-01-connection-contract', result: passed ? 'machine-pass' : 'machine-fail', evidence: ['full-host-tests'] },
    { id: 'server-chat-materials-notes-tasks', result: passed ? 'machine-pass' : 'machine-fail', evidence: ['full-host-tests'] }
  ],
  classification: { machine: passed, ai: 'pending', external: 'pending-apk-and-device', human: 'required-for-first-use' },
  result: passed ? 'machine-pass-full-v1' : 'machine-fail-full-v1',
  limitations: [
    'This gate proves the complete host test suite, type check, dependency alignment and Android JavaScript export for the current release candidate.',
    'It does not claim a signed APK, native module behavior, camera, emulator, physical device, Desktop QR display, AI or human acceptance.',
    'External APK/device verification must use the current appIdentity and a fresh receipt; no formal ledger status is modified by this command.'
  ]
}
writeFileSync(join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
print(receipt)
process.exit(passed ? 0 : 1)
