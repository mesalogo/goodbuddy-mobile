# V1-04 共享会话：最小契约与验证设计

状态：Design draft（不代表正式产品验收，也不修改 V1-04 产品实现）

本设计建立在 V1-01 已验证的连接、成员身份、设备凭据、Server 独立回读和
Android continuation runner 之上。目标不是先做一套漂亮的聊天界面，而是先定义
一个可以被机器、Server 和 Mobile 同时证明的最小业务切片。

## 1. 目标与非目标

### 用户目标

已接入 GoodBuddy Mobile 的成员，可以在当前组织范围内创建一个会话，向组织助手
发送问题，看到正在处理、已完成或失败的结果；如果网络中断而结果未知，用户可以
核对原请求，而不是被引导自动重发。

### 第一切片非目标

- 不做多人同时编辑同一会话；
- 不做跨组织会话迁移；
- 不做离线发送队列；
- 不把本地直接模型会话与 Server 共享会话混为同一对象；
- 不在第一切片加入任务、Office、资料写入或自动重试；
- 不把“请求已发出”解释为“回答已持久化”。

## 2. 对象与责任归属

| 对象 | 权威拥有者 | Mobile 责任 | 独立回读 |
|---|---|---|---|
| 设备身份 | ShareServer | 保存并携带 device credential | `/device-sharing/status` |
| 成员身份 | ShareServer Organization | 展示当前成员，不自行推断权限 | `member.id` / `username` |
| 会话 | ShareServer | 展示摘要、选择和详情 | `member/conversations` |
| 请求 | ShareServer | 生成稳定 `requestId`，显示状态 | `member/conversations/:id` |
| 回答 | ShareServer | 原样展示带范围的结果 | conversation detail + `projectId` |
| 未知结果记录 | Mobile SecureStore | 保存待核对会话和 requestId | Server detail 再核对 |

Mobile 不能以本地 SQLite 或 UI 状态宣布 Server 会话已创建、请求已完成或回答已
持久化。Server 返回的会话详情是业务事实源。

## 3. 最小稳定状态

```text
V1-04.SESSION_EMPTY
V1-04.SESSION_CREATED
V1-04.REQUEST_SUBMITTING
V1-04.REQUEST_RUNNING
V1-04.REQUEST_COMPLETED
V1-04.REQUEST_FAILED
V1-04.REQUEST_UNKNOWN
V1-04.UNKNOWN_VERIFIED
V1-04.REOPENED_AFTER_RESTART
```

`REQUEST_UNKNOWN` 是一等状态，不得自动转为失败，也不得自动重发。它表示 Mobile
不能确定 Server 是否已经接受原请求；用户动作应是“核对原请求状态”。

## 4. 最小数据契约

### 会话摘要

```ts
type SharedConversation = {
  id: UUID
  projectId: UUID | null
  title: string
  revision: number
  createdAt: ISODate
  updatedAt: ISODate
}
```

验收约束：

- `id` 必须稳定且由客户端创建时携带；
- `projectId` 必须与当前 Mobile scope 一致；
- Server 返回其他 scope 的会话时，Mobile 必须拒绝，不得显示到当前列表；
- 创建后的独立 GET/readback 必须能找到同一个 `id`。

### 请求

```ts
type SharedConversationRequest = {
  requestId: UUID
  revision: number
  prompt: string
  model?: string
  selectedSources?: SourceVersionRef[]
  selectedNotes?: NoteEntryRef[]
  materials?: CurrentRequestMaterial[]
}
```

请求身份至少由以下三元组绑定：

```text
conversationId + requestId + base revision
```

### 回执

```ts
type RequestReceipt = {
  requestId: UUID
  state: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  revision?: number
}
```

Mobile 只有在 `requestId` 与请求相同、会话 ID 与查询相同、项目范围一致时，才可
接受回执。

## 5. 已有实现可复用部分

当前代码已经具备一部分 V1-04 的基础：

- `AssistantPanel` 已有会话列表、创建会话、选择会话和详情读取；
- `ServerConnectionClient` 已有 `conversations()`、`createConversation()`、
  `conversation()` 和 `startConversationRequest()`；
- `pendingConversations` 已保存会话 ID 与可选 request ID；
- `RESULT_UNKNOWN` 已阻止无条件自动重发；
- `核对原请求状态` 已调用详情重新读取并清除已确认的 pending marker；
- Server detail schema 已验证 conversation scope、turn state、requestId 和结果。

因此第一切片的默认判断是：**先磨验证工具和补证据，不预设需要新增后端协议或
数据模型。** 只有真实运行证明当前契约无法表达幂等、未知结果或恢复，才允许做
最小后端调整。

## 6. V1-04 自动化用户故事

### Story A：创建并完成

```text
1. 从 V1-01 已认证状态启动 Mobile
2. 打开 Server / 组织工作空间
3. 读取 assistant catalog
4. 创建带固定 title 的新会话
5. 独立回读会话 ID、projectId 和 revision
6. 发送带固定 requestId 的短问题
7. 读取 running → completed
8. 回读回答、model、projectId、requestId
9. 冷启动 App
10. 再读同一会话和回答
```

机器通过条件：

- 没有重复会话；
- 没有重复 request；
- 回答的 `projectId` 等于当前 scope；
- 冷启动后的 detail 与发送后的 detail 具有同一 conversation ID、request ID 和
  revision 不回退。

### Story B：结果未知与核对

```text
1. 创建或选择已有会话
2. 发送固定 requestId
3. 在请求已提交后中断 Mobile 到 Server 的响应读取
4. Mobile 显示 REQUEST_UNKNOWN
5. App force-stop / cold-start
6. Mobile 读取 pending conversation
7. 点击“核对原请求状态”
8. 若 Server 有对应 turn，显示完成结果并清除 pending
9. 若 Server 没有对应 turn，仍保留核对提示，不自动重发
```

这个故事是 V1-04 的关键验收，不得用普通 HTTP 失败代替。需要一个能控制响应
丢失时机的 Runtime fixture 或 fetch interceptor，并保存 Server detail 独立回读。

### Story C：失败与恢复

```text
1. 使用确定性 fixture 让 Server 返回可识别的失败
2. Mobile 显示 REQUEST_FAILED 与可理解的下一步
3. 不产生第二个 requestId
4. 用户重新发送时必须生成新的 requestId，并保留旧失败 turn
5. 列表与详情都能回读旧失败记录
```

## 7. M / A / E / H 分流

### M：机器可完成

- 会话 ID 和 request ID 生成；
- scope 校验；
- revision 校验；
- Server API schema；
- duplicate request 防护；
- running/completed/failed/unknown 状态转换；
- pending marker 持久化和清除；
- force-stop 后恢复；
- Server detail 独立回读；
- 不自动重发。

### A：AI 观察

- 新建会话后用户是否知道下一步；
- “请求结果未知”与“请求失败”是否明显不同；
- “核对原请求状态”是否比“重试”更准确；
- 流式过程与最终回答是否有冲突文案；
- 会话列表、当前会话和组织范围的层级是否清楚。

### E：真实环境

- 已认证实体 vivo / Android；
- 当前 LAN ShareServer；
- 本机可用 Magpie 模型或真实 ShareServer gateway；
- 真实 Mobile lifecycle；
- 若模型不可用，仍可用 fixture 完成协议、失败、unknown 和恢复验证，但必须
  单独标记 `real-model-pending`。

### H：真人最小任务

只保留一个新主路径任务：

> 在已接入组织后，创建会话并询问一个问题；如果结果未知，判断自己是否知道应该
> 先核对而不是重复发送。

不要求真人体验每个会话、每种模型和每个重复状态。

## 8. V1-04 验收门

### 机器门

- typecheck；
- host contract tests；
- schema and state-machine tests；
- Android story A/B/C；
- Server API/readback；
- cold-start receipt；
- screenshot/UI tree；
- proof key。

### AI 门

- 只审新状态、差异状态、unknown/error 状态和代表样本；
- 输出结构化 review receipt；
- 不得关闭外部环境或真人门。

### 完整切片通过条件

```text
requirement: pass
implementation: pass
machine operation: pass
business readback: pass
external runtime: pass 或明确 not-required
AI review: pass
human first-use: pass 或经过风险决策明确 not-required
```

`candidate` 不再是永久状态：满足某一层的确定性条件即可提升到对应分层 pass；
整体产品 pass 仍必须保留未关闭的层级信息。

## 9. 先做什么，不做什么

### 下一步允许做

1. 把 V1-04 这份设计拆成 ledger 状态条目；
2. 增加 Android story runner 的会话列表/创建/unknown/recovery 能力；
3. 增加 fetch/Server fixture 的可控响应丢失注入；
4. 用 V1-01 已认证状态作为前置，不重复实现扫码；
5. 先跑 Story A，再跑 Story B，再跑 Story C。

### 暂不做

- 不先大改 AssistantPanel 的视觉布局；
- 不先新增后端字段；
- 不把本地 direct chat schema 迁移成 Server 会话 schema；
- 不先设计全量 V1-01～V1-09 的完整画板；
- 不让真人重复体验所有状态。

## 10. 设计验收标准

这份设计只有在以下问题都能回答时才可进入 Build：

- 谁拥有会话、请求和回答的事实；
- 如何证明同一个 request 没有被重复发送；
- unknown 发生后如何恢复；
- 冷启动后如何找到 pending；
- 哪些状态可以 fixture 化；
- 哪些状态必须真实模型或实体设备；
- AI 和真人分别不能证明什么；
- 一条最小 Android 故事如何关闭多个状态。

