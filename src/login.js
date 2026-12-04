/**
 * Marvis 登录：QQ / 微信 OAuth 授权码 → 换登录态
 *
 * 流程（手动粘贴回调 URL，不用任何浏览器自动化）：
 *   1. authorizeUrl(loginType) 生成授权页地址
 *   2. 用系统默认浏览器打开（open / start / xdg-open）
 *   3. 用户扫码授权，浏览器跳到 redirect_uri，地址栏带 code
 *   4. 用户把整条回调 URL 粘回来
 *   5. exchangeCode(code, loginType, guid, state) 换 access/refresh token
 *
 * ⚠ 三个已实测的坑（来自 magpie 插件的实测结论，别凭猜测改）：
 *
 *   1. **redirect_uri 改不了**。它固定在 Marvis 服务端（QQ 互联里预注册），
 *      所以不能起本地 loopback 收回调 —— 只能让用户手动粘地址。
 *
 *   2. **必须带设备 guid**（请求头 `Ual-Access-Guid`）。
 *      缺 guid → 恒定 `-109 RC_PARAMS_INVALID`（参数检查在 code 校验之前）。
 *
 *   3. **成功是 302 + Set-Cookie，不是 JSON**。
 *      所以 fetch 必须 `redirect: "manual"`，跟随 302 会把登录态扔掉。
 *      下发的 cookie：openid / accesstoken / refreshtoken / logintype /
 *      nickname / head_img_url / access_token_expire_time。
 *
 *   4. **query 里只能有 login_type / code / state**，多一个参数就 -109。
 *
 *   5. **state 对 QQ 必须是小数**（`Math.random()*100`），整数会被判参数无效。
 */
'use strict';

const crypto = require('crypto');

/* ---------------------------- 常量 ---------------------------- */

const BASE = 'https://yybadaccess.3g.qq.com';
const REDIRECT = `${BASE}/marvis_client_login/marvis_oauth`;

/** QQ 互联 / 微信开放平台的 appid（Marvis 自己的） */
const QQ_APP_ID = '1903794758';
const WX_APP_ID = 'wxb650708317d56f88';

/** 换 code 时伪装成 Marvis 自己的浏览器 */
const MARVIS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36';

const LOGIN_TYPE_CODE = { QC: '1', WX: '2', WXAPP: '2' };

/* ---------------------------- 授权地址 ---------------------------- */

/**
 * 生成授权页 URL。
 *
 * @param {'QC'|'WX'} loginType
 * @param {string} guid 设备 guid（微信的 state 直接用它；QQ 用随机小数）
 * @returns {string}
 */
function authorizeUrl(loginType, guid) {
  if (loginType === 'WX') {
    const p = new URLSearchParams({
      appid: WX_APP_ID,
      /* ⚠ redirect_uri 必须带 ?login_type=WX，否则服务端不知道用哪个 app 换 code */
      redirect_uri: `${REDIRECT}?login_type=${loginType}`,
      response_type: 'code',
      scope: 'snsapi_login',
      /* 微信的 state 用设备 guid */
      state: guid,
    });
    return `https://open.weixin.qq.com/connect/qrconnect?${p}`;
  }

  /* QQ：which=Login&display=pc 是 Marvis 客户端用的参数 */
  const p = new URLSearchParams({
    which: 'Login',
    display: 'pc',
    response_type: 'code',
    client_id: QQ_APP_ID,
    redirect_uri: `${REDIRECT}?login_type=${loginType}`,
    /* ⚠ 必须是小数（如 31.1177412）。整数会被服务端判参数无效 */
    state: String(Math.random() * 100),
  });
  return `https://graph.qq.com/oauth2.0/authorize?${p}`;
}

/* ---------------------------- 从粘贴内容提取 ---------------------------- */

/**
 * 从用户粘贴的内容里抠出 { code, state, loginType }。
 *
 * 接受的输入：
 *   - 完整回调 URL：https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=XXX&state=YYY
 *   - 纯 code 字符串
 *   - 带 code 的任意 URL（比如用户复制错了页面地址）
 */
function parseCallback(input) {
  const s = String(input || '').trim();
  if (!s) return null;

  /* 整体是 URL */
  try {
    const u = new URL(s);
    const code = u.searchParams.get('code');
    if (code) {
      return {
        code,
        state: u.searchParams.get('state') || '',
        loginType: (u.searchParams.get('login_type') || '').toUpperCase() || '',
      };
    }
  } catch {
    /* 不是 URL，继续下面 */
  }

  /* 形如 `...code=XXX&state=YYY` 但不带 scheme */
  const m = s.match(/(?:^|[?&])code=([^&#\s]+)/);
  if (m) {
    const st = s.match(/(?:^|[?&])state=([^&#\s]+)/);
    const lt = s.match(/(?:^|[?&])login_type=([^&#\s]+)/);
    return {
      code: decodeURIComponent(m[1]),
      state: st ? decodeURIComponent(st[1]) : '',
      loginType: lt ? lt[1].toUpperCase() : '',
    };
  }

  /* 纯 code：QQ/微信的 code 一般是 32~64 位字母数字，允许 - 和 _ */
  if (/^[A-Za-z0-9_\-]{16,128}$/.test(s)) {
    return { code: s, state: '', loginType: '' };
  }

  return null;
}

/* ---------------------------- 换 token ---------------------------- */

function parseSetCookies(headers) {
  const lines =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : String(headers.get('set-cookie') || '')
          .split(/,(?=\s*[^;=]+=)/)
          .filter(Boolean);

  const jar = new Map();
  for (const line of lines) {
    const pair = String(line).split(';')[0];
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (name && !jar.has(name)) jar.set(name, value);
  }
  return jar;
}

function decodeMaybe(v) {
  if (!v) return '';
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/**
 * 授权码换登录态。
 *
 * @param {string} code
 * @param {'QC'|'WX'} loginType
 * @param {string} guid 设备 guid（必须！）
 * @param {string} [state]
 * @returns {Promise<{openid,accessToken,refreshToken,loginType,expiresAt,nickname,avatar,appid}>}
 */
async function exchangeCode(code, loginType, guid, state) {
  if (!code) throw new Error('没有授权码：回调地址里取不到 code=');
  if (!guid) {
    throw new Error('缺少设备 guid，服务端会回 -109 RC_PARAMS_INVALID');
  }

  /* ⚠ query 里只能有这三个，多一个就 -109 */
  const params = new URLSearchParams({ login_type: loginType, code });
  if (state) params.set('state', String(state));

  const url = `${REDIRECT}?${params.toString()}`;

  const res = await fetch(url, {
    method: 'GET',
    /* ⚠ 成功是 302 + Set-Cookie，跟随重定向会把登录态扔掉 */
    redirect: 'manual',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'User-Agent': MARVIS_UA,
      /* ⚠ 关键：设备标识。缺了恒 -109 */
      'Ual-Access-Guid': String(guid),
    },
    signal: AbortSignal.timeout(30_000),
  });

  /* ① 成功：302 + Set-Cookie */
  const jar = parseSetCookies(res.headers);
  const openid = jar.get('openid');
  const accessToken = jar.get('accesstoken') || jar.get('access_token');
  if (openid && accessToken) {
    const ltRaw = jar.get('logintype') || loginType;
    const lt = LOGIN_TYPE_CODE[ltRaw] || LOGIN_TYPE_CODE[loginType] || '1';
    const expireSec = Number(jar.get('access_token_expire_time') || 0);
    return {
      openid,
      accessToken,
      refreshToken: jar.get('refreshtoken') || '',
      loginType: lt,
      /* expire 可能是绝对时间戳或相对秒数，统一成毫秒绝对时间 */
      expiresAt: normalizeExpiry(expireSec, lt),
      nickname: decodeMaybe(jar.get('nickname')),
      avatar: decodeMaybe(jar.get('head_img_url')),
      appid: jar.get('appid') || '',
      guid: String(guid),
    };
  }

  /* ② 3xx 但没有登录 cookie：风控页或协议变更 */
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get('location') || '';
    throw new Error(
      `登录失败：服务端返回 ${res.status} 但没有下发登录 Cookie（Location=${to || '空'}）`,
    );
  }

  /* ③ 兼容形态：200 + JSON */
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(
      `登录接口返回异常（HTTP ${res.status}）：${text.slice(0, 200) || '空响应'}`,
    );
  }

  const info = body.user_info || body.data || body;
  const at = info.access_token || info.accessToken;
  const oid = info.openid || info.openId || info.open_id;
  const biz = Number(body.code ?? 0);

  if (at && oid && (biz === 0 || Number.isNaN(biz))) {
    const ltRaw = info.login_type || loginType;
    const lt = LOGIN_TYPE_CODE[ltRaw] || LOGIN_TYPE_CODE[loginType] || '1';
    return {
      openid: String(oid),
      accessToken: String(at),
      refreshToken: String(info.refresh_token || ''),
      loginType: lt,
      expiresAt: normalizeExpiry(Number(info.expires_in || info.access_token_expire_time || 0), lt),
      nickname: info.nick_name ? decodeMaybe(info.nick_name) : '',
      avatar: info.head_img_url ? decodeMaybe(info.head_img_url) : '',
      appid: info.appid || '',
      guid: String(guid),
    };
  }

  /* 已知错误码 */
  if (biz === -109) {
    throw new Error(`登录失败（-109 RC_PARAMS_INVALID）：参数不完整，最常见是缺设备 guid`);
  }
  if (biz === -107) {
    throw new Error(`登录失败（-107 RC_NO_AUTH_ERR）：授权码无效、已过期或已被使用。请重新扫码`);
  }
  throw new Error(`登录失败（code=${biz || res.status}）：${body.msg || '未返回 access_token'}`);
}

/** 把 expire 字段统一成绝对毫秒时间戳 */
function normalizeExpiry(v, loginType) {
  const now = Date.now();
  if (!v) {
    /* 微信默认 2 小时，QQ 默认 30 天 */
    return now + (loginType === '2' ? 2 * 3600_000 : 30 * 24 * 3600_000);
  }
  /* 相对秒数（微信 expires_in=7200） */
  if (v < 1e9) return now + v * 1000;
  /* 绝对秒 */
  if (v < 1e12) return v * 1000;
  /* 绝对毫秒 */
  return v;
}

/* ---------------------------- 续期 ---------------------------- */

/**
 * 官方 Windows 客户端（1.60.3600.x）使用的新续期接口：
 *   POST /marvis_client/marvis_refresh_token
 * 且请求必须带一套签名头（不是旧版的 /marvis_client_login/marvis_refresh_token）。
 *
 * 签名算法（来自客户端 offline-pack 的 se()）：
 *   signature = md5(body + timestamp + accessKey + nonce)
 * 其中 businessId 固定 marvis_client，accessKey 见下。
 */
const REFRESH_PATH = '/marvis_client/marvis_refresh_token';
const LEGACY_REFRESH_PATH = '/marvis_client_login/marvis_refresh_token';
const SIGN_BUSINESS_ID = 'marvis_client';
const SIGN_ACCESS_KEY = 'fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi';

/** 存储里 loginType 是 '1'/'2'（用于 Ual-Access-Login-Type），续期 body 要 QC/WX */
function loginTypeName(v) {
  const s = String(v || '').toUpperCase();
  if (s === '2' || s === 'WX' || s === 'WXAPP') return 'WX';
  if (s === '1' || s === 'QC') return 'QC';
  return s || 'QC';
}

function signRefreshRequest(body, timestamp, nonce) {
  return crypto
    .createHash('md5')
    .update(`${body}${timestamp}${SIGN_ACCESS_KEY}${nonce}`, 'utf8')
    .digest('hex');
}

/**
 * 用 refresh_token 续期。
 *
 * 新接口返回 JSON：{ code:0, user_info:{ access_token, refresh_token, expires_in } }
 * 旧接口（/marvis_client_login/...）在部分旧服务端仍可用，作为兜底。
 *
 * @param {{openid,accessToken,refreshToken,loginType,guid}} acct
 */
async function refreshToken(acct) {
  if (!acct.refreshToken) throw new Error('没有 refresh_token，无法续期');

  const body = JSON.stringify({
    userInfo: {
      openId: acct.openid,
      refreshToken: acct.refreshToken,
      accessToken: acct.accessToken,
      // ⚠ 官方客户端这里传的是 QC / WX（不是数字，也不是 "Marvis"）
      loginType: loginTypeName(acct.loginType),
    },
  });

  const timestamp = String(Date.now());
  const nonce = String(~~(Math.random() * 1e4));
  const signature = signRefreshRequest(body, timestamp, nonce);

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': MARVIS_UA,
    'Ual-Access-Businessid': SIGN_BUSINESS_ID,
    'Ual-Access-Timestamp': timestamp,
    'Ual-Access-Nonce': nonce,
    'Ual-Access-Signature': signature,
  };
  if (acct.guid) headers['Ual-Access-Guid'] = String(acct.guid);

  let res = await fetch(`${BASE}${REFRESH_PATH}`, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(30_000),
  });
  let text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  // 新接口不可用时回退旧接口（旧版 macOS 服务端兼容路径）。
  if (!json && (res.status === 400 || res.status === 404)) {
    const legacy = await fetch(`${BASE}${LEGACY_REFRESH_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': MARVIS_UA,
        'Ual-Access-Guid': acct.guid || '',
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    text = await legacy.text();
    res = legacy;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!json) {
    throw new Error(`续期返回非 JSON（${res.status}）：${text.slice(0, 200)}`);
  }

  const info = json.user_info || json.data;
  const biz = Number(json.code ?? 0);
  const at = info && (info.access_token || info.accessToken);

  if (!at || biz !== 0) {
    if (biz === -107 || biz === -101) {
      throw new Error(`续期失败（${biz}）：登录态已失效，需重新登录`);
    }
    throw new Error(`续期失败（code=${biz}）：${json.msg || '未知错误'}`);
  }

  return {
    ...acct,
    accessToken: String(at),
    refreshToken: info.refresh_token ? String(info.refresh_token) : acct.refreshToken,
    expiresAt: normalizeExpiry(Number(info.expires_in || 0), acct.loginType),
  };
}

/* ---------------------------- 额度查询 ---------------------------- */

/**
 * 令牌钱包地址。响应（2026-12 实测）：
 *   { code:0, data:{ openid, total_tokens:"10000000", used_tokens:"427052",
 *                    frozen_tokens:"0", avail_tokens:"9572948",
 *                    total_cost:0, status:1 } }
 *
 * ⚠ 数值是**字符串**，不是 JSON number，要宽松解析。
 * ⚠ 这里的 token 是**计费 token**：cache_read×0 + (input+output)×0.5，
 *   所以 1000 万计费额度 ≈ 2000 万~5000 万真实 token（看缓存命中率）。
 */
const WALLET_PATH = '/v3/marvis_get_wallet';

/** 宽松取数：上游把数值写成字符串（"10000000"），也见过 number */
function looseNum(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * 读账户钱包额度。
 *
 * @param {{openid,accessToken,loginType,guid}} acct
 * @returns {Promise<{total,used,frozen,avail,cost,status,resetsAt}>}
 */
async function fetchWallet(acct) {
  const body = '{}';
  const timestamp = String(Date.now());
  const nonce = String(~~(Math.random() * 1e4));

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': MARVIS_UA,
    'Ual-Access-Businessid': SIGN_BUSINESS_ID,
    'Ual-Access-Timestamp': timestamp,
    'Ual-Access-Nonce': nonce,
    'Ual-Access-Signature': signRefreshRequest(body, timestamp, nonce),
    'Ual-Access-Access-Token': acct.accessToken,
    'Ual-Access-Login-Type': acct.loginType || '1',
    'Ual-Access-Openid': acct.openid,
  };
  if (acct.guid) headers['Ual-Access-Guid'] = String(acct.guid);

  const res = await fetch(`${BASE}${WALLET_PATH}`, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`额度返回非 JSON（${res.status}）：${text.slice(0, 160)}`);
  }
  if (json.code !== 0) {
    throw new Error(`额度查询失败（code=${json.code}）：${json.msg || ''}`);
  }
  const d = json.data || {};

  const total = looseNum(d.total_tokens);
  const used = looseNum(d.used_tokens);
  const frozen = looseNum(d.frozen_tokens);
  let avail = looseNum(d.avail_tokens);
  /* avail 缺省时自己算，别把「用完了」显示成「不限」 */
  if (!avail && total > 0) avail = Math.max(0, total - used);

  return {
    total,
    used,
    frozen,
    avail,
    cost: looseNum(d.total_cost),
    status: d.status ?? null,
    resetsAt: nextResetAt(),
  };
}

/**
 * 下一个额度重置时间（北京时间次日 0 点）。
 *
 * 上游不返回重置时间，这是实测确认的规则。时区无关算法：
 * 把「北京时间」映射到 UTC 字段上算，不依赖运行机器的时区。
 */
function nextResetAt(now = new Date()) {
  const CN_OFFSET_MS = 8 * 3600_000;
  const cn = new Date(now.getTime() + CN_OFFSET_MS);
  const todayMidnightCN = Date.UTC(
    cn.getUTCFullYear(),
    cn.getUTCMonth(),
    cn.getUTCDate(),
  ) - CN_OFFSET_MS;
  const next = todayMidnightCN <= now.getTime()
    ? todayMidnightCN + 24 * 3600_000
    : todayMidnightCN;
  return next;
}

/* ---------------------------- 打开浏览器 ---------------------------- */

/** 用系统默认浏览器打开 URL（不引入 Playwright） */
function openInBrowser(url) {
  const { exec } = require('child_process');
  const cmd =
    process.platform === 'darwin'
      ? `open "${url}"`
      : process.platform === 'win32'
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  return new Promise((resolve, reject) => {
    exec(cmd, (err) => (err ? reject(err) : resolve()));
  });
}

/* ---------------------------- 设备 guid ---------------------------- */

/** 生成一个稳定的设备 guid（首次生成后应持久化） */
function newDeviceGuid() {
  return crypto.randomBytes(16).toString('hex');
}

module.exports = {
  authorizeUrl,
  parseCallback,
  exchangeCode,
  refreshToken,
  fetchWallet,
  nextResetAt,
  openInBrowser,
  newDeviceGuid,
  parseSetCookies,
  normalizeExpiry,
  QQ_APP_ID,
  WX_APP_ID,
  REDIRECT,
  MARVIS_UA,
  LOGIN_TYPE_CODE,
};
