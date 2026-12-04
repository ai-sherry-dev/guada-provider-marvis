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

const { SignerClient } = require('./src/signer-client');
const { MarvisAdapter } = require('./src/adapter');

/** Beacon appKey（各平台不同，来自官方客户端 resources/.env） */
const APP_KEY = {
  darwin: '0MAC06Y3ZMNM1MH4',
  win32: '0WIN06Y06DKV1IUQ',
  linux: '0MAC06Y3ZMNM1MH4',
};

const CLIENT_VERSION = '1.60.1111';

class MarvisProviderPlugin {
  constructor() {
    this.manifest = require('./manifest.json');
    this.signer = null;
    this.adapter = null;
    this.initPromise = null;
    this.initError = null;
  }

  async onLoad(api) {
    this.signer = new SignerClient({
      rootDir: path.join(__dirname, 'signer'),
      timeout: Number(process.env.MARVIS_SIGNER_TIMEOUT_MS || 30000),
    });
    this.adapter = new MarvisAdapter({ signer: this.signer, clientVersion: CLIENT_VERSION });

    /* 异步初始化，不阻塞插件加载 */
    this.initPromise = this._initSigner().catch((e) => {
      this.initError = e;
      api.log?.warn?.(`[provider-marvis] signer 初始化失败: ${e.message}`);
    });

    api.registerProtocolAdapter({
      protocol: 'marvis',
      displayName: '腾讯 Marvis',
      capabilities: { streaming: true, tools: true, vision: true, reasoning: true },
      adapter: this.adapter,
    });

    const appKey = APP_KEY[process.platform];
    api.log?.info?.(
      appKey
        ? `[provider-marvis] 已加载（${process.platform}/${process.arch}）`
        : `[provider-marvis] 不支持当前平台: ${process.platform}`,
    );
  }

  async _initSigner() {
    const appKey = APP_KEY[process.platform];
    if (!appKey) throw new Error(`不支持的平台: ${process.platform}`);

    const { bin, lib } = this.signer.resolvePaths();
    if (!fs.existsSync(bin)) {
      throw new Error(
        `缺少 signer 二进制: ${bin}\n` +
          `插件包未包含 ${process.platform}-${process.arch} 的签名组件。`,
      );
    }
    if (!fs.existsSync(lib)) {
      throw new Error(
        `缺少 Beacon 动态库: ${lib}\n` +
          `插件包未包含 ${process.platform}-${process.arch} 的 Beacon 库。`,
      );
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
module.exports.MarvisProviderPlugin = MarvisProviderPlugin;
