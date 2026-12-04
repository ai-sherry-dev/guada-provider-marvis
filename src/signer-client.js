/**
 * signer-client：管理 marvis-signer 独立二进制子进程。
 *
 * 为什么是独立二进制而不是 Node addon 或 fork node：
 *   Beacon SDK 靠 CFBundleGetMainBundle 判断运行环境。在 Electron 进程里
 *   mainBundle 是 Electron 伪造的（bundleID=com.test.dmg），Beacon 内部
 *   CFArrayGetCount 异常，qimei 恒为空 —— 加了 --no-sandbox 也一样。
 *   官方客户端同样避开这点，把签名放在独立进程里。
 *
 *   独立二进制（bundleID=nil）+ 用户本机 Marvis 的 dylib/framework，
 *   在 Electron 下 spawn 出来签名完全正常，且不要求用户机器有 node / Python。
 *
 * ⚠ 签名库**不随插件分发**（那是腾讯的私有资产，公开仓库分发有版权风险）。
 *   运行时按以下顺序定位：
 *     1. 环境变量 MARVIS_BEACON_LIB（显式指定，最高优先）
 *     2. 插件内 signer/lib/<platform>/（用户手动放置）
 *     3. 本机 Marvis 客户端的已知安装位置（自动扫描）
 *   找不到时给出可操作的手工指引，而不是崩一个 ENOENT。
 *
 * 通信：stdin/stdout，一行一个 JSON（JSONL）。零 TCP 端口。
 */
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_TIMEOUT = 30_000;

/** 平台 → 内置二进制目录名 */
function platformDir() {
  const p = process.platform;
  const a = process.arch;
  if (p === 'darwin') return `darwin-${a}`; // darwin-arm64 / darwin-x64
  if (p === 'win32') return `win32-${a}`; // win32-x64
  if (p === 'linux') return `linux-${a}`;
  return `${p}-${a}`;
}

function binName() {
  return process.platform === 'win32' ? 'marvis-signer.exe' : 'marvis-signer';
}

/* ---------------------------- Marvis 客户端扫描 ---------------------------- */

/**
 * macOS 上 Marvis.app 的候选位置。
 *
 * 用 mdfind（Spotlight）动态找一遍，再叠加常见固定路径 —— 用户可能装在
 * 非标准目录，或改名后的副本（但 bundle id 不变，mdfind 能命中）。
 */
function macMarvisApps() {
  const out = new Set();
  const fixed = [
    '/Applications/Marvis.app',
    path.join(os.homedir(), 'Applications/Marvis.app'),
    '/Applications/腾讯马维斯.app',
  ];
  for (const p of fixed) out.add(p);

  /* Spotlight：按 bundle id 找，能覆盖改名/非标准路径 */
  try {
    const r = execFileSync(
      'mdfind',
      ['kMDItemCFBundleIdentifier == "com.tencent.mac.marvis"'],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    for (const line of r.split('\n')) {
      const t = line.trim();
      if (t.endsWith('.app')) out.add(t);
    }
  } catch {
    /* mdfind 不可用（禁用了 Spotlight 等）—— 固定路径兜底 */
  }
  return [...out];
}

/** Windows 上 Marvis 的候选安装目录 */
function winMarvisDirs() {
  const out = new Set();
  const bases = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.LOCALAPPDATA,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ].filter(Boolean);

  for (const b of bases) {
    out.add(path.join(b, 'Marvis'));
    out.add(path.join(b, '腾讯马维斯'));
  }

  /* 注册表读一次安装路径（比全盘扫快得多） */
  try {
    const r = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Tencent\\Marvis', '/v', 'InstallPath'],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    const m = r.match(/InstallPath\s+REG_\w+\s+(.+)/i);
    if (m) out.add(m[1].trim());
  } catch {}
  return [...out];
}

/**
 * 扫描本机的签名库。返回 { lib, framework, source } 或 null。
 *
 * macOS 需要两个文件：
 *   libbeacon_wrapper.dylib               （在 Contents/Resources/bin/）
 *   BeaconAPI_Base.framework              （在 Contents/Frameworks/）
 * Windows 需要 beacon_wrapper.dll 及其同目录兄弟 dll。
 */
function scanMarvisLibraries() {
  if (process.platform === 'darwin') {
    for (const app of macMarvisApps()) {
      const lib = path.join(app, 'Contents', 'Resources', 'bin', 'libbeacon_wrapper.dylib');
      const fw = path.join(app, 'Contents', 'Frameworks', 'BeaconAPI_Base.framework');
      if (fs.existsSync(lib)) {
        return { lib, framework: fs.existsSync(fw) ? fw : null, source: app };
      }
    }
    return null;
  }

  if (process.platform === 'win32') {
    for (const dir of winMarvisDirs()) {
      const lib = path.join(dir, 'beacon_wrapper.dll');
      if (fs.existsSync(lib)) {
        return { lib, framework: null, source: dir };
      }
    }
    return null;
  }

  return null;
}

/* ---------------------------- 手工放置指引 ---------------------------- */

function manualGuide() {
  if (process.platform === 'darwin') {
    return [
      '未找到 Marvis 的签名库。二选一：',
      '',
      '【方式一】安装 Marvis 客户端（推荐）',
      '  从 https://marvis.qq.com 下载 macOS 版并安装到「应用程序」。',
      '  插件会自动从 /Applications/Marvis.app 取库，无需其它操作。',
      '',
      '【方式二】手动放置（已装 Marvis 但插件没扫到）',
      '  把下面两个东西复制到插件目录：',
      '    源: /Applications/Marvis.app/Contents/Resources/bin/libbeacon_wrapper.dylib',
      '    目标: <插件目录>/signer/lib/' + platformDir() + '/libbeacon_wrapper.dylib',
      '',
      '    源: /Applications/Marvis.app/Contents/Frameworks/BeaconAPI_Base.framework',
      '    目标: <插件目录>/signer/lib/' + platformDir() + '/BeaconAPI_Base.framework',
      '',
      '  命令行：',
      '    mkdir -p "' + path.join('<插件目录>', 'signer', 'lib', platformDir()) + '"',
      '    cp "/Applications/Marvis.app/Contents/Resources/bin/libbeacon_wrapper.dylib" \\',
      '       "<插件目录>/signer/lib/' + platformDir() + '/"',
      '    cp -R "/Applications/Marvis.app/Contents/Frameworks/BeaconAPI_Base.framework" \\',
      '       "<插件目录>/signer/lib/' + platformDir() + '/"',
      '',
      '【方式三】用环境变量指定（自定义安装路径）',
      '  MARVIS_BEACON_LIB=/path/to/libbeacon_wrapper.dylib',
      '',
      '  然后重启 guada。',
    ].join('\n');
  }

  if (process.platform === 'win32') {
    return [
      '未找到 Marvis 的签名库。二选一：',
      '',
      '【方式一】安装 Marvis 客户端（推荐）',
      '  从 https://marvis.qq.com 下载 Windows 版并安装。',
      '  插件会自动从安装目录取库。',
      '',
      '【方式二】手动放置',
      '  把 Marvis 安装目录下的 beacon_wrapper.dll（以及同目录的',
      '  qimei.dll / beacon_sdk.dll）复制到：',
      '    <插件目录>\\signer\\lib\\' + platformDir() + '\\',
      '',
      '【方式三】用环境变量指定',
      '  MARVIS_BEACON_LIB=C:\\path\\to\\beacon_wrapper.dll',
    ].join('\n');
  }

  return '当前平台（' + process.platform + '）没有官方 Marvis 客户端，无法提供签名库。';
}

/**
 * 给定 dylib 路径，推断 BeaconAPI_Base.framework 的位置（macOS）。
 *
 * 两种常见布局：
 *   A. 官方 app：<app>/Contents/Resources/bin/libbeacon_wrapper.dylib
 *                <app>/Contents/Frameworks/BeaconAPI_Base.framework
 *   B. 手动放置：<dir>/libbeacon_wrapper.dylib
 *                <dir>/BeaconAPI_Base.framework
 *
 * 找不到返回 null。
 */
function guessFramework(dylibPath) {
  if (process.platform !== 'darwin') return null;
  const dir = path.dirname(dylibPath);

  const candidates = [
    /* B：同级 */
    path.join(dir, 'BeaconAPI_Base.framework'),
    /* A：Resources/bin → Contents/Frameworks */
    path.join(dir, '..', '..', 'Frameworks', 'BeaconAPI_Base.framework'),
    /* 再上一级兜底 */
    path.join(dir, '..', 'BeaconAPI_Base.framework'),
  ];
  for (const c of candidates) {
    try {
      const p = path.resolve(c);
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

class SignerClient {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.join(__dirname, '..', 'signer');
    this.timeout = opts.timeout || DEFAULT_TIMEOUT;
    this.binPath = opts.binPath || null;
    this.libPath = opts.libPath || null;
    this.libSource = null;
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.crashes = 0;
    this.lastError = null;
    this.inited = false;
  }

  /** 二进制路径：只在插件目录里（Go 二进制是我们自己的，随包分发没问题） */
  resolveBin() {
    if (!this.binPath) {
      const dir = path.join(this.rootDir, 'bin', platformDir());
      this.binPath = path.resolve(dir, binName());
    }
    return this.binPath;
  }

  libFileName() {
    if (process.platform === 'win32') return 'beacon_wrapper.dll';
    if (process.platform === 'linux') return 'libbeacon_wrapper.so';
    return 'libbeacon_wrapper.dylib';
  }

  /**
   * 定位签名库：环境变量 → 插件内 → 扫描本机 Marvis 客户端。
   *
   * 返回 { lib, framework, source }；找不到返回 null（调用方给手工指引）。
   */
  resolveLib() {
    if (this.libPath) {
      /* 显式传入（构造参数）：仍要推断 framework，否则 macOS 上 dylib 加载会失败 */
      return {
        lib: this.libPath,
        framework: this.libFramework || guessFramework(this.libPath),
        source: this.libSource || 'explicit',
      };
    }

    /* 1. 环境变量 */
    const env = String(process.env.MARVIS_BEACON_LIB || '').trim();
    if (env && fs.existsSync(env)) {
      this.libPath = path.resolve(env);
      this.libSource = 'env';
      return { lib: this.libPath, framework: guessFramework(this.libPath), source: 'env' };
    }

    /* 2. 插件目录（用户手动放） */
    const local = path.resolve(this.rootDir, 'lib', platformDir(), this.libFileName());
    if (fs.existsSync(local)) {
      this.libPath = local;
      this.libSource = 'plugin';
      return { lib: local, framework: guessFramework(local), source: 'plugin' };
    }

    /* 3. 扫描本机 Marvis 客户端 */
    const found = scanMarvisLibraries();
    if (found) {
      this.libPath = found.lib;
      this.libSource = 'marvis-app';
      return found;
    }

    return null;
  }

  /** 供 UI / 报错使用的诊断信息 */
  diagnostics() {
    const bin = this.resolveBin();
    let lib = null;
    try {
      lib = this.resolveLib();
    } catch {}
    return {
      platform: platformDir(),
      bin,
      binExists: fs.existsSync(bin),
      lib: lib ? lib.lib : null,
      libSource: lib ? lib.source : null,
      framework: lib ? lib.framework : null,
      searched: {
        env: String(process.env.MARVIS_BEACON_LIB || '') || null,
        pluginDir: path.resolve(this.rootDir, 'lib', platformDir()),
        marvisApps: process.platform === 'darwin' ? macMarvisApps() : winMarvisDirs(),
      },
      guide: lib ? null : manualGuide(),
    };
  }

  _spawn() {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;

    const bin = this.resolveBin();
    if (!fs.existsSync(bin)) {
      throw new Error(
        `找不到 signer 二进制: ${bin}\n` +
          `当前平台 ${platformDir()}。请确认插件包里 signer/bin/${platformDir()}/ 存在。`,
      );
    }

    const libInfo = this.resolveLib();
    if (!libInfo) {
      const err = new Error('找不到 Marvis 签名库\n\n' + manualGuide());
      err.code = 'LIB_NOT_FOUND';
      err.guide = manualGuide();
      err.diagnostics = this.diagnostics();
      throw err;
    }
    const lib = libInfo.lib;

    /* macOS 上 executables 需要可执行位；npm 打包有时会丢 */
    try {
      if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
    } catch {}

    const childEnv = { ...process.env, MARVIS_SIGNER_LIB: lib };
    /*
     * macOS：dylib 依赖 @rpath 找 BeaconAPI_Base.framework。
     * 库在用户本机（不在插件目录）时 rpath 可能对不上，这里显式补上
     * DYLD_FRAMEWORK_PATH，让 dyld 在 framework 所在目录找。
     */
    if (libInfo.framework) {
      const fwParent = path.dirname(libInfo.framework);
      childEnv.DYLD_FRAMEWORK_PATH = childEnv.DYLD_FRAMEWORK_PATH
        ? `${fwParent}:${childEnv.DYLD_FRAMEWORK_PATH}`
        : fwParent;
    }

    const child = spawn(bin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else {
          this.lastError = msg.error;
          p.reject(new Error(msg.error || 'signer error'));
        }
      }
    });

    child.stderr.on('data', () => {
      /* Beacon 的调试日志走 stderr，这里吞掉；排障时改 stdio 为 inherit */
    });

    child.on('exit', (code, signal) => {
      this.child = null;
      this.inited = false;
      this.crashes += 1;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`signer exited (code=${code} signal=${signal})`));
      }
      this.pending.clear();
    });

    child.on('error', (err) => {
      this.lastError = String(err && err.message);
    });

    this.child = child;
    return child;
  }

  _call(method, params, timeout = this.timeout) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this._spawn();
      } catch (e) {
        reject(e);
        return;
      }
      const id = `r${++this.seq}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`signer ${method} 超时 (${timeout}ms)`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`signer 写入失败: ${e && e.message}`));
      }
    });
  }

  /** 初始化 Beacon。返回 { rc } */
  async init(appKey, appVersion) {
    const info = this.resolveLib();
    if (!info) {
      const err = new Error('找不到 Marvis 签名库\n\n' + manualGuide());
      err.code = 'LIB_NOT_FOUND';
      err.guide = manualGuide();
      err.diagnostics = this.diagnostics();
      throw err;
    }
    const r = await this._call('init', { lib: info.lib, appKey, appVersion }, 60_000);
    this.inited = true;
    return r;
  }

  /** 轮询直到 qimei 就绪 */
  waitQimei(timeoutMs = 20_000) {
    return this._call('waitQimei', { timeoutMs }, timeoutMs + 10_000);
  }

  qimei() {
    return this._call('qimei', {}, 10_000).catch(() => '');
  }

  uskey(businessId, busInfo) {
    return this._call('uskey', { businessId, busInfo });
  }

  shutdown() {
    if (!this.child) return;
    try {
      this.child.stdin.write(JSON.stringify({ id: 'bye', method: 'shutdown', params: {} }) + '\n');
    } catch {}
    try {
      this.child.kill();
    } catch {}
    this.child = null;
    this.inited = false;
  }

  status() {
    return {
      pid: this.child ? this.child.pid : null,
      inited: this.inited,
      crashes: this.crashes,
      pending: this.pending.size,
      lastError: this.lastError,
      bin: this.binPath,
      lib: this.libPath,
      libSource: this.libSource,
    };
  }
}

module.exports = { SignerClient, platformDir, binName };
