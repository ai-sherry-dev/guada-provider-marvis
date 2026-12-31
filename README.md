# provider-marvis

> **非官方插件。** Marvis 是腾讯的产品，本插件只是把它自己的模型网关接到 guada 上，
> **与腾讯无关**，也未获得腾讯的授权、认可或支持。
> **有封号风险 · 仅供学习参考 · 请勿用于商业用途。**

腾讯 Marvis（`yybadaccess.3g.qq.com`）的 guada 供应商包。

自带设备指纹签名能力，**不要求客户机安装 node、Python 或 Marvis 客户端**。

## 🚫 风险声明 · 使用前必读

> **⚠️ 使用本插件存在账号被封禁的风险，可能导致账号永久不可用。
> 请务必仅用小号测试，不要在主账号上使用。**

- **非官方**：Marvis 是腾讯的产品，本插件与腾讯无关，未获授权/认可/支持。Marvis 随时可能改协议或风控策略，改了就失效。
- **仅供学习参考**：仅供学习、研究与技术交流参考，请勿用于任何商业用途或生产环境。
- **封号风险自负**：自动化调用可能违反服务方使用条款，存在账号被限流、冻结或永久封禁的风险，**后果由使用者自行承担**。
- **建议用法**：优先使用小号/测试号；单号低频率使用，避免并发与批量调用。
- **作者免责**：Marvis 变更协议或风控导致插件失效、或账号受到处罚，作者不承担任何责任。
- **凭据安全**：登录态只存在本机（插件数据目录 + guada 设置），不会上传；但请自行保管设备与账号。
- **视为同意**：使用本插件即表示你已阅读并同意上述声明，并承诺自行遵守 Marvis 及其服务方的使用条款。如不同意，请立即停止使用并卸载。

## 为什么签名要放在独立二进制里

Marvis 的模型网关要求每个请求带一个 `uskey`（设备指纹），由官方 Beacon SDK 现签。
这个 SDK 依赖 `CFBundleGetMainBundle` 判断运行环境：

| 宿主 | mainBundle | Beacon 结果 |
|---|---|---|
| 纯 Node / Go 二进制 | `nil` | ✅ 正常签出 |
| Electron 进程 | `com.test.dmg`（Electron 伪造） | ❌ `CFArrayGetCount` 异常，qimei 恒空 |
| Electron + `--no-sandbox` | 同上 | ❌ 同样失败 |
| Electron `utilityProcess` | 仍在 Electron 内 | ❌ 同样失败 |

官方客户端自己也避开这一点：`beacon_napi.node`（Electron 内）只做事件上报，
真正签 uskey 的 `libbeacon_wrapper.dylib` 由**独立的 Python agent 进程**加载。

本插件照抄这个思路，但用 **Go 静态二进制**代替 Python —— 体积小、无运行时依赖。

## 架构

```
guada 后端 (Electron Node)
└─ provider-marvis
     ├─ index.js           注册 marvis 协议适配器
     ├─ src/adapter.js     请求组装 / SSE 解析 / 图片转 data URI
     ├─ src/signer-client.js
     ├─ macOS：spawn signer/bin/darwin-*/marvis-signer
     │    ├─ stdin/stdout JSONL 协议（零端口）
     │    └─ dlopen signer/lib/darwin-*/libbeacon_wrapper.dylib
     │         └─ qimei36 + uskey 现签
     └─ Windows：spawn <electron|node> src/signer-win.js
          ├─ 同样的 stdin/stdout JSONL 协议
          └─ require signer/lib/win32-x64/beacon_napi.node
               └─ qimei.dll（同目录，运行时动态加载）
```

macOS 必须把签名放在独立二进制里（Beacon 的 `CFBundleGetMainBundle` 在
Electron 内会异常）；Windows 没有这个问题，官方客户端本身就用
`beacon_napi.node` 在 Node/Electron 里签名，所以 Windows 直接复用该 addon。

## 插件自带的组件

```
signer/
├── bin/
│   └── darwin-arm64/marvis-signer      Go 二进制，我们自己的，随包分发（2.4 MB，已 strip）
└── lib/
    ├── darwin-arm64/                   签名库，**不随包分发**（运行时扫描本机 Marvis）
    └── win32-x64/                      Windows addon 本地放置（不入库）
```

**只有 macOS 的 Go 二进制随包**。签名库是腾讯的私有资产，公开仓库分发有版权
风险，所以**运行时从你本机的 Marvis 客户端定位**。

Windows 不走 Go 二进制：官方客户端本身就用 `beacon_napi.node` 在 Node/Electron
里签名，插件由 `src/signer-win.js`（随仓库分发）在独立 Node 子进程里 require
该 addon。`beacon_napi.node` 与同目录的 `qimei.dll` 同样**不入库**。

### 签名库的查找顺序

1. 环境变量 `MARVIS_BEACON_LIB=/path/to/libbeacon_wrapper.dylib`（Windows 指向 `beacon_napi.node`）
2. 插件目录 `signer/lib/<platform>/`（用户手动放置，或 Windows 构建脚本复制）
3. **自动扫描本机 Marvis 客户端**

macOS 的扫描方式：

- 固定路径：`/Applications/Marvis.app`、`~/Applications/Marvis.app`
- Spotlight：`mdfind 'kMDItemCFBundleIdentifier == "com.tencent.mac.marvis"'`
  （能覆盖改名或装在非标准目录的副本）

Windows 的扫描方式：

- 固定路径：`%LOCALAPPDATA%\Programs\Marvis`、`C:\Program Files\Marvis`、
  `D:\Program Files\Tencent\Marvis`
- 注册表：`HKCU\Software\Tencent\Marvis` 的 `InstallPath`
- 实际取 `Application/<版本>\win32-native\beacon_napi.node`；
  **必须同目录有 `qimei.dll`**，否则跳过该候选

### 找不到时会怎样

插件页（设置 → 腾讯 Marvis 登录）会显示红色「未找到」状态，并给出**完整的手工指引**：

```
【方式一】安装 Marvis 客户端（推荐）
  从 https://marvis.qq.com 下载并安装。插件会自动取库。

【方式二】手动放置
  macOS:
    cp "/Applications/Marvis.app/Contents/Resources/bin/libbeacon_wrapper.dylib" \
       "<插件目录>/signer/lib/darwin-arm64/"
    cp -R "/Applications/Marvis.app/Contents/Frameworks/BeaconAPI_Base.framework" \
       "<插件目录>/signer/lib/darwin-arm64/"
  Windows:
    把 win32-native\beacon_napi.node 和 qimei.dll 一起复制到
    "<插件目录>\signer\lib\win32-x64\"

【方式三】环境变量
  macOS:   MARVIS_BEACON_LIB=/path/to/libbeacon_wrapper.dylib
  Windows: MARVIS_BEACON_LIB=C:\path\to\win32-native\beacon_napi.node
```

放好之后点「重新扫描」即可，不用重启。

## 安装

```
# guada 插件页 → 安装插件
local:../plugins/provider-marvis
```

## 快速使用

1. **登录**：设置 → 腾讯 Marvis 登录 → 选择 QQ/微信 → 扫码授权 → 把浏览器地址栏的完整 URL 粘贴回来 → 完成登录。
2. **添加供应商**：设置 → 模型供应商 → 添加「腾讯 Marvis」；API Key 随便填（如 `sk-xxx`），插件只使用第 1 步的登录态。
3. **选择模型**：在会话里选择 `main-auto`、`deepseek-v4-pro-external`、`claude-sonnet-4-6` 等槽位模型即可对话。
4. **查看状态**：登录页会显示账户余额、本次启动统计，以及最近 20 次请求（上下文预估 / 首字 / 耗时 / 速率 / 请求时间）。
5. **签名库**：首次使用需本机安装 Marvis 客户端；插件会自动扫描，找不到时登录页会给出放置路径。Windows 需要 `beacon_napi.node` + `qimei.dll`。

## 凭据格式

`apiKey` 字段填以下任一格式：

**JSON（推荐）**
```json
{"openid":"oAN1i2...","access":"mv_3ME...","guid":"957d1a9e...","loginType":"2"}
```

**冒号分隔**
```
openid:access:guid:loginType
```

## 支持平台

| 平台 | 状态 | 说明 |
|---|---|---|
| macOS arm64 | ✅ 已验证 | Go 二进制 + dylib/framework |
| Windows x64 | ✅ 已验证（2026-12-04） | 官方 `beacon_napi.node` + `qimei.dll`，Node 子进程签名 |
| Linux | ❌ 官方无客户端 | |

> Windows 的 addon / DLL 含腾讯二进制，**不入库**；首次使用需在本机
> 运行 `node scripts/build-signer.js`，从已安装的官方客户端提取（见下文）。

## 构建

```bash
# 只编译 Go 二进制（库由运行时自动扫描本机 Marvis，默认不打包）
node scripts/build-signer.js

# 显式打包一份库（仅用于本地调试；正常运行不需要）
node scripts/build-signer.js --lib /path/to/libbeacon_wrapper.dylib
```

**macOS**：构建脚本会：

1. `go build -trimpath -ldflags="-s -w"` 出当前平台的二进制 → `signer/bin/<platform>/`
2. **只有给了 `--lib`** 才复制库并修正 rpath + 重签（`install_name_tool` 会破坏签名，
   不重签进程会被 SIGKILL，退出码 137）
3. 库不会被提交进仓库（`.gitignore` 已排除 `signer/lib/*/`）

指定 Beacon 库位置：

```bash
node scripts/build-signer.js --lib /path/to/libbeacon_wrapper.dylib
```

**Windows**：不编译 Go。脚本会自动搜索已安装的 Marvis 客户端
（`%ProgramFiles%\Tencent\Marvis\Application\<版本>\win32-native`、
`D:\Program Files\Tencent\Marvis\...` 等），把
`beacon_napi.node` 与 `qimei.dll` 复制到 `signer/lib/win32-x64/`，
并把客户端版本写入 `VERSION`（供 `clientVersion` 使用）。

```bat
:: 自动查找
node scripts\build-signer.js

:: 或手动指定 addon 路径（同目录必须带 qimei.dll）
node scripts\build-signer.js --addon "D:\Program Files\Tencent\Marvis\Application\1.60.3600.59\win32-native\beacon_napi.node"
```

Windows 只需要这两步之一，不需要装 Go。运行时：

- `SignerClient` 在 win32 下 spawn `src/signer-win.js`；
- 打包版 guada 的 `process.execPath` 是 Electron，会自动加
  `ELECTRON_RUN_AS_NODE=1` 以纯 Node 模式运行脚本；
- 客户端版本可用环境变量 `MARVIS_CLIENT_VERSION` 覆盖；
- 如果插件目录里没有 addon，但本机装了 Marvis 客户端，运行时会自动回退到
  `Application/<版本>/win32-native/beacon_napi.node`（同目录自带 qimei.dll），
  所以从 git 直接安装也能开箱即用（前提是客户端已安装）。

### Windows 已知坑

1. **只复制 `beacon_napi.node` 不够**：`init` 返回 0，但 `getQimei()` 恒为空。
   必须同时复制同目录的 `qimei.dll`（addon 运行时动态加载，不在 PE 导入表里）。
2. **不要在 init 前用 `readline` 接管 stdin**：实测会让 addon 的 qimei 异步
   初始化卡住。`src/signer-win.js` 改用手动 `data` 监听切行。
3. addon / DLL 含腾讯二进制，已被 `.gitignore` 排除，发布仓库时由使用者
   本地构建提取。

## 协议细节（实测）

### 请求体

```json
{
  "model": "deepseek-v4-pro-external",   // 必须是槽位名，真实模型名会 4130001
  "messages": [...],
  "stream": true,
  "chatModelId": "hunyuan_gpt_175B_0404",
  "supportFunctions": ["openAutoSearchSwitch", "autoInternetSearch"],
  "chatModelExtInfo": "{\"modelId\":\"hunyuan_gpt_175B_0404\",...}",
  "offsetOfHour": 8,
  "offsetOfMinute": 0
}
```

### 模型槽位

| 槽位名（发上游） | 真实模型（响应里） | 图片 |
|---|---|---|
| `main-auto` | deepseek-v4-1-flash-261017 | ✅ |
| `deepseek-v4-pro-external` | deepseek-v4-1-flash-261017 | ✅ |
| `hy3-preview-agent` | deepseek-v4-flash-ga-260731 | |
| `hy3-preview-agent-real` | hy3 | |
| `claude-sonnet-4-6` | claude-sonnet-4-6 | ✅ |
| `claude-opus-4-6` | claude-opus-4-6 | ✅ |
| `gpt-5.4` | gpt-5.4-2026-03-05 | ✅ |
| `hy-vision-2.0-instruct` | HY-Vision-2.0-Instruct | ✅ |

### 响应格式

`stream: true` 返回标准 OpenAI chunk：

```json
{"choices":[{"delta":{"reasoning_content":"思考...","content":"正文..."},"finish_reason":null}],"usage":{...}}
```

`usage` 在带 `finish_reason` 的那个事件里，与 `choices` 平级。

### 图片

**只接受** OpenAI 的 `image_url` + `data:` URI 内联：

| 形态 | 结果 |
|---|---|
| `{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}` | ✅ |
| 裸 base64 字符串 | ❌ |
| `http(s)://` URL | ❌ |
| Anthropic `{type:"image",source:{...}}` | ❌ |

适配器会自动把 guada 的 `file://` / `http(s)` / 裸 base64 / data URI 统一转成 data URI。
**不走 COS 上传**（网页版那套 `genUploadInfo` 流程不需要）。

### 不支持的能力

| 能力 | 结果 |
|---|---|
| gzip 请求体 | ❌ `4100400 非法请求`（实测） |
| HTTP/2 | ✅ 支持，但不压缩 body |

## 常见错误码

| 码 | 含义 | 处理 |
|---|---|---|
| `4100403` | 登录态过期 | 重新登录 |
| `4100404` | 风控拦截 | 换 uskey / 换出口 |
| `4130001` | 无效模型 id | `model` 必须是槽位名 |
| `4100400` | 非法请求 | 检查请求体格式（含 gzip 误用） |
| `5104002` | 上游 RPC 故障 | Marvis 服务端问题，重试或换时段 |

## 许可

MIT

## 登录（插件自带 UI）

插件在 guada 左导航注册了「腾讯 Marvis」页面，**不需要碰供应商编辑页**。

### 流程

```
左导航「腾讯 Marvis」
  → 点「QQ 登录」/「微信登录」
  → 系统浏览器自动打开腾讯授权页（不需要 Playwright）
  → 扫码授权
  → 浏览器跳到 yybadaccess.3g.qq.com/...?code=XXX
     （页面显示 -109 是正常的，见下方说明）
  → 复制地址栏完整 URL，粘回插件页
  → 点「完成登录」
  → 状态变「已登录」，自动保存凭据
```

之后在「设置 → 模型供应商」添加腾讯 Marvis 时，**API Key 可以留空** —— 插件会使用已登录的凭据。

### 为什么授权后浏览器显示 -109

服务端的参数检查要求请求头带 `Ual-Access-Guid`。浏览器直接访问回调地址时不会带这个头，
所以返回 `-109 RC_PARAMS_INVALID`。

但 `-109` 发生在 code 校验**之前**，所以 code 没有被消费。插件随后用 Node 带上 guid
重新请求，就能正常换取 token。

（这也是 magpie 用 CDP 拦截回调、不让浏览器真正访问的原因。我们采用「让浏览器访问 + 手动粘贴」
的简化方案，效果一样，但不需要浏览器自动化。）

### RPC 方法

| 方法 | 说明 |
|---|---|
| `marvis_login_start({loginType})` | 生成授权 URL 并用系统浏览器打开 |
| `marvis_login_submit({callbackUrl})` | 换取 token 并保存 |
| `marvis_login_status()` | 查询登录状态、剩余有效期 |
| `marvis_refresh()` | 手动续期 |
| `marvis_logout()` | 清除登录态 |

### 凭据存储

两处冗余，任一可用：

1. 插件设置 `plugin:provider-marvis` 的 `credentials` 键（通过 `ctx.storage.setValue`）
2. 插件数据目录下的 `creds.json`（权限 0600；旧版放在安装目录的会自动迁移）

token 临近过期（< 5 分钟）时，适配器会自动用 refresh token 续期并回写。
