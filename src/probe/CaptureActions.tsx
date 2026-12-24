import { Pressable, StyleSheet, Text, View } from 'react-native'

type CaptureActionsProps = {
  disabled: boolean
  onPickFile: () => void
  onTakePhoto?: () => void
}

export function CaptureActions({
  disabled, onPickFile, onTakePhoto,
}: CaptureActionsProps) {
  return <View style={styles.panel}>
    <Text style={styles.heading}>采集材料</Text>
    <Text style={styles.description}>从本机加入一份文件或拍摄一张照片。保存后的材料可在资料库中继续使用。</Text>
    <View style={styles.actions}>
      {onTakePhoto && <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onTakePhoto}><Text style={styles.actionText}>拍照</Text></Pressable>}
      <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onPickFile}><Text style={styles.actionText}>选择文件</Text></Pressable>
    </View>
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
