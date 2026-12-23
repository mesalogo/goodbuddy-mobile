# GoodBuddy V1 内网试点发布记录

状态：内部 Android 试点已上线（2026-12-23）

## 发布组成

| 组成 | 发布值 |
|---|---|
| Mobile 源码 | `work/mobile-v1` @ `54471a9f5551d40fdecbc79ba5bc31f2e02dc6e6` |
| Mobile 应用标识 | `live.digiman.goodbuddy.mobile` |
| Mobile 版本 | `1.0.0` / versionCode `5` |
| Mobile APK SHA-256 | `d85f9ffd9be4fe701ddc17cc09365a9366b634a8552c4723b08c7ef9bf3e582b` |
| ShareServer 源码 | `work/mobile-v1-shareserver` @ `a910a74852fe09a8224c62a843b2c47321c5f08f` |
| ShareServer API 镜像 | `sha256:e0bcfaf6714594a79024ede2b17937052221ef7b31d1d69303f672a90592c7e1` |
| ShareServer Web 镜像 | `sha256:e33d68f49225f4be0d4ad1184ecfbce8bfd6428f85bd83b79a986781f5223e48` |
| 数据库镜像 | `postgres:16-alpine` |
| Office 镜像 | `onlyoffice/documentserver@sha256:ca17889f10b11141cc6441836aebdd2835cf3e1b49681b2fd6e155c94b7850b3` |
| 试点地址 | `http://192.168.3.15:8088`（内网） |

API 镜像由 `work/mobile-v1-shareserver` 的干净 Git 导出构建，并仅替换 `server/src/license-public-key.ts` 为本试点签发根对应的公钥。该重建产物与运行中的 API 镜像摘要一致；Web 镜像直接由候选提交构建，摘要也一致。私钥、设备 License、管理员凭据和成员凭据均保留在本机受限目录，不进入仓库或本记录。

## 已核验

- Mobile `npm run typecheck`、`npm test`：245/245 通过。
- ShareServer `npm run typecheck`、`npm test -- --maxWorkers=2`：126 个测试文件、796/796 通过。
- Desktop 设备共享相关回归：15/15 通过。
- APK 签名、应用标识、版本号和 ARM64 构建产物 SHA-256 已核验。
- vivo S16 Pro 已安装正式应用身份包，冷启动后显示 GoodBuddy、Server、Chats、Materials、Models。
- ShareServer API、Web、Postgres、OnlyOffice 均为运行状态；健康接口返回 `ok`，就绪接口返回 `productionReady: true`。
- 已执行一次不重建的 API/Web 重启恢复；重启后的完整验证再次通过。Postgres 逻辑备份已保存至本机施工空间，SHA-256 为 `8f6ebddbe1c5fde05cc8686201ae14f3bbb0d976c0f43a73e92d38b628f4e8f8`（不进入仓库）。
- 内网真实流程已验证：设备注册/认证、个人与项目资料、笔记、共享会话流式输出、任务问询与回复、成果接收、授权撤销与恢复、Server 重启恢复、Desktop 独立读回、代表性 PNG/PDF/DOCX 获取。

## 操作入口

验证已经构建或重启后的试点：

```sh
bash scripts/verify-v1-pilot.sh \
  --apk android/app/build/outputs/apk/release/app-release.apk \
  --server http://192.168.3.15:8088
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
