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
  ['/Users/donggua/work/workbuddy/.tools/go/bin/go', '/usr/local/bin/go', '/opt/homebrew/bin/go'].find((p) =>
    fs.existsSync(p),
  ) ||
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

/** 找 Beacon 库的默认位置 */
function defaultLibCandidates() {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Marvis.app/Contents/Resources/bin/libbeacon_wrapper.dylib',
      path.join(require('os').homedir(), 'Applications/Marvis.app/Contents/Resources/bin/libbeacon_wrapper.dylib'),
      // 开发机上的解包目录
      '/Users/donggua/work/workbuddy/marvis-analysis/mac-native/libbeacon_wrapper.dylib',
    ];
  }
  if (process.platform === 'win32') {
    return [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Marvis', 'beacon_wrapper.dll'),
      'C:\\Program Files\\Marvis\\beacon_wrapper.dll',
    ];
  }
  return [];
}

function findLib() {
  const i = process.argv.indexOf('--lib');
  if (i >= 0) return process.argv[i + 1];
  for (const p of defaultLibCandidates()) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/* ------------------------------ 主流程 ------------------------------ */

const pd = platformDir();
const binDir = path.join(SIGNER_ROOT, 'bin', pd);
const libDir = path.join(SIGNER_ROOT, 'lib', pd);
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(libDir, { recursive: true });

/* 1. 编译 Go */
const outBin = path.join(binDir, process.platform === 'win32' ? 'marvis-signer.exe' : 'marvis-signer');
log(`编译 Go signer → ${outBin}`);
sh(GO_BIN, ['build', '-o', outBin, '.'], {
  cwd: GO_SRC,
  env: { ...process.env, CGO_ENABLED: '1' },
});

/* 2. 复制 Beacon 库 */
const srcLib = findLib();
if (!srcLib) {
  log('⚠️  未找到 libbeacon_wrapper.dylib');
  log(`   请用 --lib <path> 指定，或把官方库放到以下任一位置：`);
  for (const p of defaultLibCandidates()) log(`     ${p}`);
  log(`   Go 二进制已编译好，缺库时插件会明确报错。`);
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
