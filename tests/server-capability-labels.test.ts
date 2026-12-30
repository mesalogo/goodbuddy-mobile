import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ServerAssistantCatalog } from '../src/server/connection'
import { catalogModelName, grantedToolLabel, modelIssueLabel } from '../src/server/capability-labels'

const catalog: ServerAssistantCatalog = {
  defaultModel: 'organization-default', modelIssue: null, tools: [],
  models: [
    { alias: 'organization-default', name: 'organization-default', available: true },
    { alias: '69f5e13c-6e8f-4964-8e59-c02033fa1da3', name: '组织分析模型', available: false },
    { alias: '57e872b5-ade6-44c9-a156-c98b43671635', name: '57e872b5-ade6-44c9-a156-c98b43671635', available: true },
  ],
}

test('model presentation uses display names, avoids opaque IDs and does not invent a name for revoked options', () => {
  assert.equal(catalogModelName(catalog, 'organization-default'), '组织推荐模型')
  assert.equal(catalogModelName(catalog, catalog.models[1].alias), '组织分析模型')
  assert.equal(catalogModelName(catalog, catalog.models[2].alias), '模型 3')
  assert.equal(catalogModelName(catalog, 'revoked'), undefined)
  assert.equal(catalogModelName(catalog, null), undefined)
})

test('availability messages retain actual no-assignment, revoked and group policy meanings', () => {
  assert.match(modelIssueLabel('NO_GATEWAY_CONFIG'), /尚未分配/)
  assert.match(modelIssueLabel('NO_AVAILABLE_MODEL'), /当前不可用/)
  assert.match(modelIssueLabel('DEVICE_KEY_NOT_ACTIVE'), /暂停或失效/)
  assert.match(modelIssueLabel('DEVICE_KEY_REVOKED'), /已撤销/)
  assert.match(modelIssueLabel('GROUP_MODEL_NOT_ALLOWED'), /无权使用/)
  assert.match(modelIssueLabel('GROUP_QUOTA_EXCEEDED'), /用量已达上限/)
})

test('authorized MCP tool labels come from the provider, with anonymous aliases hidden', () => {
  assert.equal(grantedToolLabel('list_sources'), '查找资料')
  assert.equal(grantedToolLabel('load_skill'), '加载 Skill')
  assert.equal(grantedToolLabel('mcp_d6c2d43386c04d539b2779ff', '文字识别 / recognize_text'), '文字识别 · recognize text')
  assert.equal(grantedToolLabel('recognize_text'), 'recognize text')
  assert.equal(grantedToolLabel('mcp_d6c2d43386c04d539b2779ff'), '组织工具')
})
