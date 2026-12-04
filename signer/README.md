# signer 组件

本目录的二进制与动态库随插件分发，客户机无需任何运行时。

```
bin/<platform>/marvis-signer       Go 二进制（stdin/stdout JSONL）
lib/<platform>/libbeacon_wrapper   Beacon SDK 动态库
lib/<platform>/BeaconAPI_Base.*    macOS framework（dylib 依赖）
```

用 `node scripts/build-signer.js` 生成。

## Windows 构建

需要从 Windows 版 Marvis 客户端提取以下文件：

```
beacon_wrapper.dll
beacon_napi.node       （可选，仅事件上报用）
qimei.dll
beacon_sdk.dll
```

放到 `lib/win32-x64/`，然后在 Windows 上跑：

```
set GO_BIN=go
node scripts\build-signer.js --lib lib\win32-x64\beacon_wrapper.dll
```
