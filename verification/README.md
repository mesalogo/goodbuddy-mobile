# GoodBuddy Mobile 验证试点

这里承载 Mobile 的增量验证刀具，不是产品功能文档，也不是第二份需求台账。

## 当前试点

`verification/mobile-ledger.json` 先覆盖 V1-01「二维码接入与设备接续」的四个稳定状态。每个状态保留需求、设计、实现、环境、操作、业务、体验和人类处理的独立层级。

运行影响分析：

```sh
npm run mobile:impact -- src/server/ConnectionPanel.tsx
```

运行当前机器门：

```sh
npm run mobile:gate -- --output verification/runs/v1-01-initial
```

运行已部署 pilot 的外部回读门：

```sh
node scripts/mobile-validation.mjs external \
  --apk android/app/build/outputs/apk/release/app-release.apk \
  --server http://192.168.3.15:8088 \
  --adb /opt/homebrew/share/android-commandlinetools/platform-tools/adb
```

这个门复用正式 pilot 验证脚本，核对签名包、Server health/readiness 和已安装包版本，并生成独立 receipt。它不会把该结果提升为扫码光学验证或首次使用体验通过。

运行不破坏本地数据的实体/模拟器接续故事：

```sh
node scripts/mobile-validation.mjs android-story \
  --adb /opt/homebrew/share/android-commandlinetools/platform-tools/adb \
  --output verification/runs/v1-01-android-story
```

它执行冷启动、打开 Server、读取成员状态和刷新原设备状态；不会清除应用数据、修改凭据或提交配对码。当前状态是已连接设备时的恢复故事，不是首次扫码故事。

QR camera probing is a separate, stricter story:

```sh
npm run mobile:qr-probe -- \
  --adb /opt/homebrew/share/android-commandlinetools/platform-tools/adb \
  --serial emulator-5564 \
  --image /path/to/known-good-qr.png \
  --output verification/runs/v1-01-qr-camera
```

The probe uses an Android emulator `imagefile` camera input, records the input image hash, UI trees, screenshots and logcat, and reports success only after the app leaves the scan screen with the QR callback state. An open camera preview without a callback is `candidate-machine-partial`. This does not substitute for an optical scan on a physical device.

The current integrated candidate is Mobile commit `b6f0dee` (the local #2679 integration candidate): it includes `expo-camera` `57.0.6`, QR barcode settings and the `onBarcodeScanned` path. The current QR image-backed probe reaches the scan screen but has not observed the callback; this remains an evidence/runtime-input gap, not an unimplemented product path.

## 结果语义

- `machine-pass`：本次运行实际覆盖的确定性机器证据通过。
- `machine-partial`：有确定性证据，但该状态还包含未由本次机器门覆盖的模拟器、实体设备或外部运行环节。
- `candidate-machine-partial`：本次只形成候选机器结论，不修改正式需求状态。
- `ai-pending`：需要独立 AI 观察的语义、视觉或恢复判断尚未执行。
- `human-required`：需要首次使用或产品价值判断；不得由自动化冒充。

当前 gate 只验证 TypeScript 和 V1-01 Server connection host tests。它不会宣称相机、模拟器、实体手机、Desktop QR 显示、AI 或真人验收通过。后续会在同一 receipt 结构中增加 Android/ADB/Server readback 运行器，并保持机器、外部环境、AI、真人结果分开。

## 证据复用

每个 receipt 记录 `proofKey`，由源码、锁文件、ledger、runner、Git HEAD 和运行环境组成。只有 proof key 相同，才允许复用相同层级的机器证据；外部环境和人类体验永远不会因 host tests 通过而自动关闭。
