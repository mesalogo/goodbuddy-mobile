import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { ServerAssistantCatalog } from './connection'
import { catalogModelName, grantedToolLabel, modelIssueLabel } from './capability-labels'

type Props = {
  catalog: ServerAssistantCatalog | null
  model: string | undefined
  disabled: boolean
  onChoose: (choice: string | undefined) => void | Promise<void>
  showCapabilities?: boolean
}

const actions = { read: '读取', write: '写入', execute: '执行' } as const

export function CapabilityPanel({ catalog, model, disabled, onChoose, showCapabilities = true }: Props) {
  if (!catalog) {
    return <Text accessibilityLiveRegion="polite" style={styles.notice}>正在读取可用模型…</Text>
  }

  const defaultName = catalogModelName(catalog, catalog.defaultModel)
  const preferred = catalog.models.find(option => option.alias === model && option.available)
  const selectedModel = preferred?.alias
  const autoSelected = selectedModel === undefined
  return <View style={styles.panel}>
    <Text accessibilityRole="header" style={styles.heading}>选择模型</Text>
    <Text style={styles.detail}>默认自动选择；仅在需要时设置本设备偏好。</Text>
    {!catalog.defaultModel && <Text accessibilityLiveRegion="polite" style={styles.notice}>{modelIssueLabel(catalog.modelIssue)}</Text>}
    {model !== undefined && !preferred && <Text accessibilityLiveRegion="polite" style={styles.notice}>原偏好在当前空间已不可用，请使用自动选择或其他获授权模型。</Text>}
    <View accessibilityRole="radiogroup" style={styles.choices}>
      <Pressable accessibilityRole="radio" accessibilityState={{ checked: autoSelected, disabled }} disabled={disabled} onPress={() => void onChoose(undefined)} style={[styles.choice, autoSelected && styles.selected, disabled && styles.disabled]}>
        <Text style={styles.name}>{autoSelected ? '✓ ' : ''}自动选择</Text>
        {defaultName && <Text style={styles.detail}>推荐 · {defaultName}</Text>}
      </Pressable>
      {catalog.models.map(option => {
        const checked = selectedModel === option.alias
        const locked = disabled || !option.available
        return <Pressable key={option.alias} accessibilityRole="radio" accessibilityState={{ checked, disabled: locked }} disabled={locked} onPress={() => void onChoose(option.alias)} style={[styles.choice, checked && styles.selected, locked && styles.disabled]}>
          <Text style={styles.name}>{checked ? '✓ ' : ''}{catalogModelName(catalog, option.alias)}</Text>
          {!option.available && <Text style={styles.detail}>当前不可用</Text>}
        </Pressable>
      })}
    </View>
    {showCapabilities && <>
      <Text accessibilityRole="header" style={styles.heading}>当前空间的能力</Text>
      <Text style={styles.detail}>AI 按需使用以下获授权能力。授权由管理员或项目负责人管理，实际调用结果会随回答显示。</Text>
      <View style={styles.capabilities}>
        {catalog.tools.length > 0 ? catalog.tools.map(tool => <View key={tool.name} style={styles.capability}>
          <Text style={styles.name}>{grantedToolLabel(tool.name, tool.label)}</Text>
          <Text style={styles.detail}>允许{actions[tool.action]}</Text>
        </View>) : <Text style={styles.detail}>当前没有获授权工具。</Text>}
        {catalog.skills?.map(skill => <View key={skill.versionId} style={styles.capability}>
          <Text style={styles.name}>{skill.name}</Text>
          <Text style={styles.detail}>Skill · {skill.version}</Text>
          {!!skill.description && <Text style={styles.detail} numberOfLines={3}>{skill.description}</Text>}
        </View>)}
        {!catalog.skills?.length && <Text style={styles.detail}>当前没有获授权 Skill。</Text>}
      </View>
    </>}
  </View>
}

const styles = StyleSheet.create({
  panel: { gap: 8, padding: 12, borderRadius: 12, backgroundColor: '#f4f6f8' },
  heading: { color: '#15212b', fontSize: 15, fontWeight: '700' },
  detail: { color: '#46586a', fontSize: 13, lineHeight: 19 },
  notice: { color: '#855313', fontSize: 14, lineHeight: 20 },
  choices: { gap: 6 },
  choice: { gap: 2, minHeight: 48, padding: 10, borderRadius: 8, justifyContent: 'center', backgroundColor: '#fff', borderWidth: 1, borderColor: '#cdd8e1' },
  selected: { borderColor: '#1f5f8b', backgroundColor: '#e9f2f9' },
  disabled: { backgroundColor: '#edf2f6' },
  name: { color: '#15212b', fontSize: 14, lineHeight: 20, fontWeight: '600' },
  capabilities: { gap: 6 },
  capability: { gap: 2, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#cdd8e1' },
})
