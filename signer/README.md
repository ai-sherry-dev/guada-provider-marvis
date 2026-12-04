# signer 组件

本目录的二进制 / 动态库随插件分发，客户机无需安装 Marvis 客户端。

```
macOS / Linux：
  bin/<platform>/marvis-signer       Go 二进制（stdin/stdout JSONL）
  lib/<platform>/libbeacon_wrapper   Beacon SDK 动态库
  lib/<platform>/BeaconAPI_Base.*    macOS framework（dylib 依赖）

Windows x64：
  src/signer-win.js                  Node 版签名服务（JSONL 协议，随仓库分发）
  lib/win32-x64/beacon_napi.node     官方 NAPI 插件（从客户端提取，不入库）
  lib/win32-x64/qimei.dll            addon 运行时动态加载的依赖（不入库）
  lib/win32-x64/VERSION              构建时写入的客户端版本（不入库）
```

## 构建

```bash
node scripts/build-signer.js
```

- **macOS**：编译 Go 二进制，复制 dylib/framework，修正 rpath 并重签。
- **Windows**：不编译 Go。脚本自动在已安装的 Marvis 客户端里查找
  `Application/<版本>/win32-native/beacon_napi.node`，连同 `qimei.dll`
  一起复制到 `lib/win32-x64/`，并把版本号写入 `VERSION`。

手动指定 addon 路径：

```bat
node scripts\build-signer.js --addon "D:\Program Files\Tencent\Marvis\Application\1.60.3600.59\win32-native\beacon_napi.node"
```

## Windows 为什么不用 Go

macOS 上 Beacon SDK 依赖 `CFBundleGetMainBundle`，Electron 进程里会异常，
所以必须放在独立二进制里。Windows 没有这个问题，官方客户端本身就是在
Node/Electron 里 `require("beacon_napi.node")` 签名；因此 Windows 直接复用
同一个官方 addon，由一个 Node 脚本实现与 Go 版一致的 JSONL 协议：

```
guada 后端 (Electron Node)
└─ provider-marvis
     └─ spawn <electron|node> src/signer-win.js
          └─ require signer/lib/win32-x64/beacon_napi.node
               └─ qimei.dll（同目录，运行时动态加载）
```

打包版 guada 的 `process.execPath` 是 Electron 可执行文件，`SignerClient`
会自动加 `ELECTRON_RUN_AS_NODE=1` 让子进程以纯 Node 模式运行脚本。

## 已知坑

1. **只复制 `beacon_napi.node` 不够**：`init` 会返回 0，但 `getQimei()` 永远为空。
   必须把同目录的 `qimei.dll` 一起复制。`scripts/build-signer.js` 已自动处理。
2. **不要用 `readline` 提前接管 stdin**：实测在 `init` 之前挂
   `readline.createInterface({input: process.stdin})` 会让 addon 的 qimei
   异步初始化卡住（恒为 null）。`src/signer-win.js` 用手动 `data` 监听切行。
3. 两个文件都含腾讯二进制，体积约 4.5 MB，已被 `.gitignore` 排除；
   发布仓库时由使用者本地运行构建脚本从官方客户端提取。
