#!/usr/bin/env node
/**
 * 打包 signer 组件到 signer/{bin,lib}/<platform>/
 *
 * 做的事：
 *   1. 编译 Go signer（当前平台）
 *   2. 复制 Beacon 动态库 + framework 到 lib/
 *   3. 修正 rpath 指向同目录，并**重新签名**（install_name_tool 会破坏签名，
 *      不重签会被系统 SIGKILL，退出码 137）
 *
 * 用法：
 *   node scripts/build-signer.js                 # 用默认路径找 Beacon 库
 *   node scripts/build-signer.js --lib <dylib>   # 指定 dylib
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GO_SRC = path.join(ROOT, 'signer-go');
const SIGNER_ROOT = path.join(ROOT, 'signer');

const GO_BIN =
  process.env.GO_BIN ||
  ['/usr/local/bin/go', '/opt/homebrew/bin/go', '/usr/bin/go'].find((p) => fs.existsSync(p)) ||
  'go';

function log(m) {
  console.log(`[build-signer] ${m}`);
}

function platformDir() {
  return `${process.platform}-${process.arch}`;
}

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function findLib() {
  /* 只有显式 --lib 才打包库。默认不复制：插件运行时自己扫描本机 Marvis 客户端，
     复制进来反而会变成一份可能过期的快照。 */
  const i = process.argv.indexOf('--lib');
  if (i >= 0) return process.argv[i + 1];
  return null;
}

/* ------------------------------ Windows ------------------------------ */

/**
 * Windows 不编译 Go：官方客户端的 `beacon_napi.node` 本身就能在 Node/Electron
 * 里签名（Windows 没有 macOS 的 CFBundle 问题）。构建脚本只负责把 addon
 * 从已安装的 Marvis 客户端复制到 signer/lib/win32-x64/。
 */
function windowsMarvisRoots() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return [
    path.join(pf, 'Tencent', 'Marvis'),
    path.join(pf86, 'Tencent', 'Marvis'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Marvis'),
    // 本机实际安装位置（非默认盘）
    'D:\\Program Files\\Tencent\\Marvis',
  ].filter(Boolean);
}

function compareVersions(a, b) {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 返回 { addon, version } 或 null */
function findWindowsAddon() {
  const i = process.argv.indexOf('--addon');
  if (i >= 0 && process.argv[i + 1]) {
    return { addon: process.argv[i + 1], version: '' };
  }
  // 兼容旧的 --lib 参数
  const j = process.argv.indexOf('--lib');
  if (j >= 0 && process.argv[j + 1]) {
    return { addon: process.argv[j + 1], version: '' };
  }

  const roots = windowsMarvisRoots();
  for (const root of roots) {
    for (const p of [
      path.join(root, 'beacon_napi.node'),
      path.join(root, 'win32-native', 'beacon_napi.node'),
    ]) {
      if (fs.existsSync(p)) return { addon: p, version: '' };
    }
  }

  for (const root of roots) {
    const appDir = path.join(root, 'Application');
    if (!fs.existsSync(appDir)) continue;
    let versions = [];
    try {
      versions = fs
        .readdirSync(appDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .filter((v) => /^\d+(\.\d+)+$/.test(v))
        .sort(compareVersions)
        .reverse();
    } catch {
      continue;
    }
    for (const v of versions) {
      const p = path.join(appDir, v, 'win32-native', 'beacon_napi.node');
      if (fs.existsSync(p)) return { addon: p, version: v };
    }
  }
  return null;
}

function buildWindows(libDir) {
  log(`Windows：使用官方 beacon_napi.node（不编译 Go）`);
  const found = findWindowsAddon();
  if (!found) {
    log('❌ 未找到 beacon_napi.node');
    log('   请先安装 Windows 版 Marvis 客户端，或用 --addon <path> 指定：');
    log('     node scripts/build-signer.js --addon "C:\\...\\win32-native\\beacon_napi.node"');
    log('   搜索过的目录：');
    for (const root of windowsMarvisRoots()) log(`     ${path.join(root, 'Application', '<版本>', 'win32-native')}`);
    process.exit(1);
  }

  const srcScript = path.join(ROOT, 'src', 'signer-win.js');
  if (!fs.existsSync(srcScript)) {
    log(`❌ 缺少签名脚本: ${srcScript}`);
    process.exit(1);
  }

  const dst = path.join(libDir, 'beacon_napi.node');
  log(`复制 addon: ${found.addon}`);
  fs.copyFileSync(found.addon, dst);

  /**
   * qimei.dll 是 addon 运行时动态加载的依赖（不在 PE 导入表里）。
   * 只复制 beacon_napi.node 时 init 会返回 0，但 getQimei() 永远为空 ——
   * 这是一个很隐蔽的坑，必须一起复制。
   */
  const srcQimei = path.join(path.dirname(found.addon), 'qimei.dll');
  if (fs.existsSync(srcQimei)) {
    const dstQimei = path.join(libDir, 'qimei.dll');
    log(`复制 qimei.dll: ${srcQimei}`);
    fs.copyFileSync(srcQimei, dstQimei);
  } else {
    log(`⚠️  未找到 qimei.dll（应与 beacon_napi.node 同目录）`);
    log(`   addon 会 init 成功但 qimei 恒为空，请用 --addon 指向完整 win32-native 目录`);
  }

  // VERSION 供 index.js 拼 clientVersion（可用 MARVIS_CLIENT_VERSION 覆盖）
  if (found.version) {
    fs.writeFileSync(path.join(libDir, 'VERSION'), `${found.version}\n`, 'utf-8');
    log(`客户端版本: ${found.version}`);
  }

  log(`✅ 完成`);
  log(`   addon: ${dst}`);
  log(`   signer: ${srcScript}`);
}

/* ------------------------------ 主流程 ------------------------------ */

const pd = platformDir();
const binDir = path.join(SIGNER_ROOT, 'bin', pd);
const libDir = path.join(SIGNER_ROOT, 'lib', pd);
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(libDir, { recursive: true });

if (process.platform === 'win32') {
  buildWindows(libDir);
  process.exit(0);
}

/* 1. 编译 Go */
const outBin = path.join(binDir, process.platform === 'win32' ? 'marvis-signer.exe' : 'marvis-signer');
log(`编译 Go signer → ${outBin}`);
sh(GO_BIN, ['build', '-trimpath', '-ldflags=-s -w', '-o', outBin, '.'], {
  cwd: GO_SRC,
  env: { ...process.env, CGO_ENABLED: '1' },
});

/* 2. 复制 Beacon 库（仅 --lib 显式指定时） */
const srcLib = findLib();
if (!srcLib) {
  log('跳过复制签名库（运行时由插件自动扫描本机 Marvis 客户端）');
  log('如需随包放一份库做调试，用 --lib <path> 显式指定。');
  log(`✅ Go 二进制已编译: ${outBin}`);
  process.exit(0);
}

const isMac = process.platform === 'darwin';
const libName = process.platform === 'win32' ? 'beacon_wrapper.dll' : isMac ? 'libbeacon_wrapper.dylib' : 'libbeacon_wrapper.so';
const dstLib = path.join(libDir, libName);

log(`复制 Beacon 库: ${srcLib}`);
fs.copyFileSync(srcLib, dstLib);

/* macOS 还要复制 framework（dylib 依赖它） */
if (isMac) {
  /* framework 可能位置：
     - 官方 app：Contents/Frameworks/BeaconAPI_Base.framework
     - 解包目录：dylib 同级的 BeaconAPI_Base.framework
     从 dylib 路径向上逐级探测。 */
  const probes = [];
  let dir = path.dirname(srcLib);
  for (let i = 0; i < 5; i++) {
    probes.push(path.join(dir, 'BeaconAPI_Base.framework'));
    probes.push(path.join(dir, 'Frameworks', 'BeaconAPI_Base.framework'));
    dir = path.dirname(dir);
  }
  const fw = probes.find((p) => fs.existsSync(p));
  if (fw) {
    const dstFw = path.join(libDir, 'BeaconAPI_Base.framework');
    log(`复制 framework: ${fw}`);
    fs.cpSync(fw, dstFw, { recursive: true, dereference: false });
  } else {
    log(`⚠️  未找到 BeaconAPI_Base.framework，dylib 可能加载失败`);
  }

  /* 3. 修正 rpath → 同目录，然后重签 */
  try {
    log('修正 rpath 并重新签名');
    execFileSync('install_name_tool', ['-add_rpath', '@loader_path', dstLib], { stdio: 'ignore' });
  } catch {
    /* 已存在则忽略 */
  }
  try {
    log('重签 dylib（install_name_tool 破坏签名，不重签会被 SIGKILL）');
    sh('codesign', ['--force', '--sign', '-', dstLib]);
    /* framework 不能用 --deep（根目录有 Contents 外的内容会被判 unsealed）；
       先签内部的二进制，再签整个 framework。 */
    const dstFw = path.join(libDir, 'BeaconAPI_Base.framework');
    if (fs.existsSync(dstFw)) {
      const inner = path.join(dstFw, 'Versions', 'A', 'BeaconAPI_Base');
      if (fs.existsSync(inner)) sh('codesign', ['--force', '--sign', '-', inner]);
      try {
        sh('codesign', ['--force', '--sign', '-', dstFw]);
      } catch {
        /* framework 签名失败不致命：dylib 已签，且插件不依赖 framework 的签名 */
      }
    }
    sh('codesign', ['--force', '--sign', '-', outBin]);
  } catch (e) {
    log(`⚠️  重签失败: ${e.message}`);
  }
}

log(`✅ 完成`);
log(`   bin: ${outBin}`);
log(`   lib: ${dstLib}`);
