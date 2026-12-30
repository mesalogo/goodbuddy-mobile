import type { ServerAssistantCatalog } from './connection'

const modelIssues: Record<string, string> = {
  NO_GATEWAY_CONFIG: '管理员尚未分配模型，请联系管理员。',
  NO_AVAILABLE_MODEL: '已分配的模型当前不可用，请稍后刷新或联系管理员。',
  DEVICE_KEY_PAUSED: '设备的模型权限已暂停，请联系管理员。',
  DEVICE_KEY_NOT_ACTIVE: '设备的模型权限已暂停或失效，请联系管理员。',
  DEVICE_KEY_REVOKED: '设备的模型权限已撤销，请联系管理员。',
  GROUP_MODEL_NOT_ALLOWED: '所在用户组无权使用这些模型，请联系管理员。',
  GROUP_QUOTA_EXCEEDED: '所在用户组的模型用量已达上限，请联系管理员。',
}

export function modelIssueLabel(issue: string | null): string {
  return issue && Object.hasOwn(modelIssues, issue)
    ? modelIssues[issue]
    : '当前没有可用模型，请刷新授权能力或联系管理员。'
}

export function catalogModelName(catalog: ServerAssistantCatalog, alias: string | null | undefined): string | undefined {
  const index = catalog.models.findIndex(option => option.alias === alias)
  if (index < 0) return undefined
  const name = catalog.models[index].name.trim()
  if (name === 'organization-default') return '组织推荐模型'
  return name && !isOpaqueId(name) ? name : `模型 ${index + 1}`
}

const builtInTools: Record<string, string> = {
  list_sources: '查找资料',
  read_source: '读取资料',
  load_skill: '加载 Skill',
  ask_task_question: '询问任务所需信息',
  workspace_describe: '查看工作区',
  workspace_read_text: '读取工作区文件',
  ocr_read_fixture: 'OCR · 识别测试图片文字',
}

function isOpaqueId(value: string): boolean {
  return /^(?:mcp_[a-f0-9]+|[a-f0-9]{16,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)
}

/** MCP catalogs use hashed function aliases; completed activity uses the provider tool name. */
export function grantedToolLabel(name: string, label?: string): string {
  if (Object.hasOwn(builtInTools, name)) return builtInTools[name]
  const parts = (label || name).split(' / ').map(part => part.trim()).filter(part => part && !isOpaqueId(part))
  if (!parts.length) return '组织工具'
  return parts.map(part => Object.hasOwn(builtInTools, part) ? builtInTools[part] : part.replace(/_/g, ' ')).join(' · ')
}
