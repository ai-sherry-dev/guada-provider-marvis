/**
 * 腾讯 Marvis 协议适配器
 *
 * 上游：https://yybadaccess.3g.qq.com/v1/chat/completions（OpenAI 兼容形状）
 *
 * 与普通 OpenAI 兼容供应商的差异（全部实测得来）：
 *   1. 请求体 `model` 必须是**槽位名**（main-auto / deepseek-v4-pro-external …），
 *      填真实模型名会得到 4130001 无效模型id。
 *   2. 必须带 `Ual-Access-MarvisExt` 头，其中 uskey 由官方 Beacon SDK
 *      按请求上下文现签（conv/resp/scene/model/nonce/openid 六元组）。
 *      uskey 绑上下文，改任一字段就失效，所以每请求重签。
 *   3. 请求头必须带 `AsyncOpenAI/Python 2.32.0` 的 UA，换浏览器 UA 会被
 *      4100404 风控拦。
 *   4. 响应是 SSE，事件体是 `{"type":"text","msg":...}` /
 *      `{"type":"think","content":...}` / `{"type":"meta","stopReason":...}`。
 *   5. 上游明确不支持 gzip 请求体（实测 4100400 非法请求）。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const login = require('./login');

/* ============================ 常量 ============================ */

const CHAT_URL = 'https://yybadaccess.3g.qq.com/v1/chat/completions';
const CLIENT_UA = 'AsyncOpenAI/Python 2.32.0';
const BUSINESS_ID = 'marvis_client';
const DEFAULT_AGENT_TAG = 'main';
const DEFAULT_SCENE = 'agent_chat';

/** 各平台 Beacon 库的 appKey（来自官方客户端 resources/.env） */
const APP_KEY = {
  darwin: '0MAC06Y3ZMNM1MH4',
  win32: '0WIN06Y06DKV1IUQ',
  linux: '0MAC06Y3ZMNM1MH4',
};

/** 槽位表：发上游的 model 用 Slot，展示给用户的是 Display */
const SLOTS = [
  { slot: 'main-auto', display: 'deepseek-v4-1-flash-261017', vision: true, reasoning: true, tools: true },
  { slot: 'deepseek-v4-pro-external', display: 'deepseek-v4-1-flash-261017', vision: true, reasoning: true, tools: true },
  { slot: 'hy3-preview-agent', display: 'deepseek-v4-flash-ga-260731', vision: false, reasoning: true, tools: true },
  { slot: 'hy3-preview-agent-real', display: 'hy3', vision: false, reasoning: true, tools: true },
  { slot: 'claude-sonnet-4-6', display: 'claude-sonnet-4-6', vision: true, reasoning: true, tools: true },
  { slot: 'claude-opus-4-6', display: 'claude-opus-4-6', vision: true, reasoning: true, tools: true },
  { slot: 'gpt-5.4', display: 'gpt-5.4-2026-03-05', vision: true, reasoning: true, tools: true },
  { slot: 'hy-vision-2.0-instruct', display: 'HY-Vision-2.0-instruct', vision: true, reasoning: false, tools: false },
];

const SLOT_BY_ANY = new Map();
for (const s of SLOTS) {
  SLOT_BY_ANY.set(s.slot, s);
  SLOT_BY_ANY.set(s.display, s);
}

/* ============================ 工具函数 ============================ */

function canonSlot(model) {
  const hit = SLOT_BY_ANY.get(String(model || '').trim());
  return hit ? hit.slot : String(model || '').trim();
}

/** bus_info：顺序必须与官方客户端 build_bus_info 一致（实测：换顺序不报错，但保持一致更稳） */
function buildBusInfo({ agentTag, convId, respId, scene, model, nonce, openid }) {
  const parts = [];
  if (agentTag) parts.push(`marvisAgentTag=${agentTag}`);
  if (convId) parts.push(`marvisConversationID=${convId}`);
  if (respId) parts.push(`marvisResponseID=${respId}`);
  if (scene) parts.push(`marvisScene=${scene}`);
  if (model) parts.push(`model=${model}`);
  if (nonce) parts.push(`nonce=${nonce}`);
  if (openid) parts.push(`originOpenID=${openid}`);
  return parts.join('&');
}

/** MarvisExt：字段顺序以官方 MarvisExtInfo.to_header_json 为准 */
function buildMarvisExt({ qimei, guid, uskey, nonce, clientVersion }) {
  const ext = {};
  if (qimei) {
    ext.qimei36 = qimei;
    ext.clientQimei36 = qimei;
  }
  if (guid) ext.guid = guid;
  if (uskey) ext.uskey = uskey;
  if (nonce) ext.nonce = nonce;
  ext.reqScene = 1;
  ext.taskType = 'user';
  if (clientVersion) ext.clientVersion = clientVersion;
  ext.clientPlatform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
  ext.clientPlatformVersion = require('os').release();
  ext.isIoa = false;
  return ext;
}

/**
 * 把三层 Message[] 拍平成上游要的 messages。
 *
 * Marvis 上游是 OpenAI chat 形状，但实测它对 `tool` 角色的处理有兼容问题
 * （部分组合触发 5104002 RPC 错），所以这里把工具结果折叠进 user 文本，
 * 避免依赖上游的 tool 分支。
 */
function flattenMessages(systemText, messages) {
  const out = [];
  if (systemText && String(systemText).trim()) {
    out.push({ role: 'system', content: String(systemText) });
  }

  for (const msg of messages || []) {
    const role = msg && msg.role;
    const blocks = Array.isArray(msg && msg.content) ? msg.content : [];

    const textParts = [];
    const images = [];
    const toolCalls = [];
    const toolResults = [];

    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      switch (b.type) {
        case 'text':
          if (b.text) textParts.push(b.text);
          break;
        case 'reasoning':
          /* 历史思考不回传：上游不接受 reasoning 字段，且实测回传会干扰 */
          break;
        case 'tool-call':
          toolCalls.push({
            id: b.toolCallId,
            type: 'function',
            function: { name: b.name, arguments: b.arguments || '{}' },
          });
          break;
        case 'tool-result':
          toolResults.push({ toolCallId: b.toolCallId, name: b.name, content: b.content || '', isError: !!b.isError });
          break;
        case 'image':
          if (b.attachment && b.attachment.url) images.push(b.attachment.url);
          break;
        case 'file':
          if (b.attachment && b.attachment.url) images.push(b.attachment.url);
          break;
        default:
          break;
      }
    }

    if (role === 'tool') {
      /* 工具结果：折叠成 user 消息里的文本段，避免上游 tool 角色兼容问题 */
      for (const r of toolResults) {
        const head = r.isError ? '[tool error]' : '[tool result]';
        out.push({ role: 'user', content: `${head} ${r.name || ''}:\n${r.content}` });
      }
      continue;
    }

    if (role === 'assistant') {
      const entry = { role: 'assistant', content: textParts.join('') || '' };
      if (toolCalls.length) entry.tool_calls = toolCalls;
      out.push(entry);
      continue;
    }

    /* user：文本 + 图片。图片必须走 OpenAI image_url + data: URI 内联（实测唯一可用的形态） */
    const content = textParts.join('');
    if (images.length) {
      out.push({ role: 'user', content, __images: images });
    } else if (content) {
      out.push({ role: 'user', content });
    }
  }

  return out;
}

/* ============================ SSE 解析 ============================ */

/**
 * 解析 Marvis 的 SSE。
 *
 * 实测格式：
 *   event: speech_type / data: text
 *   data: {"type":"text","msg":"收到"}
 *   data: {"type":"think","content":"..."}
 *   data: {"type":"meta","stopReason":"stop", ...}
 *   data: [DONE]
 *
 * 注意：`event:` 行与 `data:` 行可能分开到达，也可能只有 data。
 */
function makeSSEParser() {
  let buf = '';
  return {
    push(chunk) {
      buf += chunk;
      const events = [];
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseBlock(block);
        if (ev) events.push(ev);
      }
      return events;
    },
    flush() {
      if (!buf.trim()) return [];
      const block = buf;
      buf = '';
      const ev = parseBlock(block);
      return ev ? [ev] : [];
    },
  };
}

function parseBlock(block) {
  let data = '';
  for (const line of block.split('\n')) {
    const t = line.trim();
    if (t.startsWith('data:')) data += t.slice(5).trim();
  }
  if (!data || data === '[DONE]') return null;
  if (!data.startsWith('{')) return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

/* ============================ 图片 → data URI ============================ */

const MAX_IMAGE_BYTES = 20 << 20; // 20 MiB

/** 按魔数嗅探图片 MIME（不信任扩展名，上游也会自己校验） */
function sniffMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

/**
 * 把 guada 传来的图片引用转成 data: URI。
 *
 * 接受：data: URI / file:// / http(s) / 绝对路径 / 裸 base64
 * 返回 null 表示无法转换（调用方应跳过或报错，绝不静默丢图导致答非所问）
 */
async function toDataUri(src) {
  const raw = typeof src === 'string' ? src : src && src.url;
  if (!raw) return null;
  const s = String(raw).trim();

  /* 已经是 data URI */
  if (s.toLowerCase().startsWith('data:')) {
    const comma = s.indexOf(',');
    if (comma < 0) return null;
    const header = s.slice(5, comma).toLowerCase();
    if (!header.includes(';base64')) return null;
    return s;
  }

  let buf = null;
  if (s.startsWith('file://')) {
    buf = fs.readFileSync(decodeURIComponent(s.slice(7)));
  } else if (/^https?:\/\//i.test(s)) {
    const r = await fetch(s);
    if (!r.ok) throw new Error(`下载图片失败 ${r.status}: ${s.slice(0, 100)}`);
    buf = Buffer.from(await r.arrayBuffer());
  } else if (fs.existsSync(s)) {
    buf = fs.readFileSync(s);
  } else {
    /* 裸 base64 */
    const cleaned = s.replace(/[\s\r\n]/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!cleaned || /[^A-Za-z0-9+/=]/.test(cleaned)) return null;
    buf = Buffer.from(cleaned, 'base64');
  }

  if (!buf || !buf.length) return null;
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error(`图片超过 ${MAX_IMAGE_BYTES >> 20} MiB 上限（${buf.length} 字节）`);
  }
  const mime = sniffMime(buf) || 'image/png';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/* ============================ 适配器 ============================ */

/**
 * 试着把 apiKey 解析成凭据；解析不出来返回 null（不抛）。
 * 用于区分「用户填了真凭据」与「guada 塞的占位值」。
 */
function safeParseMaybe(raw) {
  try {
    const p = MarvisAdapter.parseCreds({ apiKey: raw });
    if (p.kind === 'full' && p.openid && p.access) return p;
    if (p.kind === 'code' && p.code) return p;
    return null;
  } catch {
    return null;
  }
}

/**
 * 粗略估算上下文 token（发请求前用，用于「最近请求」列表）。
 *
 * 不追求精确：中英混合按约 3 字符/token 折中，图片按 1000 token/张估。
 * 真正的 prompt_tokens 以上游 usage 为准，仍会记在聚合统计里。
 */
function estimateContextTokens(system, messages) {
  let chars = 0;
  let images = 0;

  if (system) chars += String(system).length;

  for (const msg of messages || []) {
    const content = msg && msg.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && b.text) chars += String(b.text).length;
        else if (b.type === 'tool-result') chars += String(b.content || '').length;
        else if (b.type === 'tool-call') {
          chars += String(b.name || '').length + String(b.arguments || '').length;
        } else if (b.type === 'image' || b.type === 'file') images++;
      }
    } else if (typeof content === 'string') {
      chars += content.length;
    }
  }

  return Math.ceil(chars / 3) + images * 1000;
}

class MarvisAdapter {
  constructor(opts = {}) {
    this.protocol = 'marvis';
    this.displayName = '腾讯 Marvis';
    this.capabilities = {
      streaming: true,
      tools: true,
      vision: true,
      reasoning: true,
    };
    this.signer = opts.signer || null;
    this.clientVersion = opts.clientVersion || '1.60.1111';
    this.qimeiCache = '';
    this.qimeiAt = 0;
    /* 凭据缓存：apiKey 原文 → 解析后的账号（含续期后的新 token） */
    this._credCache = new Map();
    /* 设备 guid：登录换 code 必须带，且后续请求要用同一个 */
    this._deviceGuid = opts.deviceGuid || login.newDeviceGuid();
    /* 续期成功后的回写回调（插件用它落盘） */
    this._onCredsRefreshed = opts.onCredsRefreshed || null;
    /* 没配 apiKey 时的回落来源（插件传 credStore.load） */
    this._fallbackCreds = opts.fallbackCreds || null;

    /**
     * 本次启动以来的请求统计（不持久化，进程退出即清零）。
     *
     * 只统计真正打到上游的请求；本地参数错误、未登录这种在发请求前就
     * 抛出的不计入 ok/fail，但会记在 lastError 里方便排查。
     */
    this.stats = {
      startedAt: Date.now(),
      requests: 0, // 打到上游的总次数
      ok: 0, // 成功（拿到 finish）
      fail: 0, // 上游报错 / 流中断
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      lastAt: 0, // 上次请求时间（ms）
      lastOkAt: 0, // 上次成功时间（ms）
      lastModel: '',
      lastMs: 0, // 上次耗时
      lastError: '', // 上次错误
      lastErrorAt: 0,
      inflight: 0, // 当前在途
      // 最近 20 次上游请求的逐次记录（仅内存，重启清零）
      recent: [],
    };
  }

  /** 供 RPC 读取的快照（附带派生字段，避免前端重复算） */
  statsSnapshot() {
    const s = this.stats;
    const now = Date.now();
    return {
      ...s,
      uptimeMs: now - s.startedAt,
      totalTokens: s.promptTokens + s.completionTokens,
      successRate: s.requests ? Math.round((s.ok / s.requests) * 1000) / 10 : null,
    };
  }

  /**
   * 宿主「获取模型列表」：Marvis 没有公开的模型目录接口，
   * 槽位表就是可用模型集合，直接同步静态 SLOTS。
   */
  async syncRemoteModels() {
    return SLOTS.map((s) => ({
      id: s.slot,
      owned_by: 'marvis',
      name: s.display,
    }));
  }

  /**
   * 解析 providerConfig.apiKey。支持四种输入：
   *
   *   1) 完整凭据 JSON（登录后自动写入，或手动粘）
   *      {"openid":"...","access":"...","guid":"...","loginType":"2","refreshToken":"...","expiresAt":123}
   *
   *   2) 冒号分隔：openid:access:guid:loginType
   *
   *   3) **回调 URL**（推荐给用户：扫完码直接粘地址栏）
   *      https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=XXX&state=YYY
   *      适配器会用它换 token（异步，见 resolveCreds）
   *
   *   4) 纯 code
   *
   * 注意 3/4 需要网络请求，parseCreds 只做形状识别，实际换取在 resolveCreds。
   */
  static parseCreds(providerConfig) {
    const raw = String((providerConfig && providerConfig.apiKey) || '').trim();
    if (!raw) throw new Error('Marvis 未配置凭据（apiKey 为空）');

    if (raw.startsWith('{')) {
      const j = JSON.parse(raw);
      return {
        kind: 'full',
        openid: String(j.openid || ''),
        access: String(j.access || j.accessToken || ''),
        guid: String(j.guid || ''),
        loginType: String(j.loginType || '1'),
        refreshToken: String(j.refreshToken || j.refresh_token || ''),
        expiresAt: Number(j.expiresAt || 0),
      };
    }

    /* 回调 URL 或纯 code */
    const cb = login.parseCallback(raw);
    /*
     * 只认「从回调 URL 里抠出来的 code」或「长度足够、看起来像 OAuth code 的串」。
     * 排除 sk- 之类明显是占位/API key 的值（它们含连字符或太短）。
     */
    if (cb && /^[A-Za-z0-9]{16,128}$/.test(cb.code)) {
      const looksLikeUrl = /^https?:\/\//i.test(raw) || /code=/.test(raw);
      if (looksLikeUrl || !/^sk-/i.test(raw)) {
        return { kind: 'code', ...cb };
      }
    }

    const parts = raw.split(':');
    if (parts.length >= 4) {
      return {
        kind: 'full',
        openid: parts[0],
        access: parts[1],
        guid: parts[2],
        loginType: parts[3],
        refreshToken: '',
        expiresAt: 0,
      };
    }

    throw new Error(
      'Marvis 凭据格式无效。支持：回调 URL、纯 code、openid:access:guid:loginType、或 JSON',
    );
  }

  /**
   * 取本次请求要用的凭据。
   *
   * ⚠ **完全忽略 providerConfig.apiKey**。
   *
   * 原因：guada 的供应商编辑页不允许 API Key 留空，用户必然会被迫写点什么
   * （`sk-xxx`、`placeholder`、`123`…）。那些值对 Marvis 没有任何意义，
   * 真正的凭据由插件自己的登录页（设置 → 腾讯 Marvis 登录）扫码获得。
   *
   * 所以这里只认插件登录态：
   *   1. 已登录 → 顺带检查是否临期，需要就自动续期
   *   2. 未登录 → 明确告诉用户去哪登录
   *
   * 保留 apiKey 解析能力（parseCreds）是为了兼容想手动粘 JSON 的高级用法，
   * 但那不是主路径 —— 只有当插件没有登录态时才会去看 apiKey。
   */
  async resolveCreds(providerConfig) {
    /* 主路径：插件登录态 */
    if (this._fallbackCreds) {
      const saved = this._fallbackCreds();
      if (saved && saved.openid && (saved.accessToken || saved.access)) {
        const base = {
          openid: saved.openid,
          access: saved.access || saved.accessToken,
          refreshToken: saved.refreshToken || '',
          guid: saved.guid || '',
          loginType: saved.loginType || '1',
          expiresAt: saved.expiresAt || 0,
        };
        return this._maybeRefresh(base, 'stored');
      }
    }

    /*
     * 兜底：插件未登录时，看用户的 apiKey 里有没有手写凭据。
     * 这条路径只服务「不想走 UI 登录、直接粘 JSON」的高级用户。
     */
    const raw = String((providerConfig && providerConfig.apiKey) || '').trim();
    if (raw) {
      const parsedRaw = safeParseMaybe(raw);
      if (parsedRaw) {
        const parsed = MarvisAdapter.parseCreds(providerConfig);
        const cacheKey = raw;
        if (parsed.kind === 'full') {
          const cached = this._credCache.get(cacheKey);
          return this._maybeRefresh(cached || parsed, cacheKey);
        }
        /* kind === 'code' → 继续走下面的换取流程 */
        return this._exchangeAndCache(parsed, cacheKey);
      }
    }

    throw new Error(
      'Marvis 未登录。请打开「设置 → 腾讯 Marvis 登录」扫码登录后再使用（API Key 随便填，不影响）。',
    );
  }

  /** 用授权码换一套凭据并缓存 */
  async _exchangeAndCache(parsed, cacheKey) {
    const loginType = parsed.loginType || 'QC';
    const guid = this._deviceGuid;
    if (!guid) throw new Error('内部错误：设备 guid 未初始化');

    const acct = await login.exchangeCode(parsed.code, loginType, guid, parsed.state);
    const normalized = { ...acct, access: acct.accessToken, guid };
    this._credCache.set(cacheKey, normalized);
    try {
      this._onCredsRefreshed?.(normalized);
    } catch {}
    return normalized;
  }

  /**
   * 快过期就续期；续期失败不阻断（可能只是网络抖动，旧 token 说不定还能用）。
   * 续期成功后回写插件存储。
   */
  async _maybeRefresh(base, cacheKey) {
    if (!base.openid || !base.access) {
      throw new Error('Marvis 凭据不完整：缺 openid 或 access token');
    }
    const soon = base.expiresAt && base.expiresAt - Date.now() < 5 * 60_000;
    if (!soon || !base.refreshToken) return base;

    try {
      const next = await login.refreshToken({
        openid: base.openid,
        accessToken: base.access,
        refreshToken: base.refreshToken,
        loginType: base.loginType,
        guid: base.guid,
      });
      const normalized = { ...base, ...next, access: next.accessToken };
      if (cacheKey) this._credCache.set(cacheKey, normalized);
      try {
        this._onCredsRefreshed?.(normalized);
      } catch {}
      return normalized;
    } catch {
      return base;
    }
  }

  /** 确保 qimei 就绪（Beacon 首次启动需联网审计，之后缓存 10 分钟） */
  async ensureQimei() {
    if (this.qimeiCache && Date.now() - this.qimeiAt < 10 * 60_000) return this.qimeiCache;
    if (!this.signer) throw new Error('signer 未就绪');
    const q = await this.signer.waitQimei();
    if (!q) throw new Error('qimei 为空');
    this.qimeiCache = q;
    this.qimeiAt = Date.now();
    return q;
  }

  /** 现签一次完整请求头 */
  async signHeaders(creds, { convId, respId, scene, slot, nonce, agentTag }) {
    const qimei = await this.ensureQimei();
    const busInfo = buildBusInfo({
      agentTag: agentTag || DEFAULT_AGENT_TAG,
      convId,
      respId,
      scene: scene || DEFAULT_SCENE,
      model: slot,
      nonce,
      openid: creds.openid,
    });
    const uskey = await this.signer.uskey(BUSINESS_ID, busInfo);
    if (!uskey) throw new Error('uskey 签名为空');

    const ext = buildMarvisExt({
      qimei,
      guid: creds.guid,
      uskey,
      nonce,
      clientVersion: this.clientVersion,
    });

    return {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': CLIENT_UA,
      authorization: 'Bearer placeholder',
      'ual-access-openid': creds.openid,
      'ual-access-access-token': creds.access,
      'ual-access-login-type': creds.loginType,
      'ual-access-guid': creds.guid,
      'x-device-guid': creds.guid,
      'marvis-agenttag': agentTag || DEFAULT_AGENT_TAG,
      'marvis-conversation-id': convId,
      'marvis-response-id': respId,
      'marvis-scene': scene || DEFAULT_SCENE,
      'marvis-protocol-version': '1000',
      'ual-access-requestid': respId,
      'ual-access-marvisext': JSON.stringify(ext),
      'x-stainless-lang': 'python',
      'x-stainless-package-version': '2.32.0',
      'x-stainless-os': 'Windows',
      'x-stainless-arch': 'other:amd64',
      'x-stainless-runtime': 'CPython',
      'x-stainless-runtime-version': '3.11.9',
      'x-stainless-async': 'async:asyncio',
      'x-stainless-raw-response': 'true',
    };
  }

  buildChatBody({ slot, messages, maxTokens, temperature, topP, tools, thinkingEffort }) {
    const body = {
      model: slot,
      messages,
      max_tokens: maxTokens || 4096,
      stream: true,
      chatModelId: 'hunyuan_gpt_175B_0404',
      supportFunctions: ['openAutoSearchSwitch', 'autoInternetSearch'],
      chatModelExtInfo: JSON.stringify({
        modelId: 'hunyuan_gpt_175B_0404',
        agentModeModelSetting: { modelId: 'hunyuan_gpt_175B_0404' },
        supportFunctions: { internetSearch: '' },
        internetSearch: 'autoInternetSearch',
      }),
      applicationIdList: [],
      version: 'v2',
      isAtomInput: false,
      offsetOfHour: 8,
      offsetOfMinute: 0,
    };
    if (temperature != null) body.temperature = temperature;
    if (topP != null) body.top_p = topP;
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
        },
      }));
    }
    /* 思考强度：上游用 effort 字段表达 */
    if (thinkingEffort && thinkingEffort !== 'none') body.effort = thinkingEffort;
    return body;
  }

  /**
   * 主入口：流式对话。
   *
   * 返回 AsyncGenerator<StreamChunk>，遵守契约：
   *   block_start → *_delta → block_end → usage → finish
   */
  async *chatCompletion(params) {
    const t0 = Date.now();
    const st = this.stats;
    const model = canonSlot(params.model);
    const context = estimateContextTokens(params.system, params.messages);

    st.requests++;
    st.inflight++;
    st.lastAt = t0;
    st.lastModel = model;

    let firstTokenAt = 0;
    let usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    let settled = false;

    /* 记一笔结果：成功/失败只算一次，中途 throw 也能走到 settle */
    const settle = (err) => {
      if (settled) return;
      settled = true;

      const ms = Date.now() - t0;
      st.inflight--;
      st.lastMs = ms;

      if (err) {
        st.fail++;
        st.lastError = String(err.message || err).slice(0, 300);
        st.lastErrorAt = Date.now();
      } else {
        st.ok++;
        st.lastOkAt = Date.now();
      }

      const completion = usage.completionTokens || 0;
      const cachedRaw = usage.cachedTokens;
      const cached =
        typeof cachedRaw === 'number'
          ? cachedRaw
          : Number(cachedRaw && cachedRaw.read) || 0;

      st.recent.push({
        at: t0,
        model,
        ok: !err,
        context,
        firstMs: firstTokenAt ? firstTokenAt - t0 : 0,
        ms,
        rate: completion > 0 && ms > 0
          ? Math.round((completion / (ms / 1000)) * 10) / 10
          : 0,
        promptTokens: usage.promptTokens || 0,
        completionTokens: completion,
        cachedTokens: cached,
        error: err ? String(err.message || err).slice(0, 200) : '',
      });
      if (st.recent.length > 20) st.recent.splice(0, st.recent.length - 20);
    };

    try {
      for await (const chunk of this._chatCompletion(params, t0)) {
        if (!firstTokenAt && chunk && (chunk.type === 'text_delta' || chunk.type === 'reasoning_delta')) {
          firstTokenAt = Date.now();
        }
        if (chunk && chunk.type === 'usage' && chunk.usage) {
          usage = {
            promptTokens: Number(chunk.usage.promptTokens) || 0,
            completionTokens: Number(chunk.usage.completionTokens) || 0,
            cachedTokens: chunk.usage.cachedTokens,
          };
        }
        yield chunk;
      }
      settle(null);
    } catch (e) {
      settle(e);
      throw e;
    }
  }

  async *_chatCompletion(params, t0) {
    const creds = await this.resolveCreds(params.providerConfig);
    const slot = canonSlot(params.model);
    const scene = DEFAULT_SCENE;
    const agentTag = DEFAULT_AGENT_TAG;

    const convId = crypto.randomUUID().toUpperCase();
    const respId = crypto.randomUUID().toUpperCase();
    const nonce = crypto.randomUUID().toUpperCase();

    const flat = flattenMessages(params.system, params.messages);

    /**
     * 图片：转成 OpenAI 的 `image_url` + data: URI 内联。
     *
     * 实测（2026-12-04）：这是唯一可用的形态。
     *   - data: URI 内联       → ✅ 200，模型能描述图内容
     *   - 裸 base64            → ❌ 拒绝
     *   - http(s) URL          → ❌ 拒绝
     *   - Anthropic image 块   → ❌ 拒绝
     * 所以不发多媒体上传（COS 那套网页版流程），直接把字节塞进请求体。
     * 代价是 base64 膨胀 33%，换来零上传风控、零额外请求。
     */
    for (const m of flat) {
      if (!m.__images || !m.__images.length) continue;
      const parts = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const src of m.__images) {
        const uri = await toDataUri(src);
        if (uri) parts.push({ type: 'image_url', image_url: { url: uri } });
      }
      delete m.__images;
      if (parts.length) {
        m.content = parts;
      }
    }

    const headers = await this.signHeaders(creds, { convId, respId, scene, slot, nonce, agentTag });
    const body = this.buildChatBody({
      slot,
      messages: flat,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      topP: params.topP,
      tools: params.tools,
      thinkingEffort: params.thinkingEffort,
    });
    const bodyStr = JSON.stringify(body);
    headers['x-bus-params-md5'] = crypto.createHash('md5').update(bodyStr).digest('hex');

    const res = await fetch(CHAT_URL, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: params.abortSignal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Marvis 上游 ${res.status}: ${text.slice(0, 400)}`);
    }
    if (!res.body) throw new Error('Marvis 响应无 body');

    const decoder = new TextDecoder('utf-8');
    const parser = makeSSEParser();

    /* 块状态：Marvis 是「思考 → 正文」顺序，可能只出现其一 */
    let textIndex = -1;
    let reasoningIndex = -1;
    let textAcc = '';
    let reasoningAcc = '';
    let finishReason = 'stop';
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = undefined;

    const reader = res.body.getReader();

    const handle = (ev) => {
      const out = [];
      if (!ev || typeof ev !== 'object') return out;

      /**
       * 两种上游形状，按 `stream` 区分：
       *
       *   stream:true  → 标准 OpenAI chunk
       *     { object:"chat.completion.chunk", choices:[{ delta:{ content, reasoning_content }, finish_reason }] }
       *
       *   stream:false → 我们最早探测到的网页形状
       *     { type:"text", msg } / { type:"think", content } / { type:"meta", stopReason }
       *
       * 两者都要支持：上游对 messages 里出现 tool_calls 时会强制返回非流式形状。
       */
      /**
       * usage 是顶层字段，与 choices 平级，出现在带 finish_reason 的那个事件里。
       * 必须在分支之前提取：下面 choices 分支会提前 return。
       */
      if (ev.usage && typeof ev.usage === 'object') {
        promptTokens = ev.usage.prompt_tokens || promptTokens;
        completionTokens = ev.usage.completion_tokens || completionTokens;
        if (ev.usage.prompt_tokens_details && typeof ev.usage.prompt_tokens_details.cached_tokens === 'number') {
          cachedTokens = ev.usage.prompt_tokens_details.cached_tokens;
        }
      }

      const choice = Array.isArray(ev.choices) ? ev.choices[0] : null;
      if (choice && choice.delta) {
        const d = choice.delta;
        /* 思考增量 */
        if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
          if (reasoningIndex < 0) {
            reasoningIndex = 0;
            out.push({ type: 'block_start', index: reasoningIndex, blockType: 'reasoning' });
          }
          reasoningAcc += d.reasoning_content;
          out.push({ type: 'reasoning_delta', index: reasoningIndex, text: d.reasoning_content });
        }
        /* 正文增量 */
        if (typeof d.content === 'string' && d.content) {
          if (textIndex < 0) {
            textIndex = reasoningIndex >= 0 ? reasoningIndex + 1 : 0;
            out.push({ type: 'block_start', index: textIndex, blockType: 'text' });
          }
          textAcc += d.content;
          out.push({ type: 'text_delta', index: textIndex, text: d.content });
        }
        /* 工具调用增量 */
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const fn = (tc && tc.function) || {};
            out.push({
              type: 'tool_call_delta',
              index: tc && typeof tc.index === 'number' ? tc.index : 0,
              toolCallId: tc && tc.id ? tc.id : undefined,
              name: fn.name || undefined,
              argumentsDelta: typeof fn.arguments === 'string' ? fn.arguments : '',
            });
          }
        }
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }
        return out;
      }

      if (ev.type === 'text' && ev.msg) {
        if (textIndex < 0) {
          textIndex = reasoningIndex >= 0 ? reasoningIndex + 1 : 0;
          out.push({ type: 'block_start', index: textIndex, blockType: 'text' });
        }
        textAcc += ev.msg;
        out.push({ type: 'text_delta', index: textIndex, text: ev.msg });
      } else if (ev.type === 'think' && ev.content) {
        if (reasoningIndex < 0) {
          reasoningIndex = 0;
          if (textIndex >= 0) textIndex = 1;
          out.push({ type: 'block_start', index: reasoningIndex, blockType: 'reasoning' });
        }
        reasoningAcc += ev.content;
        out.push({ type: 'reasoning_delta', index: reasoningIndex, text: ev.content });
      } else if (ev.type === 'meta') {
        if (ev.stopReason) finishReason = ev.stopReason === 'stop' ? 'stop' : ev.stopReason;
        if (ev.tokenUsageInfo) {
          promptTokens = ev.tokenUsageInfo.promptTokens || 0;
          completionTokens = ev.tokenUsageInfo.completionTokens || 0;
        }
      } else if (ev.type === 'error') {
        throw new Error(`Marvis 流内错误: ${ev.msg || JSON.stringify(ev)}`);
      }
      return out;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      for (const ev of parser.push(text)) {
        for (const chunk of handle(ev)) yield chunk;
      }
    }
    for (const ev of parser.flush()) {
      for (const chunk of handle(ev)) yield chunk;
    }

    /* 闭块 */
    if (reasoningIndex >= 0) {
      yield {
        type: 'block_end',
        index: reasoningIndex,
        block: { type: 'reasoning', summary: reasoningAcc },
      };
    }
    if (textIndex >= 0) {
      yield {
        type: 'block_end',
        index: textIndex,
        block: { type: 'text', text: textAcc },
      };
    }

    if (promptTokens || completionTokens) {
      const u = {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
      if (typeof cachedTokens === 'number' && cachedTokens > 0) {
        u.cachedTokens = { read: cachedTokens };
      }
      /* 累计到本次启动的统计里 */
      this.stats.promptTokens += promptTokens;
      this.stats.completionTokens += completionTokens;
      if (typeof cachedTokens === 'number' && cachedTokens > 0) {
        this.stats.cachedTokens += cachedTokens;
      }
      yield { type: 'usage', usage: u };
    }

    yield { type: 'finish', finishReason };
  }
}

module.exports = { MarvisAdapter, SLOTS, canonSlot, buildBusInfo, buildMarvisExt, flattenMessages };
