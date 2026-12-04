/**
 * Windows 版 marvis-signer（Node 实现，替代 Go 二进制）
 *
 * 背景：
 *   macOS 上 Beacon SDK 依赖 CFBundleGetMainBundle，必须放在独立二进制里；
 *   Windows 没有这个问题，官方客户端本身就用 `beacon_napi.node`（NAPI 插件）
 *   在 Node / Electron 里签名。本文件复用同一个官方插件，实现与
 *   `signer-go/main.go` 完全一致的 stdin/stdout JSONL 协议，
 *   这样 `SignerClient` 不需要区分平台。
 *
 * 依赖：
 *   signer/lib/win32-x64/beacon_napi.node
 *   该文件从官方 Windows 客户端提取，体积较大且含腾讯二进制，
 *   已被 .gitignore 排除，不随仓库分发（见 README「Windows」一节）。
 *
 * 协议：
 *   {"id":1,"method":"init","params":{"appKey":"...","appVersion":"..."}}
 *   {"id":2,"method":"qimei"}
 *   {"id":3,"method":"waitQimei","params":{"timeoutMs":20000}}
 *   {"id":4,"method":"uskey","params":{"businessId":"marvis_client","busInfo":"..."}}
 *   {"id":5,"method":"ping"}
 *   {"id":6,"method":"shutdown"}
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_ADDON = path.join(__dirname, '..', 'signer', 'lib', 'win32-x64', 'beacon_napi.node');

let addon = null;
let inited = false;

const DEBUG = process.env.MARVIS_SIGNER_DEBUG === '1';
function dbg(...args) {
  if (DEBUG) process.stderr.write(`[signer-win] ${args.join(' ')}\n`);
}

function addonPath() {
  return process.env.MARVIS_SIGNER_LIB || DEFAULT_ADDON;
}

function loadAddon() {
  if (addon) return addon;
  const p = addonPath();
  if (!fs.existsSync(p)) {
    throw new Error(`找不到 Beacon NAPI 插件: ${p}`);
  }
  // addon 运行时动态加载同目录的 qimei.dll；缺了会 init 成功但 qimei 恒为空。
  if (process.platform === 'win32') {
    const qimei = path.join(path.dirname(p), 'qimei.dll');
    if (!fs.existsSync(qimei)) {
      throw new Error(
        `缺少 qimei.dll（应与 beacon_napi.node 同目录）: ${qimei}\n` +
          `请运行 node scripts/build-signer.js 重新提取，或用 --addon 指向客户端 win32-native 目录。`,
      );
    }
  }
  addon = require(p);
  return addon;
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asText(v) {
  if (v === null || v === undefined) return '';
  return String(v);
}

async function waitQimei(timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs || 20000);
  let polls = 0;
  while (Date.now() <= deadline) {
    const q = asText(addon.getQimei());
    if (polls < 5) dbg('qimei poll', String(polls + 1), JSON.stringify(q));
    polls += 1;
    if (q) return q;
    await sleep(100);
  }
  throw new Error(`qimei 在 ${timeoutMs}ms 内未就绪`);
}

async function handle(req) {
  const method = req && req.method;
  const id = req && req.id;
  const params = (req && req.params) || {};

  if (method === 'ping') {
    return { id, ok: true, result: { pid: process.pid, inited } };
  }

  if (method === 'init') {
    try {
      loadAddon();
      dbg('init addon=', addonPath(), 'cwd=', process.cwd(), 'argv0=', process.argv[0]);
      const appKey = String(params.appKey || '');
      const appVersion = String(params.appVersion || '');
      if (!appKey) throw new Error('appKey 为空');
      // 官方插件返回 0 表示成功；重复 init 直接复用已初始化状态。
      const rc = inited ? 0 : addon.init({ appKey, appVersion });
      inited = true;
      dbg('init rc=', String(rc));
      return { id, ok: true, result: { rc: Number(rc) || 0 } };
    } catch (e) {
      return { id, ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (method === 'qimei') {
    if (!inited) return { id, ok: false, error: '未 init' };
    try {
      return { id, ok: true, result: asText(addon.getQimei()) };
    } catch (e) {
      return { id, ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (method === 'waitQimei') {
    if (!inited) return { id, ok: false, error: '未 init' };
    try {
      return { id, ok: true, result: await waitQimei(Number(params.timeoutMs) || 20000) };
    } catch (e) {
      return { id, ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (method === 'uskey') {
    if (!inited) return { id, ok: false, error: '未 init' };
    try {
      const businessId = String(params.businessId || 'marvis_client');
      const busInfo = String(params.busInfo || '');
      const u = asText(addon.getUskey(businessId, busInfo));
      if (!u) throw new Error('uskey 为空（Beacon 未就绪或 bus_info 无效）');
      return { id, ok: true, result: u };
    } catch (e) {
      return { id, ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  if (method === 'shutdown') {
    try {
      if (addon && inited) addon.shutdown();
    } catch {
      /* 忽略关闭异常 */
    }
    return { id, ok: true };
  }

  return { id, ok: false, error: `unknown method: ${method}` };
}

function main() {
  /**
   * 用最小的 stdin 数据监听，而不是 readline。
   *
   * 实测：`readline.createInterface({input: process.stdin})` 在 init 之前
   * 挂上时，官方 addon 的 qimei 异步初始化会被卡住（getQimei 永远返回 null）；
   * 换成 `process.stdin.on('data')` 手动切行就正常。原因未深究，
   * 推测与 readline 常驻的异步 read 请求有关。
   */
  process.stdin.setEncoding('utf8');
  let buf = '';

  // 启动即报到，主进程据此判断签名进程可用（与 Go 版一致）。
  send({ id: 'boot', ok: true, result: { pid: process.pid } });

  let queue = Promise.resolve();
  const enqueue = (line) => {
    queue = queue.then(() => processLine(line)).catch((e) => {
      send({ id: '?', ok: false, error: e && e.message ? e.message : String(e) });
    });
  };

  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) enqueue(line);
    }
  });

  async function processLine(line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch (e) {
      send({ id: '?', ok: false, error: `bad json: ${e.message}` });
      return;
    }

    const res = await handle(req);
    if (req.method === 'shutdown') {
      // 等 stdout 真正 flush 再退出，避免父进程收不到最后一条响应。
      process.stdout.write(JSON.stringify(res) + '\n', () => process.exit(0));
      return;
    }
    send(res);
  }
}

main();
