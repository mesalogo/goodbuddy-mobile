#!/usr/bin/env node
/**
 * Build an independent M/A/E/H review queue for Mobile V1-01.
 *
 * This runner only reads the Mobile ledger and existing receipts. It never
 * changes product code or ledger status. Its purpose is to make evidence
 * ownership explicit and to prevent host-test receipts from closing UX gates.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const ledgerPath = join(root, 'verification/mobile-ledger.json')
const runsPath = join(root, 'verification/runs')
const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
const states = ledger.features.flatMap(feature => feature.states)
const stateIds = new Set(states.map(state => state.id))

const args = process.argv.slice(2)
const outputFlag = args.indexOf('--output')
const output = resolve(outputFlag >= 0 ? args[outputFlag + 1] : join(runsPath, `v1-01-review-queue-${new Date().toISOString().replaceAll(':', '-')}`))

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function fileHash(path) {
  return existsSync(path) ? sha256(readFileSync(path)) : null
}

function git(argsToRun) {
  return execFileSync('git', argsToRun, { cwd: root, encoding: 'utf8' }).trim()
}

function readReceipts(kind) {
  if (!existsSync(runsPath)) return []
  return readdirSync(runsPath, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(runsPath, entry.name, 'receipt.json'))
    .filter(path => existsSync(path))
    .map(path => {
      try {
        const receipt = JSON.parse(readFileSync(path, 'utf8'))
        return receipt.kind === kind ? { path, receipt, mtimeMs: statSync(path).mtimeMs } : null
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
}

const hostReceipts = readReceipts('mobile-validation-receipt')
const externalReceipts = readReceipts('mobile-external-readback-receipt')
const storyReceipts = readReceipts('mobile-v1-01-android-story-receipt')
const host = hostReceipts[0] ?? null
const external = externalReceipts[0] ?? null
const story = storyReceipts[0] ?? null

function evidencePath(entry) {
  return entry ? relative(root, entry.path) : null
}

function stateFromHost(stateId) {
  return host?.receipt?.states?.find(state => state.id === stateId) ?? null
}

function storyPassed(name) {
  return story?.receipt?.steps?.some(step => step.name === name && step.passed === true) ?? false
}

function addEvidence(entry, detail) {
  if (!entry) return []
  return [{ receipt: evidencePath(entry), ...detail }]
}

function stateEvidence(stateId) {
  const hostState = stateFromHost(stateId)
  if (stateId === 'V1-01.PAIRING_CONTRACT') {
    return {
      machine: addEvidence(host, { scope: 'typed pairing contract and deterministic host tests', result: hostState?.result ?? 'missing' }),
      ai: [],
      external: [],
      human: []
    }
  }
  if (stateId === 'V1-01.ENROLLMENT_RECOVERY') {
    return {
      machine: addEvidence(host, { scope: 'device identity persistence and host recovery tests', result: hostState?.result ?? 'missing' }),
      ai: [],
      external: [],
      human: []
    }
  }
  if (stateId === 'V1-01.UI_SCAN_FLOW') {
    return {
      machine: addEvidence(host, { scope: 'host implementation tests only; optical scan is outside this evidence', result: hostState?.result ?? 'missing' }),
      ai: addEvidence(story, { scope: 'captured cold-start/recovery screen, not first-use optical QR scan', result: 'scope-mismatch' }),
      external: [
        ...addEvidence(external, { scope: 'signed APK, Server readiness and installed package; no optical QR scan', result: external.receipt.result }),
        ...addEvidence(story, { scope: 'connected-device recovery story; no first-use scan', result: story.receipt.result })
      ],
      human: []
    }
  }
  if (stateId === 'V1-01.DEVICE_LIFECYCLE') {
    return {
      machine: addEvidence(host, { scope: 'host implementation tests; lifecycle ceremony is not host-test evidence', result: hostState?.result ?? 'missing' }),
      ai: addEvidence(story, { scope: 'captured existing-connection readiness and refresh screen', result: 'partial-observation' }),
      external: [
        ...addEvidence(external, { scope: 'pilot Server readiness and installed APK', result: external.receipt.result }),
        ...addEvidence(story, { scope: 'cold start, member-ready and original-device refresh', result: story.receipt.result })
      ],
      human: []
    }
  }
  return { machine: [], ai: [], external: [], human: [] }
}

function laneForLayer(layer, value) {
  if (layer === 'human') return value.startsWith('required') ? 'H' : null
  if (layer === 'experience' || layer === 'design') return 'A'
  if (layer === 'environment' || layer === 'operation' || layer === 'business') {
    return ['simulator-and-device', 'simulator-partial', 'lan-pilot', 'physical-partial', 'server-readback-partial'].includes(value) ? 'E' : 'M'
  }
  return 'M'
}

function queueStatus(state, layer, value, lane, evidence) {
  if (!lane) return { status: 'not-required', closeableByLane: false, reason: 'ledger marks this layer as not required' }
  if (lane === 'H') return { status: 'human-required', closeableByLane: true, reason: 'first-use or product-value judgment requires a real participant' }
  if (lane === 'A') {
    if (value === 'ai-pending' || value === 'pending') {
      return evidence.length ? { status: 'ready-for-ai-review', closeableByLane: true, reason: 'independent AI may inspect the supplied capture, but it cannot close H or missing target-state evidence' } : { status: 'ai-pending', closeableByLane: true, reason: 'no scoped runtime capture is available for independent AI observation' }
    }
    return { status: value, closeableByLane: true, reason: 'AI lane result is separate from machine, external and human lanes' }
  }
  if (lane === 'E') {
    if (evidence.length === 0) return { status: 'external-pending', closeableByLane: true, reason: 'requires real device, pilot Server or another external runtime' }
    return { status: 'external-partial', closeableByLane: true, reason: 'external evidence exists but the target state is not fully covered' }
  }
  const hostResult = stateFromHost(state.id)?.result
  const hostPassed = hostResult === 'machine-pass'
  const machineAllowed = state.id === 'V1-01.PAIRING_CONTRACT' || state.id === 'V1-01.ENROLLMENT_RECOVERY'
  if (hostPassed && machineAllowed) return { status: 'machine-pass', closeableByLane: true, reason: 'deterministic host evidence covers this contract/recovery state' }
  if (hostPassed && !machineAllowed) return { status: 'machine-partial', closeableByLane: false, reason: 'policy downgrade: UI and lifecycle states cannot become machine-pass from host tests' }
  if (hostResult === 'machine-partial' || value === 'candidate' || value === 'machine') return { status: 'machine-partial', closeableByLane: false, reason: 'deterministic evidence exists, but this layer has uncovered device/UI obligations' }
  if (value === 'pass') return { status: 'ledger-pass-unbound', closeableByLane: false, reason: 'ledger status is retained as provenance; this independent queue has no matching receipt for promotion' }
  return { status: 'machine-pending', closeableByLane: true, reason: 'no deterministic receipt covers this layer yet' }
}

const rows = []
for (const state of states) {
  const evidence = stateEvidence(state.id)
  for (const [layer, value] of Object.entries(state.layers)) {
    const lane = laneForLayer(layer, value)
    const laneEvidence = lane ? evidence[lane === 'M' ? 'machine' : lane === 'A' ? 'ai' : lane === 'E' ? 'external' : 'human'] : []
    const decision = queueStatus(state, layer, value, lane, laneEvidence)
    rows.push({
      id: `${state.id}.${layer}`,
      stateId: state.id,
      stateTitle: state.title,
      layer,
      ledgerValue: value,
      lane,
      status: decision.status,
      closeableByLane: decision.closeableByLane,
      reason: decision.reason,
      evidence: laneEvidence
    })
  }
}

const counts = Object.fromEntries(['M', 'A', 'E', 'H'].map(lane => [lane, Object.fromEntries([...new Set(rows.filter(row => row.lane === lane).map(row => row.status))].map(status => [status, rows.filter(row => row.lane === lane && row.status === status).length]))]))
const stateSummaries = states.map(state => {
  const stateRows = rows.filter(row => row.stateId === state.id)
  return {
    id: state.id,
    title: state.title,
    machine: stateRows.find(row => row.layer === 'implementation')?.status ?? 'not-required',
    ai: stateRows.find(row => row.layer === 'experience')?.status ?? 'not-required',
    external: stateRows.find(row => ['environment', 'operation', 'business'].includes(row.layer) && row.lane === 'E')?.status ?? 'not-required',
    human: stateRows.find(row => row.layer === 'human')?.status ?? 'not-required',
    overall: state.id === 'V1-01.PAIRING_CONTRACT' || state.id === 'V1-01.ENROLLMENT_RECOVERY' ? 'machine-eligible; AI optional; no human gate' : 'review-required; host evidence cannot close UX'
  }
})

const proofInputPaths = [
  'package.json',
  'package-lock.json',
  'app.json',
  'src/server/connection.ts',
  'src/server/ConnectionPanel.tsx',
  'src/server/native-connection.ts',
  'tests/server-connection.test.ts',
  'verification/mobile-ledger.json',
  'scripts/mobile-validation.mjs',
  'scripts/mobile-review-queue.mjs'
]
const proofInput = {
  source: Object.fromEntries(proofInputPaths.map(path => [path, fileHash(join(root, path))])),
  git: { head: git(['rev-parse', 'HEAD']), branch: git(['branch', '--show-current']) },
  environment: { node: process.version, platform: process.platform, arch: process.arch },
  evidence: {
    host: evidencePath(host),
    external: evidencePath(external),
    story: evidencePath(story)
  }
}
const proofKey = sha256(JSON.stringify(proofInput))
const receipt = {
  kind: 'mobile-review-queue-receipt',
  version: 1,
  feature: 'V1-01',
  proofKey,
  proofInputs: proofInput,
  policy: {
    machinePassStates: ['V1-01.PAIRING_CONTRACT', 'V1-01.ENROLLMENT_RECOVERY'],
    hostTestsNeverClose: ['experience', 'human', 'UI_SCAN_FLOW', 'DEVICE_LIFECYCLE'],
    aiReviewDoesNotClose: ['human', 'external'],
    externalEvidenceDoesNotClose: ['human', 'first-use experience']
  },
  sources: { host: evidencePath(host), external: evidencePath(external), story: evidencePath(story) },
  counts,
  stateSummaries,
  rows,
  result: 'review-queue-generated',
  limitations: [
    'This is an independent queue and receipt; it does not modify mobile-ledger.json or promote any formal state.',
    'AI rows are work items until an independent observer records a scoped observation; captured recovery screens do not prove optical QR scan or first-use usability.',
    'External rows remain partial when the receipt covers APK/Server/readiness but not the target device ceremony.',
    'Human rows require a real participant and cannot be closed by tests, screenshots, an AI observer or a server readback.'
  ]
}

mkdirSync(output, { recursive: true })
writeFileSync(join(output, 'queue.json'), `${JSON.stringify({ ...receipt, kind: 'mobile-review-queue' }, null, 2)}\n`)
writeFileSync(join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
process.stdout.write(`${JSON.stringify({ output: relative(root, output), proofKey, counts, stateSummaries }, null, 2)}\n`)
