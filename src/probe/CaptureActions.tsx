import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

type CaptureActionsProps = {
  disabled: boolean
  onPickFile: () => void
  onTakePhoto?: () => void
  onPickRemoteFile?: () => void
}

export function CaptureActions({
  disabled, onPickFile, onTakePhoto, onPickRemoteFile,
}: CaptureActionsProps) {
  const [fileSourceOpen, setFileSourceOpen] = useState(false)
  return <View style={styles.panel}>
    <Text style={styles.heading}>采集材料</Text>
    <Text style={styles.description}>从本机加入一份文件或拍摄一张照片，直接保存到本机个人空间，之后可加入当前对话或由你主动上传。</Text>
    <View style={styles.actions}>
      {onTakePhoto && <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={onTakePhoto}><Text style={styles.actionText}>拍照</Text></Pressable>}
      <Pressable accessibilityRole="button" disabled={disabled} style={[styles.action, disabled && styles.disabled]} onPress={()=>setFileSourceOpen(true)}><Text style={styles.actionText}>文件</Text></Pressable>
    </View>
    {fileSourceOpen && <View style={styles.sourceSheet}>
      <Text style={styles.heading}>选择文件来源</Text>
      <Text style={styles.description}>本机文件和组织资料分开管理，选择后仍会按当前空间权限核对。</Text>
      <Pressable accessibilityRole="button" disabled={disabled} style={styles.action} onPress={()=>{setFileSourceOpen(false);onPickFile()}}><Text style={styles.actionText}>本机文件</Text></Pressable>
      {onPickRemoteFile && <Pressable accessibilityRole="button" disabled={disabled} style={styles.action} onPress={()=>{setFileSourceOpen(false);onPickRemoteFile()}}><Text style={styles.actionText}>组织资料</Text></Pressable>}
      <Pressable accessibilityRole="button" style={styles.action} onPress={()=>setFileSourceOpen(false)}><Text style={styles.actionText}>取消</Text></Pressable>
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
  sourceSheet: {gap:10,padding:14,borderRadius:14,backgroundColor:'#fff',borderWidth:1,borderColor:'#DFE3DF'},
  recordingText: { color: '#16695A', fontSize: 16, fontWeight: '700' },
})
