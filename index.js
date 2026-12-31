/**
 * provider-marvis 插件入口
 *
 * 架构：
 *   guada 后端 (Electron Node)
 *     └─ 本插件
 *          ├─ 注册 marvis 协议适配器
 *          └─ spawn signer/bin/<platform>/marvis-signer
 *               └─ 该二进制加载 signer/lib/<platform>/ 里自带的 Beacon 库
 *
 * 为什么签名在独立二进制里（而不是本进程内）：
 *   Beacon SDK 依赖 CFBundleGetMainBundle 判定环境。Electron 的 mainBundle 是
 *   伪造的（com.test.dmg），Beacon 的 CFArrayGetCount 会异常、qimei 恒为空，
 *   --no-sandbox 也无效。独立二进制没有 bundle，工作正常。
 *   官方客户端也把签名放在独立进程（Python agent）里做。
 *
 * 因此：客户机不需要 node、不需要 Python、不需要安装 Marvis 客户端。
 */
'use strict';

const fs = require('fs');
const path = require('path');

/*
 * 开发/热重载：宿主的 reloadExternalPlugin 只清入口 index.js 的 require 缓存，
 * src/*.js 会残留旧代码（改了 login.js 却仍走旧逻辑）。入口每次重新执行时
 * 清掉本插件目录下的模块缓存，让 reload 真正加载新代码。
 */
for (const key of Object.keys(require.cache)) {
  if (key.startsWith(__dirname + path.sep) && key !== __filename) {
    delete require.cache[key];
  }
}

const { SignerClient } = require('./src/signer-client');
const { MarvisAdapter } = require('./src/adapter');
const login = require('./src/login');
const { CredStore } = require('./src/cred-store');

/** Beacon appKey（各平台不同，来自官方客户端 resources/.env） */
const APP_KEY = {
  darwin: '0MAC06Y3ZMNM1MH4',
  win32: '0WIN06Y06DKV1IUQ',
  linux: '0MAC06Y3ZMNM1MH4',
};

/** 各平台客户端版本（写进 MarvisExt.clientVersion；与官方客户端版本保持一致） */
const CLIENT_VERSION_BY_PLATFORM = {
  darwin: '1.60.1111',
  win32: '1.60.3600.59',
};

/** 从构建脚本写入的 VERSION 文件读取 Windows 客户端版本（可选） */
function readWinClientVersion() {
  if (process.platform !== 'win32') return '';
  try {
    return fs
      .readFileSync(path.join(__dirname, 'signer', 'lib', 'win32-x64', 'VERSION'), 'utf-8')
      .trim();
  } catch {
    return '';
  }
}

const CLIENT_VERSION =
  process.env.MARVIS_CLIENT_VERSION ||
  readWinClientVersion() ||
  CLIENT_VERSION_BY_PLATFORM[process.platform] ||
  '1.60.1111';

/**
 * 把各种来源的凭据对象统一成内部形状。
 *
 * 兼容两种字段命名：
 *   - 文件（CredStore）：accessToken
 *   - 设置 / apiKey（JSON）：access
 */
function normalizeStored(v) {
  if (!v || typeof v !== 'object') return null;
  const openid = String(v.openid || '');
  const access = String(v.access || v.accessToken || '');
  if (!openid || !access) return null;
  return {
    openid,
    access,
    refreshToken: String(v.refreshToken || v.refresh_token || ''),
    guid: String(v.guid || ''),
    loginType: String(v.loginType || '1'),
    expiresAt: Number(v.expiresAt || 0),
    nickname: String(v.nickname || ''),
  };
}

class MarvisProviderPlugin {
  constructor() {
    this.manifest = require('./manifest.json');
    this.signer = null;
    this.adapter = null;
    this.initPromise = null;
    this.initError = null;
    this.credStore = new CredStore();
  }

  async apply(ctx) {
    this.ctx = ctx;

    /**
     * 凭据来源，按优先级：
     *   1. 插件设置 plugin:provider-marvis 的 `credentials`（登录页写入）
     *   2. 插件数据目录下的 creds.json（手动放置 / 旧版本会自动迁移）
     *   3. 供应商配置的 apiKey（用户手动粘贴）
     */
    this.credStore = new CredStore(this._resolveCredsPath(ctx));
    let fromSettings = null;
    try {
      fromSettings = await ctx.storage.getValue('credentials', null);
    } catch {
      /* 设置读取失败不阻断加载 */
    }
    this._savedCreds = normalizeStored(fromSettings) || normalizeStored(this.credStore.load());

    this.signer = new SignerClient({
      rootDir: path.join(__dirname, 'signer'),
      timeout: Number(process.env.MARVIS_SIGNER_TIMEOUT_MS || 30000),
    });
    this.adapter = new MarvisAdapter({
      signer: this.signer,
      clientVersion: CLIENT_VERSION,
      /* 续期成功后回写（设置 + 文件各存一份） */
      onCredsRefreshed: (acct) => {
        this._persistCreds(acct).catch(() => {});
      },
      /* 没配 apiKey 时回落到已保存的凭据 */
      fallbackCreds: () => this._savedCreds,
    });

    /* 异步初始化，不阻塞插件加载 */
    this.initPromise = this._initSigner().catch((e) => {
      this.initError = e;
      ctx.logger.warn(`[provider-marvis] signer 初始化失败: ${e.message}`);
    });

    ctx.providers.registerProtocolAdapter({
      protocol: 'marvis',
      displayName: '腾讯 Marvis',
      capabilities: { streaming: true, tools: true, vision: true, reasoning: true },
      adapter: this.adapter,
    });

    this._registerLoginRpc(ctx);

    /*
     * 注册前端 UI。
     *
     * slot 名必须是 `settings` —— SystemSettings.vue 用
     * `pluginSlots.resolve('settings')` 收集条目，并据此在设置页侧边栏
     * 生成 `plugin:<id>:<component>` 入口。用 `main` 会变成左导航一级入口，
     * 和「设置 → 模型供应商」的分组语义不符，所以放设置页。
     */
    try {
      ctx.slots.register({
        name: 'settings',
        component: 'MarvisLogin',
        mode: 'single',
        order: 60,
        loadMode: 'lazy',
        meta: { label: '腾讯 Marvis 登录' },
      });
    } catch (e) {
      ctx.logger.warn(`[provider-marvis] 注册 UI 失败: ${e.message}`);
    }

    const appKey = APP_KEY[process.platform];
    ctx.logger.info(
      appKey
        ? `[provider-marvis] 已加载（${process.platform}/${process.arch}）`
        : `[provider-marvis] 不支持当前平台: ${process.platform}`,
    );
  }

  /**
   * 凭据文件放在插件数据目录（ctx.storage.dataDir / ctx.plugin.dataDir）。
   * 旧版本写在安装目录的 creds.json 会被一次性迁移过来（0600），
   * 避免继续违反「数据不写安装目录」的约定。
   */
  _resolveCredsPath(ctx) {
    try {
      const dataDir = ctx.storage?.dataDir || ctx.plugin?.dataDir || '';
      if (!dataDir) return undefined;
      const target = path.join(dataDir, 'creds.json');
      const legacyDir = ctx.plugin?.dir;
      if (legacyDir) {
        const legacy = path.join(legacyDir, 'creds.json');
        if (!fs.existsSync(target) && fs.existsSync(legacy)) {
          try {
            fs.copyFileSync(legacy, target);
            fs.chmodSync(target, 0o600);
            fs.unlinkSync(legacy);
          } catch (e) {
            ctx.logger.warn(`[provider-marvis] 旧凭据迁移失败: ${e.message}`);
          }
        }
      }
      return target;
    } catch {
      return undefined;
    }
  }

  /** 把凭据同时写入插件设置和文件（两处冗余，任一处可用） */
  async _persistCreds(acct) {
    const normalized = normalizeStored(acct);
    if (!normalized) return;
    this._savedCreds = normalized;
    try {
      await this.ctx?.storage?.setValue?.('credentials', normalized);
    } catch {}
    try {
      this.credStore.save(acct);
    } catch {}
  }

  /**
   * 登录相关 RPC（供前端「添加供应商」流程调用）。
   *
   * 三个方法配合使用：
   *   marvis_login_start   → 返回授权 URL（同时用系统浏览器打开），并把 state 暂存
   *   marvis_login_submit  → 用户粘回回调 URL，换 token，**返回可直接填入 apiKey 的 JSON**
   *   marvis_login_status  → 查询当前登录状态 / token 剩余有效期
   */
  _registerLoginRpc(ctx) {
    const pending = new Map(); // state → { loginType, guid, at }

    ctx.rpc.register({
      /**
       * 开始登录。
       * @param {{ loginType?: 'QC'|'WX', openBrowser?: boolean }} args
       * @returns {{ ok, loginType, guid, state, url, hint }}
       */
      marvis_login_start: async (args = {}) => {
        const loginType = args.loginType === 'WX' ? 'WX' : 'QC';
        const guid = login.newDeviceGuid();
        const url = login.authorizeUrl(loginType, guid);

        /* state：QQ 是随机小数（在 URL 里），微信是 guid —— 都从 URL 里回读 */
        let state = '';
        try {
          state = new URL(url).searchParams.get('state') || '';
        } catch {}
        pending.set(state || guid, { loginType, guid, at: Date.now() });

        /* 默认用系统浏览器打开（不用 Playwright）；失败不阻断，返回 URL 让用户手点 */
        let opened = false;
        if (args.openBrowser !== false) {
          try {
            await login.openInBrowser(url);
            opened = true;
          } catch (e) {
            ctx.logger.warn(`[provider-marvis] 打开浏览器失败: ${e.message}`);
          }
        }

        return {
          ok: true,
          loginType,
          guid,
          state: state || guid,
          url,
          opened,
          hint:
            loginType === 'QC'
              ? '用 QQ 扫码授权。完成后浏览器会跳到 yybadaccess.3g.qq.com，请把**地址栏的完整 URL** 复制回来。'
              : '用微信扫码授权。完成后浏览器会跳到 yybadaccess.3g.qq.com，请把**地址栏的完整 URL** 复制回来。',
        };
      },

      /**
       * 提交回调 URL，换取登录态。
       * @param {{ callbackUrl: string, guid?: string, loginType?: string }} args
       * @returns {{ ok, credentials, hint }}  credentials 是可直接写入 apiKey 的 JSON 字符串
       */
      marvis_login_submit: async (args = {}) => {
        const raw = String(args.callbackUrl || '').trim();
        if (!raw) throw new Error('请粘贴回调地址');

        const cb = login.parseCallback(raw);
        if (!cb) {
          throw new Error('无法从粘贴内容里识别授权码。请复制浏览器地址栏的完整 URL');
        }

        /* 优先用 start 阶段记录的 guid（换 code 必须与授权时一致） */
        const key = cb.state || args.guid || '';
        const rec = pending.get(key) || pending.get(args.guid || '');
        const guid = (rec && rec.guid) || args.guid;
        const loginType = (rec && rec.loginType) || cb.loginType || args.loginType || 'QC';

        if (!guid) {
          throw new Error('缺少设备 guid：请先调用 marvis_login_start 再提交回调');
        }

        const acct = await login.exchangeCode(cb.code, loginType, guid, cb.state);
        pending.delete(key);

        /* ⚠ 必须先落盘再做别的：code 是一次性的，丢了就只能重新扫码 */
        await this._persistCreds({ ...acct, guid: acct.guid || guid });

        const credentials = {
          openid: acct.openid,
          access: acct.accessToken,
          refreshToken: acct.refreshToken,
          guid: acct.guid || guid,
          loginType: acct.loginType,
          expiresAt: acct.expiresAt,
          nickname: acct.nickname || '',
        };

        return {
          ok: true,
          credentials: JSON.stringify(credentials),
          info: {
            openid: acct.openid,
            nickname: acct.nickname || '',
            loginType: acct.loginType,
            expiresAt: new Date(acct.expiresAt).toISOString(),
            hasRefreshToken: !!acct.refreshToken,
          },
          hint: '把 credentials 的值整个填进供应商的 API Key 输入框。之后 token 过期会自动续期。',
        };
      },

      /** 查询当前登录状态（不需要传 apiKey，读插件已存的凭据） */
      marvis_login_status: async () => {
        /* 顺带报告签名库状态：UI 可以据此提示用户装 Marvis 或手动放库 */
        let signer = null;
        try {
          signer = this.signer.diagnostics();
        } catch (e) {
          signer = { error: String(e.message || e) };
        }

        const c = this._savedCreds;
        if (!c) return { ok: true, signedIn: false, signer };
        const left = c.expiresAt ? c.expiresAt - Date.now() : 0;
        return {
          ok: true,
          signedIn: true,
          openid: c.openid,
          nickname: c.nickname || '',
          loginType: c.loginType,
          expiresAt: c.expiresAt || null,
          expiresInMinutes: c.expiresAt ? Math.round(left / 60000) : null,
          canRefresh: !!c.refreshToken,
          needsRefresh: !!c.expiresAt && left < 5 * 60_000,
          signer,
        };
      },

      /** 重新扫描签名库（用户刚装了 Marvis 或手动放了库之后调用） */
      marvis_rescan_lib: async () => {
        /* 清掉缓存让下次 resolveLib 重新走一遍 */
        this.signer.libPath = null;
        this.signer.libSource = null;
        const d = this.signer.diagnostics();
        return { ok: true, signer: d };
      },

      /** 退出登录：清掉已存凭据 */
      marvis_logout: async () => {
        this._savedCreds = null;
        try {
          await this.ctx?.storage?.setValue?.('credentials', null);
        } catch {}
        try {
          this.credStore.clear();
        } catch {}
        return { ok: true };
      },

      /** 手动触发一次续期（UI 上的「刷新 token」按钮） */
      marvis_refresh: async () => {
        const c = this._savedCreds;
        if (!c) throw new Error('尚未登录');
        if (!c.refreshToken) throw new Error('没有 refresh token，无法续期');
        const next = await login.refreshToken({
          openid: c.openid,
          accessToken: c.access,
          refreshToken: c.refreshToken,
          loginType: c.loginType,
          guid: c.guid,
        });
        await this._persistCreds({ ...next, guid: c.guid });
        return { ok: true, expiresAt: next.expiresAt };
      },

      /**
       * 查询账户余额（令牌钱包）。
       *
       * 上游把额度叫「token」，但是**计费 token**：
       * cache_read×0 + (input+output)×0.5，所以 1000 万额度
       * ≈ 2000 万~5000 万真实 token（看缓存命中率）。
       *
       * @param {{ fresh?: boolean }} args  fresh=true 跳过 30s 缓存强制拉取
       */
      marvis_quota: async (args = {}) => {
        const c = this._savedCreds;
        if (!c) return { ok: false, error: '尚未登录' };

        /* 30s 缓存：面板轮询不该每次都打上游 */
        const TTL = 30_000;
        const now = Date.now();
        if (!args.fresh && this._quota && now - this._quotaAt < TTL) {
          return { ok: true, cached: true, quota: this._quota };
        }

        try {
          const q = await login.fetchWallet({
            openid: c.openid,
            accessToken: c.access,
            loginType: c.loginType,
            guid: c.guid,
          });
          this._quota = q;
          this._quotaAt = now;
          return { ok: true, cached: false, quota: q };
        } catch (e) {
          /* 失败不缓存，但把错误抛给 UI 显示 */
          return { ok: false, error: String(e.message || e).slice(0, 300), quota: this._quota || null };
        }
      },

      /** 本次启动以来的请求统计（不持久化） */
      marvis_stats: async () => ({
        ok: true,
        stats: this.adapter.statsSnapshot(),
      }),
    });
  }

  async _initSigner() {
    const appKey = APP_KEY[process.platform];
    if (!appKey) throw new Error(`不支持的平台: ${process.platform}`);

    /* Go 二进制随包分发（我们自己的资产） */
    const bin = this.signer.resolveBin();
    if (!fs.existsSync(bin)) {
      throw new Error(
        `缺少 signer 二进制: ${bin}\n` +
          `插件包未包含 ${process.platform}-${process.arch} 的签名组件。`,
      );
    }
    /*
     * 签名库不随包分发 —— 运行时从本机 Marvis 客户端定位。
     * 找不到时 signer.init() 会抛出带手工指引的错误（LIB_NOT_FOUND）。
     */
    const libInfo = this.signer.resolveLib();
    if (!libInfo) {
      const err = new Error('未找到 Marvis 签名库');
      err.code = 'LIB_NOT_FOUND';
      err.guide = this.signer.diagnostics().guide;
      throw err;
    }

    const r = await this.signer.init(appKey, CLIENT_VERSION);
    if (!r || typeof r.rc !== 'number') throw new Error(`beacon_init 返回异常: ${JSON.stringify(r)}`);

    const qimei = await this.signer.waitQimei(20000);
    this.adapter.qimeiCache = qimei;
    this.adapter.qimeiAt = Date.now();
    return qimei;
  }

  /** 适配器在签名前调用，确保 signer 已就绪 */
  async ensureReady() {
    if (this.initPromise) await this.initPromise;
    if (this.initError) throw this.initError;
  }

  async onUnload() {
    if (this.signer) this.signer.shutdown();
  }
}

module.exports = MarvisProviderPlugin;
module.exports.default = MarvisProviderPlugin;
module.exports.MarvisProviderPlugin = MarvisProviderPlugin;
module.exports.MarvisAdapter = MarvisAdapter;
