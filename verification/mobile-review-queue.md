# Mobile V1-01 review queue / receipt 分层

这是独立于 `verification/mobile-ledger.json` 的验证侧工具。它读取 ledger 和已有 `v1-01-*` receipt，输出一个可重放的 M/A/E/H queue 与 receipt；不修改产品代码、`ConnectionPanel`、`connection.ts` 或正式业务状态。

运行：

```sh
node scripts/mobile-review-queue.mjs \
  --output verification/runs/v1-01-review-queue-20261223
```

产物为同一目录下的 `queue.json` 和 `receipt.json`。`proofKey` 绑定源码、ledger、runner、Git HEAD、运行环境和被采用的既有 receipt 路径；证据源变化后必须重新生成，不复用旧 queue。

## 分层规则

| lane | 可以处理 | V1-01 的关闭边界 |
| --- | --- | --- |
| M machine | 来源身份、类型检查、确定性合同、持久化/恢复测试、可机械回读的结果 | 只有 `PAIRING_CONTRACT` 与 `ENROLLMENT_RECOVERY` 可以由 host receipt 得到 `machine-pass`。UI 扫码和生命周期即使历史 receipt 写过 `machine-pass`，也会在 queue 中降为 `machine-partial`。 |
| A AI review | 独立观察截图/XML/运行状态的可发现性、语义、信息层级、操作和恢复成本 | 可关闭 A lane 自身；不能关闭实体/真实外部依赖或真人首次使用。仅有已连接设备恢复图不能当作扫码首用观察。 |
| E external | 实体 Android、真实 LAN ShareServer、安装包/健康/就绪、实际服务回读、真实提供者 | `external-readback-pass` 只关闭它实际覆盖的 APK/Server/readiness 范围；不自动关闭光学扫码、批准/撤销流程或体验。 |
| H human | 无路线提示的首次使用、理解、价值判断、真实触控/辅助技术参与 | 需要真实参与者独立记录；自动化、AI、截图、host tests 和 Server 回读都不能替代。 |

## ShareServer 八环方法映射

采用 ShareServer `REQUIREMENT-VERIFICATION.md` 和 `classify-eight-rings.py` 的边界：

- 1 需求来源、2 设计来源的身份/结构检查、3 实现来源、4 可复现环境和 6 权威业务回读，能机械核对的部分进入 M；设计/体验语义另进入 A。
- 5 操作证据必须来自真实运行界面、逐步操作、截图/DOM/AX 和恢复，不以单测或直接 API 代替；设备和真实服务缺席时进入 E。
- 7 体验证据区分自动化/独立 AI/真人；A 是可观察的中间层，H 是更强且不可替代的真人门。
- 8 验证结果按实际证据逐层裁定；queue 是执行队列，不是正式验收结论，也不建立第二份需求台账。

## V1-01 当前判定策略

- `PAIRING_CONTRACT`、`ENROLLMENT_RECOVERY`：host gate 的确定性证据可 machine-pass；AI 体验观察可选，人类层按 ledger 规则不要求。
- `UI_SCAN_FLOW`：host tests 只给实现的 machine-partial；现有 external/story receipt 没有光学二维码和首次扫码路径，因此 A/E/H 均保持待复核或部分，H 必须真人。
- `DEVICE_LIFECYCLE`：现有 external/story receipt 覆盖已连接设备冷启动、成员就绪和原设备刷新，属于 E partial；批准、停用、撤销、重新接续的首用体验仍需 A/H，不能由恢复故事升格。

`receipt.json` 的 `stateSummaries` 便于汇报，`rows` 才是逐层工作项。该工具只生成 queue/receipt，不向 ledger 写入状态。
