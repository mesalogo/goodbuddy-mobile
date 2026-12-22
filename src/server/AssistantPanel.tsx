import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { nativeServerConnection } from './native-connection'
import { ServerConnectionError, type ServerAssistantAnswer, type ServerAssistantCatalog } from './connection'

const issueLabels: Record<string, string> = {
  NO_GATEWAY_CONFIG: '管理员尚未分配模型。', NO_AVAILABLE_MODEL: '当前没有可用模型。',
  DEVICE_KEY_NOT_ACTIVE: '设备模型权限已暂停或失效。', DEVICE_KEY_REVOKED: '设备模型权限已撤销。'
}
const toolLabels: Record<string, string> = { list_sources: '查找资料', read_source: '读取资料' }
const activityLabels = { completed: '已完成', denied: '未获授权', failed: '失败' }

export function AssistantPanel({ projectId, scopeName, disabled }: { projectId: string | null; scopeName: string; disabled: boolean }) {
  const [catalog, setCatalog] = useState<ServerAssistantCatalog | null>(null)
  const [model, setModel] = useState<string | undefined>()
  const [prompt, setPrompt] = useState('')
  const [answer, setAnswer] = useState<ServerAssistantAnswer | null>(null)
  const [message, setMessage] = useState('正在读取已授权能力…')
  const [busy, setBusy] = useState(true)
  const [unknown, setUnknown] = useState(false)
  const active = useRef(true)
  const inFlight = useRef(false)
  const describe = (error: unknown) => error instanceof ServerConnectionError ? error.message : error instanceof Error ? error.message : 'Server 助手暂不可用。'

  const refresh = async () => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setCatalog(null); setModel(undefined); setAnswer(null)
    try {
      const next = await nativeServerConnection.assistantCatalog(projectId)
      if (!active.current) return
      setCatalog(next)
      setMessage(next.defaultModel ? '已准备好' : issueLabels[next.modelIssue ?? ''] ?? '当前没有可用模型。')
    } catch (error) { if (active.current) setMessage(describe(error)) }
    finally { inFlight.current = false; if (active.current) setBusy(false) }
  }
  useEffect(() => {
    active.current = true
    void refresh()
    return () => { active.current = false }
    // The parent keys this panel by confirmed member and project scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const send = async () => {
    if (inFlight.current || unknown || !prompt.trim()) return
    inFlight.current = true; setBusy(true); setAnswer(null); setMessage('Server 正在处理…')
    try {
      const result = await nativeServerConnection.assistantAnswer(projectId, prompt.trim(), model)
      if (!active.current) return
      setAnswer(result); setMessage('已收到回答')
    } catch (error) {
      if (active.current) {
        setUnknown(error instanceof ServerConnectionError && error.code === 'RESULT_UNKNOWN')
        setMessage(describe(error))
      }
    } finally { inFlight.current = false; if (active.current) setBusy(false) }
  }
  return <View style={styles.panel}>
    <Text style={styles.title}>{scopeName} · 智能助手</Text>
    <Text accessibilityLiveRegion="polite" style={styles.text}>{message}</Text>
    <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void refresh()}><Text>刷新授权能力</Text></Pressable>
    {catalog?.defaultModel && <>
      <Text style={styles.text}>默认模型 · {catalog.defaultModel}</Text>
      <Pressable accessibilityRole="button" disabled={disabled || busy} accessibilityState={{ selected: model === undefined }} style={styles.secondary} onPress={() => setModel(undefined)}><Text>自动选择</Text></Pressable>
      {catalog.models.map(option => <Pressable key={option.alias} accessibilityRole="button" disabled={disabled || busy || !option.available} accessibilityState={{ selected: model === option.alias }} style={styles.secondary} onPress={() => setModel(option.alias)}><Text>{option.name}{!option.available ? '（不可用）' : model === option.alias ? ' ✓' : ''}</Text></Pressable>)}
      <Text style={styles.text}>可用工具 · {catalog.tools.map(tool => toolLabels[tool.name] ?? tool.name).join('、')}</Text>
      <TextInput accessibilityLabel="向组织助手提问" multiline value={prompt} maxLength={8000} editable={!disabled && !busy && !unknown} onChangeText={setPrompt} placeholder="向组织助手提问" style={styles.input}/>
      <Pressable accessibilityRole="button" disabled={disabled || busy || unknown || !prompt.trim()} style={styles.button} onPress={() => void send()}><Text style={styles.buttonText}>发送给组织助手</Text></Pressable>
    </>}
    {unknown && <Text style={styles.text}>本次结果尚未确认，请核对后继续。</Text>}
    {answer && <View style={styles.result}>
      <Text selectable style={styles.text}>{answer.answer}</Text>
      <Text style={styles.text}>模型 · {answer.model}</Text>
      {answer.activity.map((item, index) => <Text key={index} style={styles.text}>{toolLabels[item.name] ?? item.name} · {activityLabels[item.status]}</Text>)}
      {answer.sources.map(source => <Text key={source.id} style={styles.text}>来源 · {source.name}（{source.filename}）</Text>)}
    </View>}
  </View>
}

const styles = StyleSheet.create({
  panel: { gap: 10, paddingTop: 16, borderTopWidth: 1, borderTopColor: '#dce2e8' },
  title: { fontSize: 18, fontWeight: '700', color: '#15212b' },
  text: { fontSize: 14, lineHeight: 21, color: '#344454' },
  secondary: { minHeight: 44, padding: 12, borderRadius: 8, backgroundColor: '#edf2f6', justifyContent: 'center' },
  input: { minHeight: 80, padding: 12, borderWidth: 1, borderColor: '#c8d1da', borderRadius: 8, color: '#15212b', textAlignVertical: 'top' },
  button: { minHeight: 48, padding: 12, borderRadius: 8, backgroundColor: '#1f5f8b', alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontWeight: '600', color: '#fff' },
  result: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f6f8' }
})
