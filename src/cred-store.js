/**
 * 凭据持久化
 *
 * 登录换来的 token 必须落盘，否则：
 *   - 进程重启后丢失（只能重新扫码）
 *   - 调试时只打印片段，完整值找不回来
 *
 * 存储位置（按优先级）：
 *   1. MARVIS_CREDS_PATH 环境变量
 *   2. <插件数据目录>/creds.json（ctx.storage.dataDir，权限 0600）
 *
 * ⚠ 文件含 refresh_token，权限设为 0600。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

function defaultPath() {
  if (process.env.MARVIS_CREDS_PATH) return process.env.MARVIS_CREDS_PATH;
  const base = process.env.USERDATA_DIR || path.join(os.homedir(), '.guada');
  return path.join(base, 'plugins-data', 'provider-marvis', 'creds.json');
}

class CredStore {
  constructor(filePath) {
    this.filePath = filePath || defaultPath();
    this.cache = null;
  }

  /** 读凭据；不存在返回 null */
  load() {
    if (this.cache) return this.cache;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const j = JSON.parse(raw);
      if (j && j.openid && j.accessToken) {
        this.cache = j;
        return j;
      }
    } catch {
      /* 不存在或损坏 */
    }
    return null;
  }

  /** 写凭据（自动 chmod 600） */
  save(acct) {
    const data = {
      openid: acct.openid,
      accessToken: acct.accessToken,
      refreshToken: acct.refreshToken || '',
      guid: acct.guid || '',
      loginType: acct.loginType || '1',
      expiresAt: acct.expiresAt || 0,
      nickname: acct.nickname || '',
      updatedAt: Date.now(),
    };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {}
    this.cache = data;
    return data;
  }

  clear() {
    this.cache = null;
    try {
      fs.unlinkSync(this.filePath);
    } catch {}
  }

  /** 转成 apiKey 需要的 JSON 字符串 */
  toApiKey(acct) {
    const a = acct || this.load();
    if (!a) return '';
    return JSON.stringify({
      openid: a.openid,
      access: a.accessToken,
      refreshToken: a.refreshToken,
      guid: a.guid,
      loginType: a.loginType,
      expiresAt: a.expiresAt,
    });
  }
}

module.exports = { CredStore, defaultPath };
