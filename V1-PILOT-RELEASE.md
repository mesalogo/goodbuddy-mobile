# GoodBuddy V1 内网试点发布记录

状态：内部 Android 试点已上线；1.0.1 release candidate 待当前设备门验收（2026-12-25）

## 已发布基线

| 组成 | 发布值 |
|---|---|
| Mobile 源码 | `work/mobile-v1` @ `f0862cd722a09055e52bdcfc517c6a568e719e4c` |
| Mobile 应用标识 | `live.digiman.goodbuddy.mobile` |
| Mobile 版本 | `1.0.0` / versionCode `6` |
| Mobile APK SHA-256 | `6487a9f48eecd05d4c5791d7b1f5a951b2ad6c36e75e72ef528d3d04e5553771` |
| ShareServer 源码 | `work/mobile-v1-shareserver` @ `65b9ab5521763b20c95104331e8e51a463946b62` |
| ShareServer API 镜像 | `sha256:be41e1c2e5797b89632a58f75d7c18be63b0608e89cb487c73d7860af7dd3707` |
| ShareServer Web 镜像 | `sha256:e33d68f49225f4be0d4ad1184ecfbce8bfd6428f85bd83b79a986781f5223e48` |
| 数据库镜像 | `postgres:16-alpine` |
| Office 镜像 | `onlyoffice/documentserver@sha256:ca17889f10b11141cc6441836aebdd2835cf3e1b49681b2fd6e155c94b7850b3` |
| 试点地址 | `http://192.168.3.15:8088`（内网） |

## 当前 release candidate

| 组成 | 候选值 |
|---|---|
| Mobile 源码 | `work/mobile-v1`，由当前 release candidate commit 记录 |
| Mobile 版本 | `1.0.1` / versionCode `7` |
| 机器门 | `npm run mobile:gate`：完整 host 测试、类型检查、依赖检查和 Android JS export |
| APK / 真机 | 待签名 APK 构建、安装和设备回读；不得复用 versionCode `6` 的历史证据 |

当前候选门通过后仍需生成新的 APK、签名摘要、安装包版本、设备故事和 Server 回读 receipt，才能更新为已发布版本。未完成这些外部证据前，本节不宣称 1.0.1 已上线。

截至 2026-12-25，当前候选已完成：

- `35d80bf` clean tree 的完整 V1 machine gate：类型检查、282 个 host tests、Expo 依赖检查和 Android JS export 全部通过。
- 显式 `expo prebuild --platform android --clean` 后的 ARM64 debug APK 构建，包标识 `live.digiman.goodbuddy.mobile`、版本 `1.0.1`、versionCode `7`，APK SHA-256：`65be1aa2491f277ccda5a8fbce2f7b14d359b2cfb9489f9358f15e797fcb321e`，APK v2 签名校验通过。
- 当前 vivo V2245A 设备已在获得明确授权后保全旧 APK、卸载旧 versionCode `6` 包，并通过受控 installer action 安装候选 debug APK。设备回读为 version `1.0.1` / versionCode `7`，设备 APK SHA-256 与构建产物一致：`65be1aa2491f277ccda5a8fbce2f7b14d359b2cfb9489f9358f15e797fcb321e`。
- 当前候选 debug build 需要 Metro；已通过 adb reverse + Metro 加载当前源码，并在设备上完成冷启动 enrollment surface、V1-01 Android story（result `pass`）和 UX machine gate（classification `pass`）。UX gate 也已更新为识别当前未连接设备的扫码、手动连接和本地工作空间入口。
- 当前试点 Server `192.168.3.15:8088` 在本次检查中无法连接，因此尚未生成当前候选对应的 Server readiness 或真实业务业务回读证据；组织登录、聊天、资料和任务流程仍需 Server 恢复后再跑。

要关闭当前候选的外部设备门，需要由发布者从私有签名存储提供原 release keystore，并在 Server 恢复可达后运行：

```sh
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export JAVA_HOME=/path/to/jdk17
bash scripts/build-android-probe.sh --release
python3 scripts/install-android-pilot.py \
  --apk android/app/build/outputs/apk/release/app-release.apk \
  --adb "$ANDROID_HOME/platform-tools/adb" \
  --serial <authorized-device> \
  --output verification/runs/v1-01-install-1.0.1
```

API 镜像由 `work/mobile-v1-shareserver` 的干净 Git 导出构建，并仅替换 `server/src/license-public-key.ts` 为本试点签发根对应的公钥。该重建产物与运行中的 API 镜像摘要一致；Web 镜像直接由候选提交构建，摘要也一致。私钥、设备 License、管理员凭据和成员凭据均保留在本机受限目录，不进入仓库或本记录。

## 已核验

- Mobile `npm run typecheck`、`npm test`：278/278 通过。
- ShareServer `npm run typecheck`、`npm test -- --maxWorkers=2`：126 个测试文件、796/796 通过。
- Desktop 设备共享相关回归：15/15 通过。
- APK 签名、应用标识、版本号和 ARM64 构建产物 SHA-256 已核验。
- vivo S16 Pro 已安装正式应用身份包，冷启动后显示 GoodBuddy、Server、Chats、Materials、Models。
- ShareServer API、Web、Postgres、OnlyOffice 均为运行状态；健康接口返回 `ok`，就绪接口返回 `productionReady: true`。
- 已执行一次不重建的 API/Web 重启恢复；重启后的完整验证再次通过。Postgres 逻辑备份已保存至本机施工空间，SHA-256 为 `8f6ebddbe1c5fde05cc8686201ae14f3bbb0d976c0f43a73e92d38b628f4e8f8`（不进入仓库）。
- 内网真实流程已验证：V2 Desktop 一次性二维码登录、设备注册/认证、个人与项目资料、简洁共享会话、真实免费模型、授权 OCR 工具调用、V1-08 当次文字材料、项目笔记、远端任务及成果接收、授权撤销与恢复、Server 重启恢复、Desktop 独立读回、V1-09 M5 README 只读工作区及原会话读回、代表性 PNG/PDF/DOCX 获取。
- 真实 OCR 验收：移动端 → ShareServer → 免费模型 → 授权 OCR MCP → Apple Vision；工具执行一次，回答 SHA-256 `bbdc5de89967152708b69d2eea2b7dd9ce23b54729a40439372eb1351171d7e0`，费用 `$0.000000`。隔离证据和测试 fixture 在本机施工空间，未写入生产数据。
- V1-09 Android 原会话读回：README.md 102 B，SHA-256 `2cd9b7adf5d8ecfddbb3b92223239aad54f2343c7ef676fda294990229fb9678`，真实 Agent 读取一次、Server 原会话读取记录一条、连接 `closed=true`。测试提供端、MCP grant、QR 和临时登录资料已退出。
- V2 QR 交付：Mobile、ShareServer、Desktop 分别接收了独立 refs；V1 旧 QR 仍保留原账号确认语义，V2 只允许已批准 Desktop 显式签发的一次性 `sign-in` QR。正式内网服务已使用接收后的 ShareServer 镜像并回读 ready。

## 操作入口

验证已经构建或重启后的试点：

```sh
bash scripts/verify-v1-pilot.sh \
  --apk android/app/build/outputs/apk/release/app-release.apk \
  --server http://192.168.3.15:8088 \
  --version 1.0.1 \
  --version-code 7
```

服务部署使用 ShareServer 仓库的：

```sh
bash docker/deploy.sh up -d --no-build
bash docker/deploy.sh ps
```

## 回退

- Mobile：保留 versionCode `4` / `0.1.3` probe 包作为测试回退，不覆盖正式应用身份的数据；正式应用安装包与签名凭据仍由本机发布者保管。
- ShareServer：保留当前运行镜像摘要、候选提交和 Postgres Docker volume；回退前先保存数据库备份，再用目标镜像执行 `bash docker/deploy.sh up -d --no-build`，之后运行健康检查和实体冒烟。
- 未经验证的镜像、测试 probe 包或测试 License 不得替换当前试点版本。

## V1 边界

当前上线范围是 Android 内网试点。iOS、公开分发、正式生产域名/HTTPS、正式 License 签发运营、更多设备型号和组织级多租户仍属于后续发布工作；它们不影响本内网试点的当前使用闭环。
