/**
 * mihomo（Clash.Meta）进程生命周期：二进制文件准备、配置
 * 生成、就绪检查，以及本地 Clash API。
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { stringify as stringifyYaml } from 'yaml';
import { sanitizeVlessEncryption } from './vless.js';

export const CORE_VERSION = 'v1.19.33';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 旧版本把运行数据放在包目录下，升级后需要从这里搬走。 */
export const LEGACY_DATA_DIR = path.join(PLUGIN_ROOT, '.data');
/**
 * 运行数据放在用户目录，不放在包目录：包目录在升级时会被整体替换，
 * 放在里面等于每次升级都丢掉订阅和节点凭据。Windows 没有 Unix 权限位，
 * 用户目录默认 ACL 就是「仅本人」，比在包目录里 chmod 更可靠。
 * 部署方可用 DSH_TUNNEL_DATA_DIR 覆盖到自定义位置。
 */
export const DATA_DIR = process.env.DSH_TUNNEL_DATA_DIR
  ?? path.join(os.homedir(), '.dsh', 'tunnel');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.yaml');
export const CORE_PATH = path.join(DATA_DIR, 'mihomo');

const MAX_ARCHIVE_BYTES = 80 * 1024 * 1024;
const CORE_DOWNLOAD_ROOT = `https://github.com/MetaCubeX/mihomo/releases/download/${CORE_VERSION}`;

// 各平台内核压缩包的官方 SHA256（来自 GitHub release 资产的 digest 字段）。
// 下载后必须逐字节比对，防止供应链投毒。
const CORE_SHA256 = {
  'linux-x64': '386508bfb1c72c43b6a0eda73708ecdce82546581b0ebcb16366c53757c622b6',
  'linux-arm64': 'ba408b317080ee265c46cb923a50018c1b82cbd708551cdd46a1e3e307396187',
};

/**
 * npm 平台包（@pkgship/mihomo-<os>-<arch>）里二进制的 SHA256。
 *
 * 与 CORE_SHA256 的区别：CORE_SHA256 钉的是「Linux 回退下载路径」里 GitHub
 * release 压缩包的 digest；这张表钉的是「Windows / macOS / Android 直接走
 * npm 包」时，包里那个已解压二进制的字节。二者都是内容级校验，只是数据源
 * 不同 —— 前者 pin 压缩包，后者 pin 裸二进制。
 *
 * 值来源：下载各平台 @pkgship/mihomo-*@1.19.33 tarball，解压出 bin/ 下的
 * 二进制后逐字节算 sha256，再与官方 GitHub release v1.19.33 对应 asset
 * 解压出的二进制比对一致后填入。
 *
 * 对应官方 asset（逐字节核对一致）：
 *   win32-x64      -> mihomo-windows-amd64-v1.19.33.zip
 *   win32-arm64    -> mihomo-windows-arm64-v1.19.33.zip
 *   darwin-x64     -> mihomo-darwin-amd64-v1.19.33.gz
 *   darwin-arm64   -> mihomo-darwin-arm64-v1.19.33.gz
 *   android-arm64  -> mihomo-android-arm64-v8-v1.19.33.gz
 *   linux-x64      -> mihomo-linux-amd64-compatible-v1.19.33.gz（见下）
 *   linux-arm64    -> mihomo-linux-arm64-v1.19.33.gz
 *
 * 为什么包含 linux：Linux 有两条内核来源 —— CORE_PATH 缓存（由 CORE_SHA256
 * 校验 .gz 后解压写入）和 npm 平台包（@pkgship/mihomo-linux-* 已作为可选依赖
 * 安装）。后者在 CORE_PATH 不存在时会被 packagedCorePath() 命中，是一条真实
 * 路径，若不 pin 就成了校验盲区。
 *
 * 注意 linux-x64 的两份二进制并不相同：npm 平台包里是**普通 amd64 变体**，
 * 而 coreAssetName() 下载的是 **compatible 变体**。所以下面这张 npm 表里
 * linux-x64 填的是普通 amd64 的 hash，下载缓存的那份在 DOWNLOADED_CORE_SHA256。
 */
const PACKAGED_CORE_SHA256 = {
  'win32-x64': '1cde41cfffd3de0aedad63c0a8515e1ce5eea507e8133aed0f637d316c93800a',
  'win32-arm64': '6f6e471b2fea55c54c0d98fc4b559fb06627456ed50febaf7a5572508b225529',
  'darwin-x64': 'f036d657e73f53d3c9171fddf9cf4f559acca9391311292f01d2c7564c299d58',
  'darwin-arm64': 'f3e8ae41397c08cbf900ce1f7c8a168285d29954e9bca5d84d69a2b2561adfe9',
  'android-arm64': 'cfa0be78846bfef7272fe5a73089f8cf0e1f15a6ffb601f5cc809f457f712f67',
  'linux-x64': '09c2cb429cf45fb56884ceb91a0e5b17cc8b2c866c07811bcf75dfb59fef7662',
  'linux-arm64': '8c73570d9a5f388bc2f58eee0b347ccfab84fb3cf1a0f8f2cf5eac7005fbcdc0',
};

/**
 * Linux 下载缓存内核（CORE_PATH）的 SHA256 —— 即 `mihomo -t` 用的那个裸二进制。
 *
 * 为什么需要单独一张表：Linux 的内核有两条来源，二进制并不总是相同。
 * `coreAssetName()` 下载的是 `mihomo-linux-amd64-compatible-*`（compatible 变体），
 * 而 npm 平台包里的 `linux-x64` 是普通 amd64 变体 —— 两者字节不同。
 * 若用同一张表按平台查，会拿 npm 的 pin 去校验下载缓存，导致正常内核被误拒。
 *
 * 实测（v1.19.33）：
 *   linux-x64  下载缓存 817f50b3…  ≠ npm 09c2cb42…
 *   linux-arm64 下载缓存 8c73570d… = npm 8c73570d…（相同，仍列出以免将来分叉时遗漏）
 */
const DOWNLOADED_CORE_SHA256 = {
  'linux-x64': '817f50b3ac6a8b1c4360c5cf2961906057f3a883d970ebbcb0028a01632b620f',
  'linux-arm64': '8c73570d9a5f388bc2f58eee0b347ccfab84fb3cf1a0f8f2cf5eac7005fbcdc0',
};

const PACKAGED_CORES = {
  'linux-x64': '@pkgship/mihomo-linux-amd64',
  'linux-arm64': '@pkgship/mihomo-linux-arm64',
  'darwin-x64': '@pkgship/mihomo-darwin-amd64',
  'darwin-arm64': '@pkgship/mihomo-darwin-arm64',
  'win32-x64': '@pkgship/mihomo-windows-amd64',
  'win32-arm64': '@pkgship/mihomo-windows-arm64',
  'android-arm64': '@pkgship/mihomo-android-arm64',
};

/** 若存在，返回从 npm 包安装的平台二进制文件路径。 */
function packagedCorePath() {
  const packageName = PACKAGED_CORES[`${process.platform}-${process.arch}`];
  if (packageName === undefined) return null;
  // 本地目录安装（Plugin Manager 的 link/file 安装）时插件真实路径不在 profile
  // 的 node_modules 下，createRequire(import.meta.url) 会看不到 profile 安装的
  // @pkgship/mihomo，进而误报「暂不支持自动安装」。profile 环境变量是宿主提供
  // 的稳定锚点；优先按插件自身解析，失败再按 profile 解析。
  const bases = [import.meta.url];
  const profileDir = process.env.DSH_PROFILE_DIR;
  if (typeof profileDir === 'string' && profileDir !== '') {
    bases.push(path.join(profileDir, 'package.json'));
  }
  for (const base of bases) {
    try {
      const requireFromBase = createRequire(base);
      // 1) 插件 package.json 的 optionalDependencies 直接提供平台包时优先；
      // pnpm/npm 都会把当前平台的 optional 包暴露在直接依赖位置（推荐安装形态）。
      try {
        const direct = requireFromBase(packageName);
        if (typeof direct === 'string' && existsSync(direct)) return direct;
      } catch {
        // 继续尝试 meta 包的 optional dependency 解析。
      }
      // 2) 平台二进制也可能是 @pkgship/mihomo 的 optional dependency。
      const metaManifest = requireFromBase.resolve('@pkgship/mihomo/package.json');
      let candidate;
      try {
        candidate = createRequire(metaManifest)(packageName);
      } catch {
        // pnpm 把可选平台包放在 .pnpm 的真实目录旁，而 @pkgship/mihomo 是
        // 符号链接；按符号链接路径解析看不到兄弟包，按 realpath 再试一次。
        candidate = createRequire(realpathSync(metaManifest))(packageName);
      }
      if (typeof candidate === 'string' && existsSync(candidate)) return candidate;
    } catch {
      // 尝试下一个解析基准路径；可选平台包可能未安装。
    }
  }
  return null;
}

/**
 * 判定一个内核文件的「来源」，决定用哪张 pin 表校验。
 *
 * 抽成纯函数是为了可测：`ensureCore` 里依赖文件系统与 npm 解析，很难在
 * 单测里构造，而来源判定恰恰是"用错表就会误拒正常内核"的关键分支。
 *
 * @param {string} target 实际要用的内核路径
 * @param {string | null} packaged npm 平台包解析出的路径（未安装时为 null）
 * @returns {'npm' | 'downloaded'}
 */
export function coreSource(target, packaged) {
  if (packaged === null || packaged === undefined) return 'downloaded';
  return path.resolve(packaged) === path.resolve(target) ? 'npm' : 'downloaded';
}

/**
 * 某平台 + 某来源对应的 pin 值与表名；两张表都没有时返回 null。
 * 导出供测试直接断言"用哪张表"，避免靠错误文案间接推断。
 */
export function expectedSha256(platform, arch, source) {
  const key = `${platform}-${arch}`;
  // 按「文件来源」选表：npm 平台包与 Linux 下载缓存是两份不同的二进制。
  // 返回命中的表名，好让错误文案指向用户真正该改的那张表。
  if (source === 'downloaded') {
    const downloaded = DOWNLOADED_CORE_SHA256[key];
    if (typeof downloaded === 'string') return { digest: downloaded, table: 'DOWNLOADED_CORE_SHA256' };
    // 回落：非 Linux 平台不存在「下载缓存」表项，但它们的 CORE_PATH 里那份
    // 二进制只可能是 npm 包二进制的副本（插件从不主动往那里写别的），
    // 所以用 npm 表校验语义正确。若不回落，Windows/macOS 的缓存内核会
    // 完全不被校验 —— 与 README「所有平台都校验」的声明矛盾。
    const fallback = PACKAGED_CORE_SHA256[key];
    if (typeof fallback === 'string') return { digest: fallback, table: 'PACKAGED_CORE_SHA256' };
    // 两张表都没有：插件不支持的平台，维持既定语义（不校验）。
    return null;
  }
  const packaged = PACKAGED_CORE_SHA256[key];
  return typeof packaged === 'string' ? { digest: packaged, table: 'PACKAGED_CORE_SHA256' } : null;
}

/**
 * 比对实际 digest 与 pin 值，返回是否一致。
 *
 * 抽成纯函数是为了让「成功路径」可测：真实内核是 60MB 二进制，测试里既造不出
 * 它的 hash 恰好等于 pin 的文件，也不该依赖任何本机路径。
 */
export function digestMatches(actual, expected) {
  return typeof actual === 'string' && actual === expected;
}

/**
 * 校验内核二进制是否与钉住的值一致。
 *
 * 校验点是启动前，而不是下载时 —— npm 包里的二进制在 `pnpm install` 时就已经
 * 落到 node_modules，插件只是「找到并使用它」。一旦字节对不上，说明包内容被
 * 改动（投毒或上游重发布），必须拒绝启动。
 *
 * 刻意不使用 digestOf() 的 size:mtime 缓存：安全校验要每次冷读，缓存会留下
 * 「同 size 同 mtime 被替换」的绕过窗口，得不偿失。60MB 冷读约 100ms，连接
 * 场景可接受。
 *
 * @param {string} binaryPath 二进制绝对路径
 * @param {string} [platform] 默认当前平台，测试可注入
 * @param {string} [arch] 默认当前架构，测试可注入
 * @param {'npm'|'downloaded'} [source] 文件来源，决定用哪张 pin 表
 * @param {{ digest: string, table: string } | null} [expectedOverride] 仅测试注入，覆盖查表结果
 * @returns {string | null} 校验失败时返回给用户的错误信息；通过或无需校验则返回 null
 */
export function verifyCoreBinary(binaryPath, platform = process.platform, arch = process.arch, source = 'npm', expectedOverride = null) {
  // expectedOverride 仅供测试注入：真实调用永远查表。有了它，测试才能在不依赖
  // 本机 60MB 内核的前提下真正走一遍「校验通过返回 null」的成功路径。
  const expected = expectedOverride ?? expectedSha256(platform, arch, source);
  // 两张表都没有该平台：插件不支持它，维持既定语义（不校验、不读文件）。
  if (expected === null) return null;
  let actual;
  try {
    actual = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
  } catch (error) {
    // 调用方已经确认文件存在，读失败只可能是权限 / 被占用 / IO 错误。
    // 安全校验不能在这种情况下静默放行 —— fail-open 等于给出一条绕过路径。
    return [
      'mihomo 内核完整性校验无法完成（读取失败），已拒绝启动以保护安全。',
      `平台：${platform}-${arch}`,
      `内核路径：${binaryPath}`,
      `原因：${errorMessage(error)}`,
      '立即解决：确认该文件可读；或设置 DSH_TUNNEL_CORE_PATH 指向一个你自己校验过的 mihomo 可执行文件。',
    ].join('\n');
  }
  if (digestMatches(actual, expected.digest)) return null;
  const lines = [
    'mihomo 内核完整性校验失败（SHA256 不匹配），已拒绝启动以保护安全。',
    `平台：${platform}-${arch}`,
    `内核路径：${binaryPath}`,
    `期望：${expected.digest.slice(0, 12)}…`,
    `实际：${actual.slice(0, 12)}…`,
    `来源：${source === 'downloaded' ? '下载缓存' : 'npm 平台包'}`,
    '可能原因：内核被篡改，或上游重新发布了同版本号的包。',
  ];
  // 缓存内核是插件自己下载/迁移来的，用户手里有它的删除权；把它删掉就能
  // 让插件重新下载一份正确的。npm 包路径不能这么建议 —— 那是依赖树的一部分。
  if (source === 'downloaded') {
    // 各平台的恢复机制不同：Linux 有 GitHub 下载回退，Windows/macOS 没有
    // （coreAssetName() 在非 Linux 直接返回 null），删掉缓存内核后只能回落到
    // npm 平台包。文案不能笼统说「重新下载」，否则用户在 Windows 上会困惑。
    // 用传入的 platform（而非 process.platform）：这个函数支持注入平台以便测试，
    // 文案必须跟着注入的平台走，否则测出来的分支与实际不符。
    const recovery = platform === 'linux'
      ? '插件会重新下载并校验正确版本'
      : '插件会改用 npm 平台包里的内核并重新校验';
    lines.push(`缓存内核自愈：删除 ${binaryPath} 后重新点击连接，${recovery}。`);
    lines.push('若该平台没有可用的 npm 平台包，请改用 DSH_TUNNEL_CORE_PATH 指定内核。');
  }
  lines.push('或设置 DSH_TUNNEL_CORE_PATH 指向一个你自己校验过的 mihomo 可执行文件。');
  lines.push(`长期解决：若确认为上游合法更新，请向本仓库提交 PR 更新 ${expected.table}。`);
  return lines.join('\n');
}

/** 解析内核路径，并尊重调用方传入的覆盖值。 */
export function resolveCorePath(customPath) {
  if (typeof customPath === 'string' && customPath.trim() !== '') return customPath.trim();
  if (existsSync(CORE_PATH)) return CORE_PATH;
  return packagedCorePath() ?? CORE_PATH;
}

/** 返回一个已安装的内核；否则回退到下载 Linux 发布包。 */
export async function ensureCore(customPath, onDownloading, options = {}) {
  const signal = options.signal;
  // 用户通过 DSH_TUNNEL_CORE_PATH 指定的内核：跳过 pin 校验，用户自己对这份
  // 二进制负责。必须在这里提前返回 —— 校验逻辑不能只靠「平台有无 pin」来
  // 猜是不是用户自定义路径，那样会误伤用户自编译的内核。
  if (typeof customPath === 'string' && customPath.trim() !== '') {
    const custom = customPath.trim();
    // 路径必须真实存在：直接返回一个不存在的路径，会在后面 spawn 时退化成一个
    // 与「内核缺失」无关的模糊错误，用户看不出是路径写错了。
    if (!existsSync(custom)) {
      throw new Error(`指定的 mihomo 内核不存在：${custom}。请检查 DSH_TUNNEL_CORE_PATH 或插件配置中的 corePath`);
    }
    return custom;
  }

  const target = resolveCorePath(customPath);
  await cleanupStaleTempFiles().catch(() => {});
  if (existsSync(target)) {
    // 启动前做一次字节级 pin 校验。放在这里而不是 resolveCorePath 里：
    // resolveCorePath 被 publicState() 每 700ms 轮询调用一次，在那里校验会
    // 反复读 60MB 二进制算 hash，拖垮事件循环。
    //
    // 校验要按「文件来源」选 pin：npm 平台包里的二进制与 Linux 下载缓存
    // （compatible 变体解压）可能不是同一份字节，用错表会把正常内核误拒。
    const source = coreSource(target, packagedCorePath());
    const failure = verifyCoreBinary(target, process.platform, process.arch, source);
    if (failure !== null) throw new Error(failure);
    return target;
  }

  const asset = coreAssetName();
  if (asset === null) {
    throw new Error(`暂不支持自动安装 ${process.platform}/${process.arch} 的 mihomo 内核；请设置 DSH_TUNNEL_CORE_PATH 指向已有的 mihomo 可执行文件`);
  }
  onDownloading?.();
  if (signal?.aborted) throw new Error('下载 mihomo 内核已取消');

  const url = `${CORE_DOWNLOAD_ROOT}/${asset}`;
  const timeoutSignal = AbortSignal.timeout(180_000);
  let response;
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': `dsh-tunnel/1.0 (${CORE_VERSION})`, accept: 'application/octet-stream' },
      signal: signal === undefined || signal === null ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]),
    });
  } catch (error) {
    throw new Error(`下载 mihomo 内核失败：${errorMessage(error)}（${url}）`);
  }
  if (signal?.aborted) throw new Error('下载 mihomo 内核已取消');
  if (!response.ok) {
    throw new Error(`下载 mihomo 内核失败：HTTP ${response.status}（${url}）`);
  }

  const compressed = Buffer.from(await response.arrayBuffer());
  if (signal?.aborted) throw new Error('下载 mihomo 内核已取消');
  if (compressed.byteLength === 0 || compressed.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error(`mihomo 内核压缩包大小异常（${compressed.byteLength} 字节）`);
  }

  const expectedSha = CORE_SHA256[`${process.platform}-${process.arch}`];
  if (typeof expectedSha === 'string') {
    const actualSha = createHash('sha256').update(compressed).digest('hex');
    if (actualSha !== expectedSha) {
      throw new Error(`mihomo 内核压缩包校验失败（SHA256 不匹配），已中止下载以保护安全`);
    }
  }

  let binary;
  try {
    binary = gunzipSync(compressed);
  } catch (error) {
    throw new Error(`mihomo 内核解压失败：${errorMessage(error)}`);
  }
  if (binary.byteLength < 1_000_000 || !(binary[0] === 0x7f && binary[1] === 0x45 && binary[2] === 0x4c && binary[3] === 0x46)) {
    throw new Error('下载的 mihomo 内核不是有效的 Linux 可执行文件');
  }

  // 压缩包 pin 只能证明「下载到的 .gz 是官方那份」，不能证明「解压后落盘的裸二进制
  // 就是 pin 住的那份」。两步之间还隔着解压。若只钉压缩包、不钉落盘产物，一旦将来
  // 只更新 CORE_SHA256 而漏更新 DOWNLOADED_CORE_SHA256，就会出现：
  // 本次下载成功 -> 下次连接走 existsSync 分支用裸二进制 pin 校验 -> 失败 -> 提示
  // 删除重下 -> 又下载成功 -> 又失败。这个闭环必须在这里堵死：落盘前先按裸二进制
  // pin 校验内存里的解压结果，与官方 asset 不一致就直接中止，不写坏文件。
  const downloadedExpected = expectedSha256(process.platform, process.arch, 'downloaded');
  if (downloadedExpected !== null) {
    const binarySha = createHash('sha256').update(binary).digest('hex');
    if (!digestMatches(binarySha, downloadedExpected.digest)) {
      throw new Error([
        'mihomo 内核解压后的二进制校验失败（SHA256 不匹配），已中止写入以保护安全。',
        `平台：${process.platform}-${process.arch}`,
        `期望：${downloadedExpected.digest.slice(0, 12)}…`,
        `实际：${binarySha.slice(0, 12)}…`,
        `来源：${CORE_DOWNLOAD_ROOT}/${asset}`,
        '这说明 CORE_SHA256（压缩包）与 DOWNLOADED_CORE_SHA256（裸二进制）两张表不一致，',
        '属于本插件的 pin 维护错误，不是你的问题。请向本仓库提交 issue。',
        '临时绕过：设置 DSH_TUNNEL_CORE_PATH 指向一个你自己校验过的 mihomo 可执行文件。',
      ].join('\n'));
    }
  }

  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  // 临时文件名必须每次唯一：旧连接被重载取消后可能还在写旧临时文件，固定
  // 的 .download 会让新旧下载互相覆盖（PR15-06）。
  const temporary = `${target}.${temporarySuffix()}.download`;
  activeTempFiles.add(temporary);
  try {
    if (signal?.aborted) throw new Error('下载 mihomo 内核已取消');
    await writeFile(temporary, binary, { mode: 0o755 });
    await chmod(temporary, 0o755);
    if (signal?.aborted) throw new Error('下载 mihomo 内核已取消');
    await rename(temporary, target);
  } finally {
    activeTempFiles.delete(temporary);
    await rm(temporary, { force: true }).catch(() => {});
  }
  return target;
}

function coreAssetName() {
  if (process.platform !== 'linux') return null;
  if (process.arch === 'x64') return `mihomo-linux-amd64-compatible-${CORE_VERSION}.gz`;
  if (process.arch === 'arm64') return `mihomo-linux-arm64-${CORE_VERSION}.gz`;
  return null;
}

/** 挑选两个互不相同的空闲回环端口。 */
export async function allocatePorts() {
  const first = await freePort();
  let second = await freePort();
  let attempts = 0;
  while (second === first && attempts++ < 8) second = await freePort();
  return { mixedPort: first, apiPort: second };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (port > 0) resolve(port);
        else reject(new Error('无法分配本地端口'));
      });
    });
  });
}

/**
 * 让中国大陆流量不经过隧道的规则。
 *
 * 这个 harness 在中国大陆使用，而隧道存在的意义是访问那些
 * 从当地访问缓慢或不可达的服务。每一条被送进隧道的国内请求
 * 都要付出双重代价：既消耗订阅流量，又
 * 绕道海外节点去访问一个比出口节点离得更近的服务器。
 * 国内优先的匹配正好扭转这一点 —— GEOSITE,cn 和
 * GEOIP,CN 会在 MATCH 把其余流量都交给节点之前先命中 DIRECT。
 *
 * 顺序很重要：这些规则必须放在回环/私有地址守卫之后、
 * MATCH 之前，否则兜底规则会先把流量抢走。
 */
const CN_DIRECT_RULES = [
  'GEOSITE,cn,DIRECT',
  'GEOIP,CN,DIRECT',
  'GEOSITE,private,DIRECT',
  'GEOIP,private,DIRECT',
];

/**
 * 把用户额外的“走直连”条目转换成 mihomo 规则。
 *
 * GEOSITE,cn 会漏掉那些实际属于国内、但不在
 * 列表里的服务 —— 小型 CDN、公司门户、内网域名。与其要求用户
 * 编写规则语言，配置里直接接受裸 token，并根据每个 token 的形状
 * 选择规则类型：
 *
 * example.com     -> DOMAIN-SUFFIX,example.com,DIRECT（域名后缀规则）
 * .corp.internal  -> DOMAIN-SUFFIX,corp.internal,DIRECT   （前导点会被忽略）
 * 10.20.30.0/24   -> IP-CIDR,10.20.30.0/24,DIRECT,no-resolve（网段规则）
 * 192.168.1.5     -> IP-CIDR,192.168.1.5/32,DIRECT,no-resolve（单个 IP 规则）
 *
 * 既不是主机名也不是地址的条目会被丢弃，而不是
 * 原样传递：一条格式错误的规则会让内核拒绝整份
 * 配置，一个笔误就会变成“隧道启动不了”。
 */
function userDirectRules(extra) {
  if (!Array.isArray(extra)) return [];
  const rules = [];
  const seen = new Set();
  for (const raw of extra) {
    const value = typeof raw === 'string' ? raw.trim().replace(/^\./, '') : '';
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    if (value.includes('/')) {
      const [base, prefix] = value.split('/');
      const version = isIP(base);
      const bits = Number(prefix);
      // 不是整数或超出该地址族范围的前缀
      // 会生成内核拒绝的规则 —— 而且它拒绝的是整份配置，不只是
      // 那一行。测试期间 `1.2.3.4/abc` 和 `2001:db8::1/200` 都到过这里，
      // 也都必须在交给 mihomo 之前被拒绝。
      if (!/^\d{1,3}$/.test(prefix)) continue;
      // /0 会把整族流量钉成直连，隧道等于没开，而界面照样显示"已连接"。
      if (bits === 0) continue;
      if (version === 4 && bits <= 32) {
        rules.push(`IP-CIDR,${base}/${bits},DIRECT,no-resolve`);
      } else if (version === 6 && bits <= 128) {
        rules.push(`IP-CIDR,${base}/${bits},DIRECT,no-resolve`);
      }
      continue;
    }
    if (isIP(value) === 4) {
      rules.push(`IP-CIDR,${value}/32,DIRECT,no-resolve`);
      continue;
    }
    if (isIP(value) === 6) {
      rules.push(`IP-CIDR,${value}/128,DIRECT,no-resolve`);
      continue;
    }
    // 主机名。上面会先做“看起来像 IPv4”的检查，所以 "999.1.1.1" —— 不是
    // 合法地址 —— 会在这里被拒绝，而不会变成一条
    // 永远不会匹配的后缀规则。
    if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(value) && !/^[\d.]+$/.test(value)) {
      rules.push(`DOMAIN-SUFFIX,${value},DIRECT`);
    }
  }
  return rules;
}

/**
 * 把 IPv6 文本展开成 8 个 16 位整数；不是合法 IPv6 时返回 null。
 * 只用于判断 IPv4-mapped，不参与配置生成。
 */
function ipv6Words(value) {
  const halves = value.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const parse = (part) => {
    if (part === '') return [];
    const words = [];
    for (const chunk of part.split(':')) {
      if (chunk.includes('.')) {
        const v4 = chunk.split('.').map((item) => Number(item));
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(chunk)) return null;
        words.push(parseInt(chunk, 16));
      }
    }
    return words;
  };
  const head = parse(halves[0]);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parse(halves[1]);
  if (tail === null) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...Array(fill).fill(0), ...tail];
}

/**
 * 判断 server 是不是 IPv6 字面量地址。
 *
 * 内核的 `ipv6: false` 不只作用于普通流量，也作用于「拨号到代理服务器」：
 * server 是 IPv6 字面量时，它在发包前就报 `dns resolve failed: ip version
 * error`；hosts 钉住也救不了——mihomo 对字面量 server 根本不做解析。
 *
 * 所以这类节点需要把全局 `ipv6` 打开，而打开会同时改变普通域名的 AAAA
 * 解析。这个开关由用户在设置页显式决定，不在生成配置时自动推断。
 *
 * 方括号写法（`[2001:db8::1]`）来自 Clash 订阅，内核同样不接受，所以在
 * 判断前统一剥掉。
 *
 * @param {unknown} server
 * @returns {boolean}
 */
export function isIpv6LiteralServer(server) {
  if (typeof server !== 'string') return false;
  const value = server.trim().replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '');
  if (value === '' || isIP(value) !== 6) return false;
  // IPv4-mapped 地址（::ffff:1.2.3.4，以及 0:0:0:0:0:ffff:1.2.3.4 这类等价展开
  // 写法）在内核里按 IPv4 拨号，ipv6:false 也能连通；把它算成 IPv6 节点会触发
  // 一条"未启用 IPv6"的假提示，还可能诱导用户去打开全局 IPv6。
  const words = ipv6Words(value);
  if (words !== null && words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) return false;
  return true;
}

/** 为传入的节点生成完整的 mihomo 配置。 */
export function buildConfig(nodes, options) {
  const { mixedPort, apiPort, secret, hosts = {}, cnDirect = true, directHosts = [], ipv6 = false } = options;
  let group = 'DSH-TUNNEL';
  const names = new Set(nodes.map((node) => node.name));
  while (names.has(group)) group += '_';
  const hostOverrides = hosts !== null && typeof hosts === 'object' && Object.keys(hosts).length > 0 ? { hosts } : {};
  // 被这一层丢弃 encryption 的节点名：调用方据此提示用户"这个节点为什么连不上"，
  // 而不是让它静默退化成裸 VLESS。
  const droppedEncryption = [];

  const config = {
    'mixed-port': mixedPort,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    mode: 'rule',
    'log-level': 'warning',
    // 由用户在设置页决定：打开后普通域名的 AAAA 解析也会启用，不是只影响
    // IPv6 字面量节点。默认关闭，避免一个节点改变整条链路的解析行为。
    // 只认布尔 true：调用方传 "yes" / 1 之类的值一律按关闭处理，避免一个手滑的
    // 类型让整条链路的解析行为被悄悄改变（Boolean('false') === true 更难查）。
    ipv6: ipv6 === true,
    'external-controller': `127.0.0.1:${apiPort}`,
    secret,
    'unified-delay': true,
    'tcp-concurrent': true,
    profile: { 'store-selected': false, 'store-fake-ip': false },
    // 从内置数据库文件解析 GEOSITE/GEOIP，而不是
    // 从远程 rule-provider 拉取：连接时隧道可能正是唯一可用的通路，
    // 所以一个必须先下载才能用的规则集
    // 是不可靠的。
    'geodata-mode': true,
    ...hostOverrides,
    // 内核解析 proxies 时是整份数组一起校验的：任何一个 proxy 的 encryption
    // 形状不对（密钥被截断、base64 的 `+` 被 URL 解码成空格、面板写坏了），
    // 整份配置都会被拒绝，用户连一个节点都用不了。节点可以从 Clash 订阅、
    // 旧 state.json 或调用方直接构造进入这里，绕过 parseVless 的校验，所以
    // 这一层必须自己兜底。
    proxies: nodes.map((node) => {
      const proxy = { ...node };
      // 内核按**精确小写**匹配 proxy 类型（adapter/outbound/parser.go 的 switch）：
      // `VLESS` / `Vless` / `SS` 一律报 `unsupport proxy type` 并让整份配置加载
      // 失败。parseClash 会把 type 归一化，但这一层还会收到来自 state.json
      // （手工编辑、旧版本残留）或调用方直接构造的节点，那里的 type 不保证小写。
      // 在这里统一归一化：既让下面的 encryption 兜底真正生效，也避免内核因为
      // 一个大小写字母拒绝整份配置。
      if (typeof proxy.type === 'string') proxy.type = proxy.type.trim().toLowerCase();
      // Clash 订阅里 IPv6 字面量可能带方括号（server: "[2001:db8::1]"），内核
      // 只接受裸地址：不剥掉，内核会把它当域名去解析，节点永远连不上。
      // 只处理真正的 IPv6 字面量——"[example.com]" 不是方括号地址，不该被改写。
      if (typeof proxy.server === 'string') {
        const bracketed = proxy.server.match(/^\[(.*)\]$/);
        if (bracketed !== null && isIP(bracketed[1]) === 6) proxy.server = bracketed[1];
      }
      // `encryption` 是 VLESS 专属字段；trojan/ss 等节点上即使带了它，内核也
      // 不会解析。对所有类型一视同仁地删字段并告警，会把正常节点说成"加密参数
      // 内核不接受"。
      // 上面已经把 type 归一化成小写，这里直接用相等判断即可。
      if (proxy.type === 'vless' && 'encryption' in proxy) {
        const raw = proxy.encryption;
        const safe = sanitizeVlessEncryption(raw);
        if (safe === undefined) {
          delete proxy.encryption;
          // null / 空串是"字段在但没有值"，内核同样当作不加密；删掉即可，
          // 不能把它算成"内核不接受"，否则会给正常节点发一条误导性的警告。
          if (typeof raw === 'string' && raw.trim() !== '') droppedEncryption.push(node.name);
        } else {
          proxy.encryption = safe;
        }
      }
      return proxy;
    }),
    'proxy-groups': [{ name: group, type: 'select', proxies: nodes.map((node) => node.name) }],
    rules: [
      'DOMAIN-SUFFIX,localhost,DIRECT',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
      'IP-CIDR6,::1/128,DIRECT,no-resolve',
      'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
      // 国内流量走直连；只有剩下的流量才会到达节点。
      ...(cnDirect ? CN_DIRECT_RULES : []),
      // 用户额外条目放在最后，这样即使数据库把某个站点判为海外，
      // 也仍可把它固定为 DIRECT，而无需修改规则集本身。
      ...userDirectRules(directHosts),
      `MATCH,${group}`,
    ],
  };
  return { text: stringifyYaml(config, { lineWidth: 0 }), group, droppedEncryption };
}


// ---------------------------------------------------------------------------
// 中国直连规则集的地理数据准备
// ---------------------------------------------------------------------------
//
// `GEOSITE,cn` 和 `GEOIP,CN` 需要 mihomo 的规则数据库放在内核旁边：
// DATA_DIR 下的 GeoSite.dat 和 GeoIP.dat。内核首次启动时会
// 自己下载它们，但那次下载恰恰是本插件无法依赖的
// 东西 —— 伸手去够隧道开关的用户，本身所处的网络就可能
// 正好无法访问官方源，而一次下到一半的
// 下载会让内核无限期等待（实测：GeoSite.dat 已取到，
// GeoIP.dat 停在 0 字节，启动永远没有完成）。
//
// 所以这里改在内核启动之前先准备好数据库：
// 按在中国大陆可用的顺序排列的镜像、每个文件的精确大小下限，
// 以及对等待时间的硬性上限。当所有源都失败时，调用方会关掉
// 中国直连规则并像以前一样连接 —— 降级了，但还能用。

const GEODATA_MIN_BYTES = 1_000_000;
/**
 * 单个源多久没有进展就放弃它。
 *
 * 这是 STALL（停滞）预算，不是总时长预算，这个区别正是
 * 这个常量不直接用 AbortSignal.timeout() 的全部原因：实测这里，
 * 2.9 MB 数据库的响应头大约 1 秒就到，随后响应体
 * 还要花明显更长的时间。按总时长计算的超时会在响应体
 * 还在传输时就触发，看起来就像“所有镜像都挂了”，
 * 而实际上当时下载一直在推进。因此计时器会在
 * 每个数据块到来时重置，允许慢但仍在动的传输完成，
 * 同时快速抓住真正死掉的连接。
 */
const GEODATA_STALL_MS = 20_000;
/**
 * 整个准备步骤的预算，覆盖两个文件和所有镜像。
 *
 * 等待时间有硬上限比下载完整更重要：用户
 * 已经按下了连接，而超时后的分支仍然会连接。网络完全
 * 不通时只会花三分钟，而不是把每个镜像都按宽松的超时
 * 串行走一遍所需的十二分钟（2 个文件 × 3 个源 × 120s）。
 *
 * 180 秒 = 3 分钟，而且两个数据库并行下载，所以最坏情况下
 * 每个文件都能用满整个预算，而不是一半。
 */
const GEODATA_BUDGET_MS = 180_000;

/**
 * 数据库 pin 到的提交。
 *
 * 下面每个镜像都通过这个提交来定位，而不是用分支或
 * 滚动发布标签，因为 SHA-256 固定值和会移动的目标无法
 * 共存：Loyalsoldier 会定期重新发布 `release`，一旦它这么做，
 * 针对旧字节记录的摘要就会开始拒绝新文件。
 * 写这段注释时实测过：同一个 URL 上周返回 `118d2e13…`，
 * 下周就变成了 `268f3061…`。用滚动标签时失败是无声的 ——
 * 所有镜像都不匹配，准备逻辑报告数据库缺失，插件
 * 悄悄在关闭分流的情况下连接，用户却以为分流是开着的。
 *
 * 固定提交之后，字节就成了确定的事实，下面的摘要才
 * 一直为真。升级 pin 是一次有意的提交，会同时更新这个常量
 * 和 GEODATA_SHA256。
 */
const GEODATA_COMMIT = '3914c5cf42be87696db5139fc4b7d681b09b8d4a';

/**
 * 每个数据库的源，最优的排在最前。三个源提供的是同一份字节：
 * 前两个是固定提交的 jsDelivr 边缘节点，第三个是同一提交在 GitHub
 * 上的文件。它们是镜像，不是备选方案 —— 返回不同文件的源
 * 就是无法通过下面摘要校验的源。
 */
const GEODATA_SOURCES = {
  'GeoSite.dat': [
    `https://cdn.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@${GEODATA_COMMIT}/geosite.dat`,
    `https://fastly.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@${GEODATA_COMMIT}/geosite.dat`,
    `https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/${GEODATA_COMMIT}/geosite.dat`,
  ],
  'GeoIP.dat': [
    `https://cdn.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@${GEODATA_COMMIT}/geoip.dat`,
    `https://fastly.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@${GEODATA_COMMIT}/geoip.dat`,
    `https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/${GEODATA_COMMIT}/geoip.dat`,
  ],
};

/**
 * 每个数据库在 GEODATA_COMMIT 处文件的 SHA-256。
 *
 * 因为所有源都指向同一个提交，每个数据库只需要一个摘要，
 * 这是精确匹配而不是近似：不匹配就说明字节不是那个
 * 提交的字节，下载会被拒绝，而不是被采用。升级 pin 时
 * 要在同一次改动里同时重新生成这张表和 GEODATA_COMMIT。
 */
const GEODATA_SHA256 = {
  'GeoSite.dat': '268f30619cfe5db5a925766bf966045f23b58b9a57bbc00c00396eb548011814',
  'GeoIP.dat': '304ac8a1cbcc8166e4f5a4f32955e4d0fb77a1bd713583e371b30ee27f3659d8',
};

/**
 * 规则数据库所在的位置。
 *
 * 设置 `DSH_TUNNEL_GEODATA_DIR` 时它优先：无法
 * 访问镜像的部署 —— 内网、隔离网络，或者下载就是
 * 一直失败的网络 —— 只要把两个文件放进那个目录，
 * 插件就会直接使用它们，不下载也不做摘要校验。
 * 摘要的作用是为插件自己拉取的内容担保；运维人员
 * 提供的文件由他们自己负责，拒绝它反而会毁掉这个
 * 逃生通道的意义。
 */
function geodataDir() {
  const override = process.env.DSH_TUNNEL_GEODATA_DIR;
  if (typeof override === 'string' && override.trim() !== '') return override.trim();
  return DATA_DIR;
}

/** 当运维人员接管数据库准备时返回 true。 */
export function geodataIsExternal() {
  const override = process.env.DSH_TUNNEL_GEODATA_DIR;
  return typeof override === 'string' && override.trim() !== '';
}

function geodataPath(name) {
  return path.join(geodataDir(), name);
}

/**
 * 文件缓存的 SHA-256；文件读不到时返回 null。
 *
 * 哈希 27 MB 大约要 21 ms，而 `geodataStatus` 会在每次读取状态时运行 ——
 * 包括连接进行中设置页每 700 ms 一次的轮询。每次轮询都重新读取两个
 * 数据库会让事件循环停顿约 42 ms，而且正好发生在
 * 界面等待的窗口期内。
 * 用大小和 mtime 来标识字节在这里已经足够：
 * 文件每次重写时两者都会变，而本机上同样大小、同样 mtime 的替换
 * 本来就属于本地攻击者的威胁模型范围。
 */
const digestCache = new Map();

function digestOf(filePath) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return null;
  }
  const key = `${stat.size}:${stat.mtimeMs}`;
  const cached = digestCache.get(filePath);
  if (cached !== undefined && cached.key === key) return cached.digest;
  let digest;
  try {
    digest = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
  digestCache.set(filePath, { key, digest });
  return digest;
}

/**
 * `dir` 里的数据库 `name` 是否可信到可以使用。
 *
 * 在 `DATA_DIR` 里，文件是插件自己拉取的，所以必须与固定的
 * 摘要匹配：只看大小下限会放过被截断的下载，
 * 而中途被中止的拉取留下的正好就是这种文件 ——
 * 文件看起来够大，里面却只有几 MB。下一次连接会把
 * 内核拒绝的数据库交给它，内核自己开始下载，然后这个
 * 故障每次都会重演。比对摘要能把这种卡死变成“重新拉取一次”。
 *
 * 运维人员提供的目录没有可用于比对的固定摘要 ——
 * `DSH_TUNNEL_GEODATA_DIR` 的意义就是让部署方管理自己的
 * 副本，它可能还更新 —— 所以那里只应用大小下限。
 */
export function geodataVerified(name, dir, options = {}) {
  const filePath = path.join(dir, name);
  try {
    if (statSync(filePath).size < GEODATA_MIN_BYTES) return false;
  } catch {
    return false;
  }
  // `trusted` 标记的是运维人员提供的副本。固定摘要的作用是
  // 为插件自己拉取的内容担保；运维人员放置的文件可能
  // 故意比 pin 的版本更新，拒绝它反而会毁掉这个
  // 逃生通道的意义。
  if (options.trusted === true) return true;
  const expected = GEODATA_SHA256[name];
  if (typeof expected !== 'string') return true;
  return digestOf(filePath) === expected;
}

/** 内核真正能够读取的数据库，位于它读取的目录中。 */
function geodataReady(name) {
  return geodataVerified(name, geodataDir(), { trusted: geodataIsExternal() });
}

/**
 * 把一个源拉取到位；失败时返回 false 而不是抛错。
 *
 * `deadline` 是此之后调用方就不再关心的 epoch 毫秒时间戳，所以
 * 单次请求的超时取“单文件超时”和“剩余预算”中较小者。
 * 否则三个失效镜像会各自烧掉完整的单文件超时，
 * 加起来就会超过承诺给调用方的预算。
 */
export async function downloadGeodata(name, url, deadline, signal, log, options = {}) {
  // options 仅供离线测试注入小文件、固定摘要与可控取消点；生产路径保持默认值。
  const target = options.target ?? geodataPath(name);
  const minBytes = options.minBytes ?? GEODATA_MIN_BYTES;
  const expectedSha = options.sha256 ?? GEODATA_SHA256[name];
  const afterWrite = typeof options.afterWrite === 'function' ? options.afterWrite : null;
  const temporary = `${target}.${temporarySuffix()}.download`;
  const controller = new AbortController();
  let stallTimer = null;
  let committed = false;
  const armStallTimer = () => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), GEODATA_STALL_MS);
  };
  // 外部取消（用户按下了断开连接）必须像停滞一样中止拉取：
  // 没有这一点，调用方已经继续往前走了，
  // 下载却还在继续。
  const onAbort = () => controller.abort();
  if (signal !== undefined && signal !== null) {
    if (signal.aborted) return false;
    signal.addEventListener('abort', onAbort, { once: true });
  }
  activeTempFiles.add(temporary);
  try {
    await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    await chmod(DATA_DIR, 0o700).catch(() => {});

    armStallTimer();
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': `dsh-tunnel/1.0 (${CORE_VERSION})`, accept: 'application/octet-stream' },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) return false;
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > 0 && declared < minBytes) return false;

    const chunks = [];
    let written = 0;
    for await (const chunk of response.body) {
      // 每个数据块到来时重置：只要传输还在推进，
      // 不管多慢都不算失败。只有流中的间隙才算停滞。
      armStallTimer();
      chunks.push(chunk);
      written += chunk.byteLength;
      if (Date.now() > deadline) throw new Error('budget');
    }
    if (written < minBytes) return false;
    if (signal !== undefined && signal !== null && signal.aborted) return false;

    const body = Buffer.concat(chunks);
    if (typeof expectedSha === 'string') {
      const actualSha = createHash('sha256').update(body).digest('hex');
      if (actualSha !== expectedSha) {
        // 大小合格但内容错误的文件，正是摘要固定值要抓住的
        // 情况：拒绝它，让下一个镜像再试。要明确指出原因 ——
        // 之前的版本只是默默返回 false，于是 pin 不再匹配
        // （正是这次提交要修复的故障模式）看起来和镜像挂掉
        // 一模一样，唯一的症状就是分流悄悄地
        // 自己关掉了。
        log(`${name} 校验失败：期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…`);
        return false;
      }
    }
    if (signal !== undefined && signal !== null && signal.aborted) return false;
    await writeFile(temporary, body, { mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => {});
    if (afterWrite !== null) await afterWrite();
    if (signal !== undefined && signal !== null && signal.aborted) return false;
    await rename(temporary, target);
    committed = true;
    return true;
  } catch {
    return false;
  } finally {
    if (stallTimer !== null) clearTimeout(stallTimer);
    if (signal !== undefined && signal !== null) signal.removeEventListener('abort', onAbort);
    // 写盘后的取消会从 try 中提前返回；只有 catch 清理会漏掉本次临时文件。
    // 只按本次随机临时名删除，成功 rename 后绝不回删正式文件。
    activeTempFiles.delete(temporary);
    if (!committed) await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * 确保两个规则数据库都已写入磁盘。
 *
 * 返回无法准备成功的名称。空数组表示
 * 可以使用中国直连规则；非空表示调用方必须回退
 * 到普通 MATCH 路由，因为引用了缺失数据库的规则
 * 会让内核启动失败，而不是跳过那条规则。
 *
 * @param {{log?: (message: string) => void}} [options]
 * @returns {Promise<string[]>} 仍然缺失的名称
 */
export async function ensureGeodata(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const signal = options.signal;
  if (signal !== undefined && signal !== null && signal.aborted) return [];
  const deadline = Date.now() + GEODATA_BUDGET_MS;
  await cleanupStaleTempFiles().catch(() => {});

  // 运维人员提供的目录里有文件，但内核是从自己的 -d 目录
  // 读取它们的：mihomo 没有用于指定规则数据库路径的参数，
  // 而 `geox-url` 不接受 `file:`（实测报错："unsupported protocol scheme file"）。
  // 只检查外部目录就停下，会报告数据库已就绪，
  // 可内核仍然找不到它们，于是又默默启动自己的下载 ——
  // 而且因为准备逻辑“成功”了，调用方也没有走
  // 文档里写的回退路径。两个目录必须协调一致，
  // 而唯一可行的方向是拷贝进 DATA_DIR。
  if (geodataIsExternal()) {
    const missing = [];
    for (const name of Object.keys(GEODATA_SOURCES)) {
      if (signal !== undefined && signal !== null && signal.aborted) return missing;
      const staged = path.join(geodataDir(), name);
      if (geodataVerified(name, geodataDir(), { trusted: true })) {
        // 拷贝而不是原地读取：内核会相对于 -d 解析规则数据库，
        // 所以文件必须真的在那里。27 MB 耗时约
        // 36 ms，而且只在字节确实不同时才拷贝。
        try {
          // 直接比较两个文件。运维人员放置的数据库
          // 故意不是固定摘要对应的文件，所以每次连接时
          // `geodataVerified(name, DATA_DIR)` 都是 false，27 MB 的拷贝会
          // 一遍遍执行；字节相同就说明什么都不用做。
          if (signal !== undefined && signal !== null && signal.aborted) return missing;
          if (digestOf(staged) !== digestOf(path.join(DATA_DIR, name))) {
            if (signal !== undefined && signal !== null && signal.aborted) return missing;
            const stagedOk = await stageExternalGeodata(name, staged, signal);
            if (signal !== undefined && signal !== null && signal.aborted) return missing;
            if (!stagedOk) {
              missing.push(name);
              continue;
            }
            log(`已复制 DSH_TUNNEL_GEODATA_DIR 的 ${name} 到内核目录`);
          }
        } catch (error) {
          // 只读的安装位置无法接收拷贝。把它报告为
          // 缺失，让调用方回退到普通 MATCH 路由，而不是
          // 把一条数据库并不在预期位置的规则交给内核。
          log(`无法把 ${name} 复制到内核目录：${errorMessage(error)}`);
          missing.push(name);
        }
      } else if (geodataVerified(name, DATA_DIR)) {
        // 外部副本不可用，但已经有一份好的；保留它。
        log(`DSH_TUNNEL_GEODATA_DIR 中的 ${name} 不可用，沿用内核目录中的副本`);
      } else {
        log(`DSH_TUNNEL_GEODATA_DIR 中的 ${name} 缺失或过小`);
        missing.push(name);
      }
    }
    if (missing.length === 0) log('使用 DSH_TUNNEL_GEODATA_DIR 提供的规则数据库');
    return missing;
  }

  // 并行准备：两个数据库是对不同镜像的独立读取，
  // 串行化只会白白把等待时间翻倍。
  // 共享的截止时间让整个步骤控制在单个预算内，无论配置了
  // 多少个镜像。
  const settled = await Promise.all(
    Object.keys(GEODATA_SOURCES).map(async (name) => {
      try {
        return [name, await provisionOne(name, deadline, log, signal)];
      } catch (error) {
        // 这里任何一步都不能把连接拖垮：调用方会关掉
        // 分流规则并继续连接。
        log(`${name} 准备失败：${errorMessage(error)}`);
        return [name, false];
      }
    }),
  );

  return settled.filter(([, ready]) => !ready).map(([name]) => name);
}

/**
 * 把运维人员放置的数据库放到内核会查找的位置。
 *
 * 与下载路径一样采用原子写入：磁盘写满或连接中断
 * 留下的半截副本会大于大小下限，从而在下一次尝试时
 * 被当成可信文件，这正是本次修复要消除的同一种卡死。
 * 当源和目标指向同一个文件时跳过拷贝 ——
 * 否则把 `DSH_TUNNEL_GEODATA_DIR` 指向 DATA_DIR 的部署
 * 会把文件拷贝到它自己身上。
 */
async function stageExternalGeodata(name, source, signal = undefined) {
  const target = path.join(DATA_DIR, name);
  if (path.resolve(source) === path.resolve(target)) return true;
  const aborted = () => signal !== undefined && signal !== null && signal.aborted === true;
  if (aborted()) return false;
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await chmod(DATA_DIR, 0o700).catch(() => {});
  const temporary = `${target}.${temporarySuffix()}.tmp`;
  activeTempFiles.add(temporary);
  try {
    if (aborted()) return false;
    await copyFile(source, temporary);
    if (aborted()) return false;
    await chmod(temporary, 0o600).catch(() => {});
    if (aborted()) return false;
    await rename(temporary, target);
    await chmod(target, 0o600).catch(() => {});
    return true;
  } finally {
    activeTempFiles.delete(temporary);
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * 清理进程崩溃/强杀或 Windows 占用后留下的随机临时文件。
 *
 * 文件名带创建进程 PID；清理前先排除仍存活的 PID，避免共享同一数据目录的
 * 另一个 DSH 进程正在写入的临时文件被误删。没有 PID 的旧版文件名只在超过
 * 一个下载/拷贝生命周期后清理。同进程 activeTempFiles 仍是精确保护，不依赖
 * mtime 精度或文件年龄阈值来判断当前进程自己的活跃临时文件。
 */
const activeTempFiles = new Set();
/** 没有 PID 的旧版临时文件至少存活这么久才可清理（毫秒，按 mtime 判断）。 */
const LEGACY_TEMP_MIN_AGE_MS = 60 * 60 * 1000;
const TEMP_FILE_PATTERN = /^(?:mihomo|GeoSite\.dat|GeoIP\.dat)(?:\.(\d+))?\.[0-9a-f]{8}\.(?:download|tmp)$/i;

function temporarySuffix() {
  return `${process.pid}.${randomBytes(4).toString('hex')}`;
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程存在，只是当前用户没有发信号权限；不能把它当已退出清理。
    return error?.code === 'EPERM';
  }
}

export async function cleanupStaleTempFiles(dirs = undefined) {
  const targets = new Set(Array.isArray(dirs) ? dirs : [DATA_DIR]);
  if (!Array.isArray(dirs) && geodataIsExternal()) targets.add(geodataDir());
  for (const dir of targets) {
    let names;
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = TEMP_FILE_PATTERN.exec(name);
      if (match === null) continue;
      const pid = match[1] === undefined ? null : Number(match[1]);
      if (pid !== null && processIsAlive(pid)) continue;
      const fullPath = path.join(dir, name);
      if (activeTempFiles.has(fullPath)) continue;
      if (pid === null) {
        let mtimeMs;
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          continue;
        }
        if (Date.now() - mtimeMs < LEGACY_TEMP_MIN_AGE_MS) continue;
      }
      await rm(fullPath, { force: true }).catch(() => {});
    }
  }
}

/**
 * 仅供测试构造「正在写入、尚未收尾」的临时文件登记；生产路径不读取这个导出。
 */
export const __testTempFiles = activeTempFiles;

/** 为单个数据库尝试所有镜像，到达共享截止时间就停止。 */
async function provisionOne(name, deadline, log, signal) {
  if (geodataReady(name)) return true;
  log(`缺少 ${name}，开始下载`);
  for (const url of GEODATA_SOURCES[name]) {
    if (signal !== undefined && signal !== null && signal.aborted) {
      log(`${name} 下载被取消`);
      return false;
    }
    if (Date.now() >= deadline) {
      log(`${name} 已超出下载预算，跳过剩余源`);
      return false;
    }
    // 只保留主机名：各镜像的区别在于它们缓存同一个文件的位置，
    // 完整路径出现在日志行里只会是噪音。
    const host = url.includes('//') ? url.split('/')[2] : url;
    if (await downloadGeodata(name, url, deadline, signal, log)) {
      log(`${name} 下载完成（${host}）`);
      return true;
    }
    log(`${name} 从 ${host} 下载失败`);
  }
  return false;
}

/**
 * 所有路由数据库是否都已存在于磁盘。
 *
 * 界面用这个来区分首次连接（必须下载数据库）和
 * 重复连接；没有它，首次连接看起来就是一段没有解释的等待。
 */
export function geodataStatus() {
  return Object.keys(GEODATA_SOURCES).every((name) => geodataReady(name));
}

/** 以仅属主可访问的权限写入生成的配置。 */
export async function writeConfig(text) {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await chmod(DATA_DIR, 0o700).catch(() => {});
  await writeFile(CONFIG_PATH, text, { mode: 0o600 });
  await chmod(CONFIG_PATH, 0o600).catch(() => {});
}

/** 删除配置；其中包含节点凭据。 */
export async function removeConfig() {
  await rm(CONFIG_PATH, { force: true }).catch(() => {});
}

/** 调用本地兼容 Clash 的 API。 */
export async function coreFetch(apiPort, secret, resource, init = {}) {
  const headers = {
    authorization: `Bearer ${secret}`,
    ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...init.headers,
  };
  const response = await fetch(`http://127.0.0.1:${apiPort}${resource}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(6_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`mihomo API ${response.status}: ${text.slice(0, 300)}`);
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** 等待内核 API 应答；失败时带上进程的 stderr。 */
export async function waitForCore(apiPort, secret, exitState) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (exitState.exited) throw new Error(`mihomo 内核启动失败：${exitState.detail || '进程已退出'}`);
    try {
      const version = await coreFetch(apiPort, secret, '/version', { signal: AbortSignal.timeout(1_200) });
      if (version && typeof version === 'object') return version;
    } catch {
      // 还没准备好。
    }
    await sleep(120);
  }
  throw new Error('mihomo 内核启动超时');
}

/** 等 API 起来后，等待生成的 select 组出现。 */
export async function waitForGroup(apiPort, secret, group, exitState) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (exitState.exited) throw new Error(`mihomo 内核启动失败：${exitState.detail || '进程已退出'}`);
    try {
      const info = await coreFetch(apiPort, secret, `/proxies/${encodeURIComponent(group)}`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (info !== null && typeof info === 'object' && Array.isArray(info.all)) return info;
    } catch {
      // API 开始应答后，选择器会立刻安装。
    }
    await sleep(100);
  }
  throw new Error('mihomo 代理组未就绪');
}

/**
 * 内核自己的最后遗言，用于错误行。
 *
 * mihomo 把所有内容都写到 **stdout**，stderr 是空的 —— 在
 * v1.19.33 上实测：致命的配置错误在 stdout 产生 952 字节、stderr 为 0，
 * 正常启动则是 610 和 0。因此只读取 stderr 时，每次失败拿到的都是
 * 空字符串，调用方那句 `detail || '退出码 N'` 会把
 * 所有不同的原因 —— 规则数据库缺失、端口被占用、配置格式
 * 错误 —— 都归并成同一个“退出码 1”。现在两个流都会读取，先读 stdout，
 * 因为内容在那里。
 */
export async function readCoreLog(handle, maxChars = 1_500) {
  const read = (stream) => {
    try {
      const chunk = handle?.collected?.[stream]?.readFrom(0);
      if (chunk && typeof chunk.text === 'string') return chunk.text.trim();
    } catch {
      // 启动失败后收集器可能不可用。
    }
    return '';
  };
  const stdout = read('stdout');
  const stderr = read('stderr');
  const combined = stdout === '' ? stderr : stderr === '' ? stdout : `${stdout}\n${stderr}`;
  return combined.slice(-maxChars);
}

/**
 * 运行内核自己的配置检查（`mihomo -t`），并把它说的话
 * 翻译成用户能采取行动的信息。
 *
 * 内核会因为一个坏代理而拒绝**整份**文件，而 stderr 里只给出
 * 一个从 0 开始的索引（`proxy 0: unsupport proxy type: x`）。把它直接丢给
 * 设置页，就是“内核启动失败”读起来毫无信息的原因：它只说有东西
 * 不对，从不说哪个节点、为什么。在真正的启动之前在这里检查，
 * 就能把它变成 `第 3 个节点（"香港 01"）使用了此内核不支持的类型 "xyz"`，并让
 * 调用方删除有问题的节点后重试，而不是直接失败。
 *
 * 每次连接前都会运行这项检查（index.js 会无条件调用它）。
 * 代价是多启动一个进程，在 Windows 上实测：4 个节点的文件约
 * 56–64 ms，200 个节点的文件约 90 ms —— 用这点代价
 * 在真正启动前把“内核启动失败”变成按节点定位的诊断，是划算的。
 *
 * @param {string} corePath  内核二进制的绝对路径。
 * @param {{ cwd?: string, argv?: string[] }} [options]
 * @returns {Promise<{ ok: boolean, problems: { index: number, message: string }[], raw: string }>}
 */
export async function testConfig(corePath, options = {}) {
  const cwd = options.cwd ?? DATA_DIR;
  const argv = options.argv ?? [corePath, '-t', '-d', cwd, '-f', CONFIG_PATH];
  const runner = options.runner;
  if (typeof runner !== 'function') {
    // 宿主拥有进程创建权。插件如果自己去调用
    // node:child_process，就会逃出 harness 的监管 —— 而且在
    // 受限宿主里这个调用会直接失败。调用方把自己的子进程
    // 服务传进来；没有它就没有检查可运行，调用方会把它当作
    // “未知”而不是“配置有错”。
    return { ok: true, problems: [], raw: '', skipped: true };
  }
  if (options.signal?.aborted === true) return { ok: true, problems: [], raw: '', skipped: true };
  const result = await runner(argv, cwd, options.signal);
  // 检查中途被中止（用户按下了断开连接）：随后得到的
  // 空输出并不是对文件的判决，把它报告成“内核拒绝了
  // 配置”会凭空造出一个问题，而不是如实反映实际发生的取消。
  if (options.signal?.aborted === true) return { ok: true, problems: [], raw: '', skipped: true };
  const output = typeof result?.output === 'string' ? result.output : '';
  return {
    ok: result?.code === 0 && /test is successful/.test(output),
    problems: parseCoreConfigErrors(output),
    raw: output.slice(-4_000),
    skipped: false,
  };
}

/**
 * 把子进程句柄的输出收集成 {@link testConfig} 读取的形状。
 *
 * DSH 的 `subprocess.spawn` 返回的句柄会在退出后读取
 * 收集好的流；这个适配器把该契约挡在配置检查逻辑之外，
 * 让解析和翻译仍能单独测试。
 *
 * @param {{ spawn: (options: Record<string, unknown>) => any }} service
 * @param {string[]} argv
 * @param {string} cwd
 * @param {{ env?: Record<string, string> }} [options]
 * @returns {(argv: string[], cwd: string) => Promise<{ code: number, output: string }>}
 */
export function makeConfigRunner(service, options = {}) {
  return async (argv, cwd, signal) => {
    const handle = service.spawn({
      argv,
      cwd,
      env: options.env ?? { HOME: cwd, TMPDIR: cwd },
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 256 * 1024 },
        stderr: { maxBytes: 256 * 1024 },
      },
      graceMs: 2_000,
      // 检查会启动和真正启动时相同的二进制，而被拒绝的
      // 配置并不是唯一慢的路径：如果文件的规则引用了尚未
      // 准备的数据库，内核会去下载它，实测要 90 秒
      // 才放弃。没有这个信号，在这段时间里按断开连接
      // 毫无作用，连接会一直卡住。
      signal,
    });
    let code = -1;
    try {
      const outcome = await handle.done;
      code = typeof outcome?.exitCode === 'number' ? outcome.exitCode : -1;
    } catch {
      code = -1;
    }
    // 通过句柄自带的收集器读取两个流：检查会把结论写到
    // stderr，解释拒绝原因的诊断信息也在那里，
    // 所以只看一个流不够。
    const read = (stream) => {
      try {
        const chunk = handle?.collected?.[stream]?.readFrom?.(0);
        if (chunk && typeof chunk.text === 'string' && chunk.text.trim() !== '') return chunk.text.trim();
      } catch {
        // 启动失败后收集器不可用。
      }
      return '';
    };
    const output = [read('stderr'), read('stdout')].filter((part) => part !== '').join('\n');
    return { code, output };
  };
}

/**
 * 从内核检查输出中提取 `proxy <index>: <message>` 行。
 *
 * 检查输出可能是 JSON 文档，也可能是 `logrus` 行，取决于构建
 * 和版本，所以两种形状都会读取。无法识别的内容会作为
 * 索引为 -1 的问题保留下来，而不是丢掉：未知的失败仍是
 * 失败，藏起它只会让我们回到原点。
 *
 * @param {string} output
 * @returns {{ index: number, message: string }[]}
 */
export function parseCoreConfigErrors(output) {
  if (typeof output !== 'string' || output.trim() === '') return [];
  const problems = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /proxy (\d+):\s*(.+?)\s*$/.exec(line);
    if (match !== null) {
      // 同一条消息从 JSON 文档出来时会带引号，
      // 从 logrus 出来时没有，所以要修剪掉结尾的引号和
      // 右花括号，而不是假定它们不存在。
      const message = match[2].replace(/["}\s]+$/, '').trim();
      if (message !== '') problems.push({ index: Number(match[1]), message });
      continue;
    }
    const generic = /level=error msg="([^"]+)"/.exec(line);
    if (generic !== null) {
      const message = generic[1].trim();
      // 上面按代理逐条输出的行更具体；只有当它不是其中某条的
      // 重复时才保留这条。
      if (message !== '' && !/^proxy \d+:/.test(message)) problems.push({ index: -1, message });
    }
  }
  return problems;
}

/**
 * 把解析出的内核问题转成一句点名所属节点的说明。
 *
 * @param {{ index: number, message: string }} problem
 * @param {{ name?: string, type?: string }[]} nodes
 * @returns {string}
 */
export function describeCoreProblem(problem, nodes) {
  const node = problem.index >= 0 ? nodes[problem.index] : undefined;
  const who = node === undefined
    ? ''
    : `第 ${problem.index + 1} 个节点${node.name ? `（"${node.name}"）` : ''}${node.type ? `，类型 ${node.type}` : ''}：`;
  const message = problem.message;
  const unsupported = /unsupport proxy type:\s*(.+)$/.exec(message);
  if (unsupported !== null) {
    return `${who}此版本 mihomo 内核不支持节点类型 "${unsupported[1].trim()}"`;
  }
  const unset = /has unset fields:\s*(.+)$/.exec(message);
  if (unset !== null) {
    return `${who}缺少必填字段 ${unset[1].trim()}`;
  }
  return `${who}${message}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return `${message}${cause}`;
}
