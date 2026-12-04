/**
 * signer-client：管理 marvis-signer 独立二进制子进程。
 *
 * 为什么是独立二进制而不是 Node addon 或 fork node：
 *   Beacon SDK 靠 CFBundleGetMainBundle 判断运行环境。在 Electron 进程里
 *   mainBundle 是 Electron 伪造的（bundleID=com.test.dmg），Beacon 内部
 *   CFArrayGetCount 异常，qimei 恒为空 —— 加了 --no-sandbox 也一样。
 *   官方客户端同样避开这点，把签名放在独立进程里。
 *
 *   独立二进制（bundleID=nil）+ 自带的 dylib/framework，
 *   在 Electron 下 spawn 出来签名完全正常，且不要求用户机器有 node / Python。
 *
 * 通信：stdin/stdout，一行一个 JSON（JSONL）。零 TCP 端口。
 */
'use strict';

const { spawn } = require('child_process');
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

class SignerClient {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.join(__dirname, '..', 'signer');
    this.timeout = opts.timeout || DEFAULT_TIMEOUT;
    this.binPath = opts.binPath || null;
    this.libPath = opts.libPath || null;
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.crashes = 0;
    this.lastError = null;
    this.inited = false;
  }

  /** 解析二进制与动态库路径（都内置在插件里，不依赖客户端安装） */
  resolvePaths() {
    /* 一律转绝对路径：spawn 时的 cwd 不一定是插件目录 */
    if (!this.binPath) {
      const dir = path.join(this.rootDir, 'bin', platformDir());
      this.binPath = path.resolve(dir, binName());
    }
    if (!this.libPath) {
      this.libPath = path.resolve(this.rootDir, 'lib', platformDir(), this.libFileName());
    }
    return { bin: this.binPath, lib: this.libPath };
  }

  libFileName() {
    if (process.platform === 'win32') return 'beacon_wrapper.dll';
    if (process.platform === 'linux') return 'libbeacon_wrapper.so';
    return 'libbeacon_wrapper.dylib';
  }

  _spawn() {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;

    const { bin, lib } = this.resolvePaths();
    if (!fs.existsSync(bin)) {
      throw new Error(
        `找不到 signer 二进制: ${bin}\n` +
          `当前平台 ${platformDir()}。请确认插件包里 signer/bin/${platformDir()}/ 存在。`,
      );
    }
    if (!fs.existsSync(lib)) {
      throw new Error(
        `找不到 Beacon 动态库: ${lib}\n` +
          `请确认插件包里 signer/lib/${platformDir()}/ 存在。`,
      );
    }
    /* macOS 上 executables 需要可执行位；npm 打包有时会丢 */
    try {
      if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
    } catch {}

    const child = spawn(bin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MARVIS_SIGNER_LIB: lib },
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
    const { lib } = this.resolvePaths();
    const r = await this._call('init', { lib, appKey, appVersion }, 60_000);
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
    };
  }
}

module.exports = { SignerClient, platformDir, binName };
