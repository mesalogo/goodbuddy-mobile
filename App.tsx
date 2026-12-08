import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions
} from 'react-native'
import * as Crypto from 'expo-crypto'
import * as DocumentPicker from 'expo-document-picker'
import * as Sharing from 'expo-sharing'
import { StatusBar } from 'expo-status-bar'
import type { SQLiteDatabase } from 'expo-sqlite'
import {
  mobileAgentRequestSchema,
  toRemoteStartRequest,
  type MobileAgentEvent
} from './src/probe/contracts'
import {
  createSqliteTranscriptStore,
  getLatestOperation,
  listAgentEvents,
  openMobileDatabase,
  saveOperation,
  updateOperationState,
  type StoredAgentEvent,
  type StoredOperation
} from './src/probe/local-store'
import { assertStartIdentity, needsRemoteSync, syncRemotePrompt } from './src/probe/remote-prompt'
import { createHttpRemotePromptTransport } from './src/probe/transport'
import { DirectChatPanel } from './src/probe/DirectChatPanel'

type PickedAsset = { uri: string; name: string; mimeType?: string | null; size?: number | null }
const remoteBaseUrl = process.env.EXPO_PUBLIC_AGENT_BASE_URL

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function eventLabel(event: MobileAgentEvent): string {
  switch (event.type) {
    case 'text': return `Agent: ${event.delta}`
    case 'reasoning': return `Reasoning: ${event.delta}`
    case 'status': return `Status: ${event.message}`
    case 'tool': return `Tool ${event.name}: ${event.state}`
    case 'done': return 'Agent completed the prompt'
    case 'error': return `Agent ${event.status}: ${event.message}`
  }
}

function formatBytes(value?: number | null): string {
  if (value === undefined || value === null) return 'size unknown'
  if (value < 1024) return `${value} B`
  return `${(value / 1024).toFixed(1)} KB`
}

function ActionButton({ label, onPress, disabled = false, secondary = false }: {
  label: string; onPress: () => void; disabled?: boolean; secondary?: boolean
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && styles.secondaryButton,
        disabled && styles.disabledButton,
        pressed && !disabled && styles.pressedButton
      ]}
    >
      <Text style={[styles.buttonText, secondary && styles.secondaryButtonText]}>{label}</Text>
    </Pressable>
  )
}

export default function App() {
  const { width } = useWindowDimensions()
  const wide = width >= 760
  const databaseRef = useRef<SQLiteDatabase | null>(null)
  const syncLock = useRef(false)
  const [database, setDatabase] = useState<SQLiteDatabase | null>(null)
  const [operation, setOperation] = useState<StoredOperation | null>(null)
  const [events, setEvents] = useState<StoredAgentEvent[]>([])
  const [prompt, setPrompt] = useState('Continue this probe after the mobile app backgrounds.')
  const [attachment, setAttachment] = useState<PickedAsset | null>(null)
  const [status, setStatus] = useState('Opening local SQLite…')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const refreshLocalView = useCallback(async (db: SQLiteDatabase, current: StoredOperation | null) => {
    setOperation(current)
    if (current) setEvents(await listAgentEvents(db, current.bindingId, current.operationId))
    else setEvents([])
  }, [])

  const runSync = useCallback(async (db: SQLiteDatabase, current: StoredOperation) => {
    if (syncLock.current) return
    syncLock.current = true
    setBusy(true)
    try {
      if (!remoteBaseUrl) throw new Error('Set EXPO_PUBLIC_AGENT_BASE_URL to the local mock Remote Agent endpoint.')
      const transport = createHttpRemotePromptTransport(remoteBaseUrl)
      if (current.state === 'starting') {
        const request = mobileAgentRequestSchema.parse({
          requestId: current.requestId,
          conversationId: current.conversationId,
          prompt: current.prompt
        })
        const started = await transport.start(toRemoteStartRequest(request, current.bindingId))
        assertStartIdentity(started, current)
        // The remote start reply is not durable terminal evidence.
        await updateOperationState(db, current.bindingId, current.operationId, 'running')
      }
      const cursor = await syncRemotePrompt(transport, createSqliteTranscriptStore(db), {
        bindingId: current.bindingId,
        operationId: current.operationId,
        requestId: current.requestId
      })
      const latest = await getLatestOperation(db)
      await refreshLocalView(db, latest)
      setStatus(`Remote ${cursor.state} · applied ${cursor.lastAppliedSequence} · ACK ${cursor.lastAcknowledgedSequence}`)
      setError('')
    } catch (caught) {
      setError(messageFor(caught))
      setStatus('Remote sync paused; the local SQLite cursor and transcript remain available.')
      const latest = await getLatestOperation(db).catch(() => current)
      await refreshLocalView(db, latest)
    } finally {
      syncLock.current = false
      setBusy(false)
    }
  }, [refreshLocalView])

  useEffect(() => {
    let disposed = false
    const initialize = async () => {
      const db = await openMobileDatabase()
      databaseRef.current = db
      if (disposed) {
        await db.closeAsync()
        return
      }
      setDatabase(db)
      const existing = await getLatestOperation(db)
      if (disposed) return
      await refreshLocalView(db, existing)
      setStatus('Local SQLite opened. Remote execution is owned by the Agent, not this database.')
      if (existing && needsRemoteSync(existing) && remoteBaseUrl) void runSync(db, existing)
    }
    void initialize().catch(caught => {
      setError(messageFor(caught))
      setStatus('Local SQLite initialization failed.')
    })
    return () => {
      disposed = true
      const db = databaseRef.current
      databaseRef.current = null
      if (db) void db.closeAsync().catch(() => undefined)
    }
  }, [refreshLocalView, runSync])

  useEffect(() => {
    if (!database || !operation || !needsRemoteSync(operation) || !remoteBaseUrl) return
    const interval = setInterval(() => void runSync(database, operation), 1_500)
    return () => clearInterval(interval)
  }, [database, operation, runSync])

  useEffect(() => {
    if (!database || !operation || !needsRemoteSync(operation) || !remoteBaseUrl) return
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState === 'active') void runSync(database, operation)
    })
    return () => subscription.remove()
  }, [database, operation, runSync])

  const startPrompt = async () => {
    if (!database || !prompt.trim() || syncLock.current || (operation && needsRemoteSync(operation))) return
    try {
      const request = mobileAgentRequestSchema.parse({
        requestId: Crypto.randomUUID(),
        conversationId: Crypto.randomUUID(),
        prompt
      })
      const next: StoredOperation = {
        bindingId: Crypto.randomUUID(),
        operationId: request.requestId,
        requestId: request.requestId,
        conversationId: request.conversationId,
        prompt: request.prompt,
        state: 'starting',
        lastAppliedSequence: '0',
        lastAcknowledgedSequence: '0'
      }
      await saveOperation(database, next)
      await refreshLocalView(database, next)
      setPrompt('')
      setStatus('Saved request identity locally; starting the same remote operation ID.')
      setError('')
      void runSync(database, next)
    } catch (caught) {
      setError(messageFor(caught))
    }
  }

  const reopenDatabase = async () => {
    if (!database || busy) return
    try {
      await database.closeAsync()
      const reopened = await openMobileDatabase()
      databaseRef.current = reopened
      setDatabase(reopened)
      const latest = await getLatestOperation(reopened)
      await refreshLocalView(reopened, latest)
      setStatus('SQLite connection closed and reopened; persisted operation and events were read back.')
      setError('')
      if (latest && needsRemoteSync(latest) && remoteBaseUrl) void runSync(reopened, latest)
    } catch (caught) {
      setError(messageFor(caught))
    }
  }

  const pickAttachment = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false })
      if (!result.canceled && result.assets[0]) {
        const asset = result.assets[0]
        setAttachment({ uri: asset.uri, name: asset.name, mimeType: asset.mimeType, size: asset.size })
      }
    } catch (caught) { setError(messageFor(caught)) }
  }

  const shareAttachment = async () => {
    if (!attachment) return
    try {
      if (!(await Sharing.isAvailableAsync())) throw new Error('Native sharing is unavailable on this device.')
      await Sharing.shareAsync(attachment.uri, {
        mimeType: attachment.mimeType ?? 'application/octet-stream',
        dialogTitle: 'Share probe attachment'
      })
    } catch (caught) { setError(messageFor(caught)) }
  }

  return (
    <View style={styles.root}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        <View style={styles.container}>
          <Text style={styles.eyebrow}>GOODBUDDY MOBILE · ENGINEERING PROBE</Text>
          <Text style={styles.title}>Native baseline</Text>
          <Text style={styles.description}>
            Expo SDK 57 · React Native 0.86 · TypeScript · Zod · Expo SQLite
          </Text>
          <Text style={styles.note}>
            The Mock Remote Agent owns probe prompt execution and its semantic transcript. This device stores only the local conversation projection and the durable replay/ACK cursor.
          </Text>

          <DirectChatPanel />

          <View style={[styles.columns, wide && styles.columnsWide]}>
            <View style={styles.panel}>
              <Text style={styles.sectionTitle}>Native input</Text>
              <TextInput
                accessibilityLabel="Agent prompt"
                multiline
                value={prompt}
                onChangeText={setPrompt}
                placeholder="Write a prompt for the remote Agent"
                placeholderTextColor="#7b8794"
                style={styles.input}
                textAlignVertical="top"
              />
              <ActionButton label="Start remote-owned prompt" onPress={() => void startPrompt()} disabled={!database || !prompt.trim() || busy || !!(operation && needsRemoteSync(operation))} />
              <ActionButton label="Attach and sync transcript" onPress={() => operation && database && void runSync(database, operation)} disabled={!database || !operation || busy} secondary />
              <ActionButton label="Close + reopen SQLite" onPress={() => void reopenDatabase()} disabled={!database || busy} secondary />
            </View>

            <View style={styles.panel}>
              <Text style={styles.sectionTitle}>Native attachment + share sheet</Text>
              <Text style={styles.note}>Pick a local file, then hand its cached URI to Android's native Sharesheet.</Text>
              <ActionButton label="Pick attachment" onPress={() => void pickAttachment()} />
              {attachment ? (
                <View style={styles.attachment}>
                  <Text style={styles.attachmentName}>{attachment.name}</Text>
                  <Text style={styles.muted}>{formatBytes(attachment.size)} · {attachment.mimeType ?? 'unknown MIME'}</Text>
                  <ActionButton label="Share selected file" onPress={() => void shareAttachment()} secondary />
                </View>
              ) : <Text style={styles.muted}>No attachment selected.</Text>}
            </View>
          </View>

          <View style={styles.panel}>
            <View style={styles.row}>
              <Text style={styles.sectionTitle}>Remote transcript</Text>
              {busy ? <ActivityIndicator /> : null}
            </View>
            <Text style={styles.status}>{status}</Text>
            {operation ? (
              <Text style={styles.muted}>operation {operation.operationId} · state {operation.state} · local {operation.lastAppliedSequence} / ACK {operation.lastAcknowledgedSequence}</Text>
            ) : <Text style={styles.muted}>No remote operation has been started on this installation.</Text>}
            {error ? <Text style={styles.error}>{error}</Text> : null}
            {!remoteBaseUrl ? <Text style={styles.warning}>EXPO_PUBLIC_AGENT_BASE_URL is unset. Local SQLite, text input and attachment/share probes still work.</Text> : null}
            <View style={styles.eventList}>
              {events.length === 0 ? <Text style={styles.muted}>No persisted AgentEvents yet.</Text> : events.slice(-40).map((entry, index) => (
                <View key={`${entry.sequence}-${index}`} style={styles.eventRow}>
                  <Text style={styles.sequence}>{entry.sequence}</Text>
                  <Text style={styles.eventText}>{eventLabel(entry.event)}</Text>
                </View>
              ))}
            </View>
          </View>

          <Text style={styles.footer}>Tablet layout switches to two columns at 760 dp. No production bundle identifier or signing identity is configured in this probe.</Text>
        </View>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f4f6f8' },
  scrollContent: { padding: 20, paddingBottom: 48 },
  container: { width: '100%', maxWidth: 1_000, alignSelf: 'center', gap: 16 },
  eyebrow: { color: '#52616f', fontSize: 11, fontWeight: '700', letterSpacing: 1.2 },
  title: { color: '#15212b', fontSize: 30, fontWeight: '700' },
  description: { color: '#344454', fontSize: 15, fontWeight: '600' },
  note: { color: '#536273', fontSize: 13, lineHeight: 19 },
  columns: { flexDirection: 'column', gap: 16 },
  columnsWide: { flexDirection: 'row', alignItems: 'stretch' },
  panel: { flex: 1, minWidth: 0, backgroundColor: '#ffffff', borderRadius: 14, padding: 16, gap: 12, borderWidth: 1, borderColor: '#dce2e8' },
  sectionTitle: { color: '#1e2b36', fontSize: 16, fontWeight: '700' },
  input: { minHeight: 112, borderWidth: 1, borderColor: '#c8d1da', borderRadius: 10, padding: 12, color: '#1d2933', fontSize: 15, backgroundColor: '#fbfcfd' },
  button: { minHeight: 44, paddingHorizontal: 14, paddingVertical: 11, borderRadius: 9, backgroundColor: '#1f5f8b', alignItems: 'center', justifyContent: 'center' },
  secondaryButton: { backgroundColor: '#edf2f6', borderWidth: 1, borderColor: '#cbd5df' },
  disabledButton: { opacity: 0.45 },
  pressedButton: { opacity: 0.78 },
  buttonText: { color: '#ffffff', fontSize: 14, fontWeight: '700' },
  secondaryButtonText: { color: '#233442' },
  attachment: { padding: 12, backgroundColor: '#f6f8fa', borderRadius: 9, gap: 6 },
  attachmentName: { color: '#1f2d39', fontSize: 14, fontWeight: '600' },
  muted: { color: '#687786', fontSize: 12, lineHeight: 18 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  status: { color: '#344454', fontSize: 13 },
  error: { color: '#a52d2d', fontSize: 13 },
  warning: { color: '#805b18', fontSize: 12, lineHeight: 18 },
  eventList: { gap: 8, paddingTop: 4 },
  eventRow: { flexDirection: 'row', gap: 10, borderTopWidth: 1, borderTopColor: '#edf0f3', paddingTop: 8 },
  sequence: { color: '#657584', fontSize: 11, width: 28, fontVariant: ['tabular-nums'] },
  eventText: { color: '#263744', fontSize: 13, flex: 1, lineHeight: 18 },
  footer: { color: '#758391', fontSize: 11, lineHeight: 16, paddingHorizontal: 2 }
})
