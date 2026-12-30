# GoodBuddy Mobile 测试设备授权

## 当前授权事实

本文件记录当前 Work 中已经明确给出的**测试设备授权**，用于避免每次重复询问同一低风险测试动作。它只适用于下列设备与 GoodBuddy Mobile 非生产测试环境，不扩展到真实手机、生产环境、他人数据或外部主体。

- 设备：vivo V2245A
- ADB serial：`10ACCE0TDQ000Y3`
- 包：`live.digiman.goodbuddy.mobile`
- 用途：GoodBuddy Mobile 专用测试设备；用户已明确说明真实日常手机是另一台
- 授权主体：当前项目用户
- 授权状态：已明确、持续适用于当前测试 Work，直到用户撤回或设备用途改变

## 允许的测试动作

在该设备上，测试 Agent 可以在当前 Work 范围内直接执行：

- 安装、重装、卸载 GoodBuddy Mobile 测试包；
- 启动、停止、force-stop、冷启动和重启 GoodBuddy Mobile；
- 修改仅用于该测试设备的 GoodBuddy 配置、Server 地址和调试设置；
- 清除 GoodBuddy Mobile 自身的应用数据（`pm clear live.digiman.goodbuddy.mobile`），但动作前必须保留必要的当前回读，动作后必须做安装、版本、配置和工作流回读；
- 创建、修改和读取非生产 ShareServer 上的测试资源、测试会话和测试数据；
- 使用本机 ADB、现有 Mobile verification scripts 和 `192.168.3.15:8088` 非生产 ShareServer 路径完成测试。

这些动作仍然要遵守真实目标回读、幂等、失败恢复和不盲目重放合同；授权不是把工具回执当成业务完成的理由。

## 不在本授权内

以下对象仍需单独授权或保留原有 Gate：

- 用户真实日常手机；
- 生产服务、正式发布、正式云端数据和其他人的数据；
- 对外联系真人、付款或动用钱包；
- 删除项目文件、正式材料、唯一副本或非测试设备数据；
- 发布、推送、公开分发或扩大到本测试 Work 之外的网络和账户。

## 执行与回读要求

每次涉及安装、卸载、清除或配置改变时：

1. 先回读设备 serial、包名、版本、安装状态、当前 Work 和目标范围；
2. 执行最小必要动作；
3. 写后回读安装包、版本、配置、设备状态和目标业务对象；
4. 记录 Invocation、真实效果、Observation、Verification 和未完成项；
5. 不把本文件本身当成目标对象的权威回读。

## 适用范围

本文件是 GoodBuddy Mobile verification Work 的项目事实与授权投影，不是新的 IAM 系统、第二套权限系统或生产安全策略。沃壤 / Praxis / Runtime 的通用边界仍然有效；本文件只补足当前测试设备这一具体 Work 的已知授权事实。
