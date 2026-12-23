import { Pressable, StyleSheet, Text, View } from 'react-native'

type CaptureActionsProps = {
  disabled: boolean
  onPickFile: () => void
  onTakePhoto?: () => void
  onStartRecording?: () => void
  recordingSeconds?: number
  onStopRecording?: () => void
  onDiscardRecording?: () => void
  onShare: () => void
  hasIncomingShare?: boolean
  onReuse: () => void
}

export function CaptureActions({
  disabled, onPickFile, onTakePhoto, onStartRecording, recordingSeconds,
  onStopRecording, onDiscardRecording, onShare, hasIncomingShare, onReuse,
}: CaptureActionsProps) {
  const recording = recordingSeconds !== undefined
  return <View style={styles.panel}>
    <Text style={styles.heading}>采集材料</Text>
    <Text style={styles.description}>先保留手机原件，再选择文件、笔记或本次请求。</Text>
    {recording ? <View style={styles.recording}>
      <Text style={styles.recordingText}>正在录音 · {recordingSeconds} / 120 秒</Text>
      <Text style={styles.description}>请保持应用在前台。结束后选择保存去向。</Text>
      <View style={styles.actions}>
        {onStopRecording && <Pressable accessibilityRole="button" style={[styles.action, styles.primary]} onPress={onStopRecording}><Text style={styles.primaryText}>结束并保存</Text></Pressable>}
        {onDiscardRecording && <Pressable accessibilityRole="button" style={styles.action} onPress={onDiscardRecording}><Text style={styles.actionText}>放弃录音</Text></Pressable>}
      </View>
    </View> : <View style={styles.actions}>
      {onTakePhoto && <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onTakePhoto}><Text style={styles.actionText}>拍照</Text></Pressable>}
      {onStartRecording && <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onStartRecording}><Text style={styles.actionText}>录音</Text></Pressable>}
      <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onPickFile}><Text style={styles.actionText}>选择文件</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, hasIncomingShare && styles.highlight, disabled && styles.disabled]} onPress={onShare}><Text style={styles.actionText}>{hasIncomingShare ? '接收分享 · 待处理' : '接收分享'}</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onReuse}><Text style={styles.actionText}>使用已有材料</Text></Pressable>
    </View>}
  </View>
}

const styles = StyleSheet.create({
  panel: { gap: 10, padding: 14, backgroundColor: '#F7F7F5', borderRadius: 16 },
  heading: { color: '#202522', fontWeight: '700', fontSize: 18 },
  description: { color: '#606963', fontSize: 13, lineHeight: 19 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  action: { flexBasis: '46%', flexGrow: 1, minHeight: 48, paddingVertical: 11, paddingHorizontal: 10, justifyContent: 'center', alignItems: 'center', backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#DFE3DF' },
  actionText: { color: '#202522', fontSize: 14, fontWeight: '600', textAlign: 'center' },
  highlight: { backgroundColor: '#E1F0EB', borderColor: '#16695A' },
  primary: { backgroundColor: '#16695A', borderColor: '#16695A' },
  primaryText: { color: '#fff', fontSize: 14, fontWeight: '600', textAlign: 'center' },
  disabled: { opacity: 0.45 },
  recording: { gap: 10 },
  recordingText: { color: '#16695A', fontSize: 16, fontWeight: '700' },
})
