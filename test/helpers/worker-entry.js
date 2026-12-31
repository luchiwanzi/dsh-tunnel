// 在独立 worker 线程里启动插件实例。
//
// 用 worker 而不是 child_process：子进程的管道 stdio 在受限沙箱里会被
// 拒绝（spawn EPERM），而 worker 有自己的模块图与全局环境 —— 对隔离
// 来说足够，且不会触发那层限制。
import { parentPort, workerData } from 'node:worker_threads';
import { Readable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, promises as fsPromises } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const fakeCore = workerData.fakeCore === true;
let egressMode = typeof workerData.egress === 'string' ? workerData.egress : 'ok';
const egressCounter = { value: 0 };
const subscriptionStallRequests = { value: 0 };

process.env.DSH_TUNNEL_DATA_DIR = workerData.dir;

// 测试注入点：延迟 allocatePorts 的 listen(0) 回调，把连接停在
// allocatePorts 的 await 上，复现重载落在这个窗口的跨实例状态污染（PR15-06）。
if (Number(workerData.allocatePortsDelayMs) > 0) {
  const realListen = net.Server.prototype.listen;
  const delayMs = Number(workerData.allocatePortsDelayMs);
  net.Server.prototype.listen = function patchedListen(...args) {
    if (args[0] !== 0) return realListen.apply(this, args);
    globalThis.__tunnelAllocateStarts = (globalThis.__tunnelAllocateStarts || 0) + 1;
    const wrapped = args.map((arg) => {
      if (typeof arg !== 'function') return arg;
      return function delayedListenCallback(...cbArgs) {
        setTimeout(() => arg.apply(this, cbArgs), delayMs);
      };
    });
    return realListen.apply(this, wrapped);
  };
}

// 测试注入点：让 ensureCore 走到下载分支（模拟 Linux 回退下载），fetch 桩会
// 挂起直到 signal abort 或 coreDownloadHangMs 超时（PR15-04/06）。
if (Number(workerData.coreDownloadHangMs) > 0) {
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  // 同时伪装成 arm64：GitHub x64 runner 会安装 linux-x64 平台包，packagedCorePath
  // 命中后 ensureCore 不会进入下载分支；linux-arm64 可选包在 x64 上不存在，
  // 这样无论 Windows/x64 Linux CI 都能稳定走到下载分支。
  Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
}

// 测试注入点：只延迟 config.yaml 的删除，用于把 failFromCoreExit 的
// removeConfig() 窗口拉长（P3-1 第二守卫的可复现性）。必须先于插件 import
// 执行，否则 lib/mihomo.js 里的 `rm` 绑定已经取到原函数。
if (Number(workerData.removeConfigDelayMs) > 0) {
  const realRm = fsPromises.rm.bind(fsPromises);
  fsPromises.rm = async (target, options) => {
    if (String(target).endsWith('config.yaml')) {
      await new Promise((resolve) => setTimeout(resolve, Number(workerData.removeConfigDelayMs)));
    }
    return realRm(target, options);
  };
}
// 测试注入点：拉长 state.json 临时文件的 writeFile，用于复现「replace 写盘
// 期间热重载 → 旧实例把新实例 stateLoaded 翻真」的窗口（P2）。
// stateWriteDelays 是逐次延迟列表（第 1 次、第 2 次…），用于让旧写盘慢、新写盘快（Q4）。
const stateWriteDelays = Array.isArray(workerData.stateWriteDelays)
  ? workerData.stateWriteDelays.map((ms) => Number(ms) || 0)
  : null;
const stateWriteFailAt = Array.isArray(workerData.stateWriteFailAt)
  ? workerData.stateWriteFailAt.map(Number).filter((index) => Number.isInteger(index) && index >= 0)
  : [];
if (Number(workerData.stateWriteDelayMs) > 0 || stateWriteDelays !== null || stateWriteFailAt.length > 0) {
  const realWriteFile = fsPromises.writeFile.bind(fsPromises);
  let tempWriteCount = 0;
  fsPromises.writeFile = async (target, data, options) => {
    if (String(target).endsWith('.tmp')) {
      const writeIndex = tempWriteCount;
      tempWriteCount += 1;
      globalThis.__tunnelStateWrites = writeIndex + 1;
      if (stateWriteFailAt.includes(writeIndex)) {
        const error = new Error(`EPERM: injected failure on state.json temp write #${writeIndex + 1}`);
        error.code = 'EPERM';
        throw error;
      }
      const delay = stateWriteDelays !== null
        ? (stateWriteDelays[writeIndex] ?? 0)
        : Number(workerData.stateWriteDelayMs);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return realWriteFile(target, data, options);
  };
}
// 测试注入点：在 rename 真正执行前延迟 / 按序号注入失败 state.json 的改名。
// Q3 检查发生在这之前，所以重载落在延迟里时写盘会越过 Q3，必须由写盘返回后的
// A7 复查拦住。stateRenameDelays / stateRenameFailures 按 state.json 的 rename
// 调用序号（0 起）区分每一次提交，用来构造「先成功写入开关、后失败写入订阅」
// 的并发时序（rename 序号与 renameWithRetry 的重试尝试共用计数）。
const stateRenameDelays = Array.isArray(workerData.stateRenameDelays)
  ? workerData.stateRenameDelays.map((ms) => Number(ms) || 0)
  : null;
const stateRenameFailures = Array.isArray(workerData.stateRenameFailures)
  ? workerData.stateRenameFailures
    .filter((item) => item !== null && typeof item === 'object'
      && Number.isInteger(item.index) && item.index >= 0
      && typeof item.code === 'string' && item.code !== '')
    .map((item) => ({
      index: item.index,
      code: item.code,
      count: Number.isInteger(item.count) && item.count > 0 ? item.count : 1,
    }))
  : [];
// 记录 renameWithRetry 的退避时长，测试可据此在两次尝试之间安排重载。
if (Number(workerData.stateRetryDelayMs) > 0) {
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(
    callback,
    delay === 20 || delay === 40 ? Number(workerData.stateRetryDelayMs) : delay,
    ...args,
  );
}
if (Number(workerData.stateRenameDelayMs) > 0 || stateRenameDelays !== null || stateRenameFailures.length > 0) {
  const realRename = fsPromises.rename.bind(fsPromises);
  let stateRenameCount = 0;
  fsPromises.rename = async (from, to) => {
    if (String(to).endsWith('state.json')) {
      const index = stateRenameCount;
      stateRenameCount += 1;
      globalThis.__tunnelStateRenames = stateRenameCount;
      const failure = stateRenameFailures.find((item) => index >= item.index && index < item.index + item.count);
      if (failure !== undefined) {
        const error = new Error(`injected rename failure ${failure.code} on state.json rename #${index + 1}`);
        error.code = failure.code;
        throw error;
      }
      const delay = stateRenameDelays !== null
        ? (stateRenameDelays[index] ?? 0)
        : Number(workerData.stateRenameDelayMs);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return realRename(from, to);
  };
}
// 测试注入点：延迟 state.json 的 chmod（rename 之后、unload/reload 复查之前）。
// 只在 target 是 state.json 本身时生效；.tmp/.restore 临时文件不延迟。必须在这里
// 直接改 fs.promises.chmod 的导出面：插件在 worker 动态 import 之后才取
// node:fs/promises 的命名导入，能拿到被替换后的函数（本文件不能提前命名导入）。
const stateChmodDelays = Array.isArray(workerData.stateChmodDelays)
  ? workerData.stateChmodDelays.map((ms) => Number(ms) || 0)
  : null;
if (Number(workerData.stateChmodDelayMs) > 0 || stateChmodDelays !== null) {
  const realChmod = fsPromises.chmod.bind(fsPromises);
  let stateChmodCount = 0;
  fsPromises.chmod = async (target, mode) => {
    if (String(target).endsWith('state.json')) {
      const index = stateChmodCount;
      stateChmodCount += 1;
      globalThis.__tunnelStateChmods = stateChmodCount;
      const delay = stateChmodDelays !== null
        ? (stateChmodDelays[index] ?? 0)
        : Number(workerData.stateChmodDelayMs);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return realChmod(target, mode);
  };
}
// 测试注入点：让 state.json 损坏时的备份 copyFile 失败。用注入而不是 chmod
// 只读权限，是因为测试要在 Windows CI 和 root 下都稳定复现（root 不受权限位约束）。
// 仅在目标路径是 .broken-* 备份文件时生效，不影响迁移等其它 copyFile 调用。
// 模拟真实 ENOSPC：目标文件已写出半截才失败，用来验证失败分支会清掉残留备份。
if (workerData.stateCopyFail === true) {
  const realCopyFile = fsPromises.copyFile.bind(fsPromises);
  fsPromises.copyFile = async (from, to, mode) => {
    if (String(to).includes('.broken-')) {
      await realCopyFile(from, to, mode);
      const error = new Error(`ENOSPC: injected partial copy failure on ${path.basename(String(to))}`);
      error.code = 'ENOSPC';
      throw error;
    }
    return realCopyFile(from, to, mode);
  };
}

if (fakeCore) {
  // 规则数据库：`DSH_TUNNEL_GEODATA_DIR` 是「运维自备」目录，只校验尺寸、
  // 不做 pin。测试用两份 1.1 MB 的占位文件即可让 ensureGeodata 直接通过，
  // 不用联网，也不依赖本机 ~/.dsh/tunnel。
  const dummy = Buffer.alloc(1_100_000, 0);
  mkdirSync(workerData.dir, { recursive: true });
  // 放在 dir 的子目录里，而不是兄弟目录：kill() 的 recursive rm(dir) 一并清理。
  const geoSiteDir = workerData.externalGeodata === true ? path.join(workerData.dir, '.geodata') : workerData.dir;
  mkdirSync(geoSiteDir, { recursive: true });
  if (workerData.missingGeodata !== true) {
    writeFileSync(path.join(geoSiteDir, 'GeoSite.dat'), dummy);
    writeFileSync(path.join(geoSiteDir, 'GeoIP.dat'), dummy);
  }
  process.env.DSH_TUNNEL_GEODATA_DIR = geoSiteDir;
  if (workerData.externalGeodata === true) {
    // 外部目录与内核 DATA_DIR 根目录分开：外部 geodata 放在 .geodata 子目录，
    // ensureGeodata 需走外部分支的真实拷贝/摘要路径。R-04 取消测试靠 chmod
    // 延迟把拷贝停在 await。
    globalThis.__tunnelExternalGeodataHold = true;
    const realChmodExternal = fsPromises.chmod.bind(fsPromises);
    fsPromises.chmod = async (target, mode) => {
      if (String(target).endsWith('.tmp') && globalThis.__tunnelExternalGeodataHold === true) {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      return realChmodExternal(target, mode);
    };
  }

  // 插件通过 process.argv[1] 的上级目录找 @deepseek-ai/dsh-http-proxy（DSH
  // 宿主里它由宿主提供）。测试环境没有这个包，在本次 boot 的 dir 内生成本地替身：
  // 不能把替身放进仓库的 test/fixtures/node_modules —— .gitignore 的
  // `node_modules/` 会把它吞掉，提交后 CI 上找不到。
  const proxyRoot = mkdtempSync(path.join(workerData.dir, '.proxy-'));
  const stubDir = path.join(proxyRoot, 'node_modules', '@deepseek-ai', 'dsh-http-proxy', 'lib');
  mkdirSync(stubDir, { recursive: true });
  // proxy dispose 的延迟是测试注入点：failFromCoreExit 在 await dispose 处让出
  // 事件循环，只有把这段拉长，才能稳定复现「内核退出清理 vs 新连接」的竞态。
  const proxyDisposeDelayMs = Number(workerData.proxyDisposeDelayMs) || 0;
  // proxy install 的延迟是测试注入点：把 installProxy 停在 await 上，才能
  // 稳定复现「重载落在 installProxy 期间，旧 dispose 被写进新 runtime」的窗口。
  const proxyInstallDelayMs = Number(workerData.proxyInstallDelayMs) || 0;
  // 替身按真实宿主语义保存/恢复 env：install 保存安装前 env 并写入目标，
  // dispose 延迟后恢复它保存的 prev。这样才能复现「旧 dispose 晚于新 install
  // 执行，把新连接刚写的 http_proxy 恢复成 unset」的 PR15-02 竞态。
  const proxyStub = [
    'export async function installProxyFromEnvironment(env, log) {',
    '  globalThis.__tunnelProxyInstalls = (globalThis.__tunnelProxyInstalls || 0) + 1;',
    ...(proxyInstallDelayMs > 0 ? [`  await new Promise((resolve) => setTimeout(resolve, ${proxyInstallDelayMs}));`] : []),
    '  const envKeys = ["http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"];',
    '  const prev = {}; for (const k of envKeys) prev[k] = process.env[k];',
    '  const got = (name) => { const v = env.get(name); return v === undefined ? undefined : v.value; };',
    '  const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };',
    // 真实宿主可能同时写大小写两组代理变量：桩也两组都写、两组都恢复，
    // 这样只处理小写键的实现无法在用例里蒙混过关。
    '  set("http_proxy", got("http_proxy"));',
    '  set("HTTP_PROXY", got("http_proxy"));',
    '  set("https_proxy", got("https_proxy"));',
    '  set("HTTPS_PROXY", got("https_proxy"));',
    '  set("no_proxy", got("no_proxy"));',
    '  set("NO_PROXY", got("no_proxy"));',
    '  globalThis.__tunnelProxyTarget = got("http_proxy") || null;',
    '  if (globalThis.__tunnelShutdownOnProxyInstall === true) { queueMicrotask(() => queueMicrotask(() => globalThis.__tunnelTriggerShutdown?.())); }',
    '  return async function dispose() {',
    '    globalThis.__tunnelProxyDisposes = (globalThis.__tunnelProxyDisposes || 0) + 1;',
    ...(proxyDisposeDelayMs > 0 ? [`    await new Promise((resolve) => setTimeout(resolve, ${proxyDisposeDelayMs}));`] : []),
    '    for (const k of envKeys) set(k, prev[k]);',
    '    globalThis.__tunnelProxyDisposeCompletions = (globalThis.__tunnelProxyDisposeCompletions || 0) + 1;',
    '  };',
    '}',
  ].join('\n');
  writeFileSync(
    path.join(stubDir, 'index.js'),
    '// 由 test/helpers/worker-entry.js 运行时生成的替身：出口网络由 fetch 桩接管。\n'
      + proxyStub + '\n',
  );
  mkdirSync(path.join(proxyRoot, 'host'), { recursive: true });
  process.argv[1] = path.join(proxyRoot, 'host', 'entry.js');
}

// 出口检测的假网络：只拦截三个出口检测域名，内核 API（127.0.0.1）与订阅
// 请求仍走真实 fetch。这样 connectInternal 的其它步骤保持真实行为。
const realFetch = globalThis.fetch.bind(globalThis);
const EGRESS_HOSTS = ['ifconfig.me', 'api.ipify.org', 'ipinfo.io'];
const realHttpRequest = http.request;
if (workerData.subscriptionStall === true) {
  // 只用于已通过真实 SSRF 校验的公网文档地址：底层连接改到本地测试服务器，
  // 但响应头发出后正文永不结束，用来覆盖 readCapped 的取消分支。
  const sockets = new Set();
  const stallServer = http.createServer((req, res) => {
    subscriptionStallRequests.value += 1;
    res.writeHead(200, { 'content-type': 'text/yaml', 'content-length': '9999' });
    res.write('proxies:\n  - name: stalled\n    type: ss\n    server: 1.2.3.4\n    port: 8388\n');
  });
  stallServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => stallServer.listen(0, '127.0.0.1', resolve));
  const stallPort = stallServer.address().port;
  http.request = function stallRequest(urlOrOptions, ...rest) {
    const host = typeof urlOrOptions === 'string'
      ? new URL(urlOrOptions).hostname
      : String(urlOrOptions?.host ?? '').split(':')[0];
    if (host === '93.184.216.34') {
      if (typeof urlOrOptions === 'string') {
        return realHttpRequest({ host: '127.0.0.1', port: stallPort, path: '/sub', method: 'GET' }, ...rest);
      }
      return realHttpRequest({ ...urlOrOptions, host: '127.0.0.1', port: stallPort, path: '/sub', createConnection: undefined }, ...rest);
    }
    return realHttpRequest(urlOrOptions, ...rest);
  };
  syncBuiltinESMExports();
}
const abortError = () => {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
};
/** 让桩真的响应 init.signal：AbortSignal.timeout 到期时 fetch 必须 reject。 */
function withAbort(promise, signal) {
  if (signal === undefined || signal === null) return promise;
  if (signal.aborted === true) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input));
  globalThis.__tunnelFetchCalls = (globalThis.__tunnelFetchCalls || 0) + 1;
  // R-03 M13 的精确时序：在 selectOnCore 的 coreFetch 拿到响应、尚未返回给
  // selectNode 时触发重载。这样 await 正常 resolve，能真正走到 await 后的实例
  // 代号复查（若直接 terminate 旧内核，fetch 会以流错误 reject，走不到该复查）。
  if (globalThis.__tunnelArmedSelectReload === true
    && init?.method === 'PUT' && /\/proxies\/[^/]+$/.test(url)) {
    globalThis.__tunnelArmedSelectReload = false;
    return realFetch(input, init).then((response) => {
      if (response.ok) activate();
      return response;
    });
  }
  const coreDownloadHangMs = Number(workerData.coreDownloadHangMs) || 0;
  if (coreDownloadHangMs > 0 && url.includes('/mihomo/releases/download/')) {
    globalThis.__tunnelCoreDownloadStarts = (globalThis.__tunnelCoreDownloadStarts || 0) + 1;
    const signal = init?.signal;
    const never = new Promise(() => {});
    const timeout = new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error('core download stub timeout')), coreDownloadHangMs);
    });
    return withAbort(Promise.race([never, timeout]), signal).catch((error) => {
      if (signal?.aborted === true) {
        globalThis.__tunnelCoreDownloadAborts = (globalThis.__tunnelCoreDownloadAborts || 0) + 1;
      }
      throw error;
    });
  }
  if (EGRESS_HOSTS.some((host) => url.includes(host))) {
    egressCounter.value += 1;
    const signal = init?.signal;
    const respond = () => new Response(JSON.stringify({ ip: '198.51.100.9' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const httpError = (status) => new Response(`egress http ${status}`, { status });
    if (egressMode === 'fail') return withAbort(Promise.reject(new TypeError('fetch failed: connect ECONNREFUSED 203.0.113.1:443')), signal);
    if (egressMode === 'hang') return withAbort(new Promise(() => {}), signal);
    // 全部检测服务都 HTTP 5xx：覆盖 runEgressCheck 的 !response.ok 分支。
    if (egressMode === 'http-502') return withAbort(Promise.resolve(httpError(502)), signal);
    // 第一个服务失败、第二个成功：覆盖「三个服务依次回落」分支。
    if (egressMode === 'fallback') {
      return withAbort(Promise.resolve(url.includes('ifconfig.me') ? httpError(502) : respond()), signal);
    }
    if (egressMode === 'slow-ok') {
      return withAbort(new Promise((resolve) => setTimeout(() => resolve(respond()), Number(workerData.egressDelayMs) || 1200)), signal);
    }
    return withAbort(Promise.resolve(respond()), signal);
  }
  return realFetch(input, init);
};

let apiHandler = null;
// 回归锁定：宿主仍可提供 tools 服务，插件不得再向它注册任何工具。
const toolRegistrations = [];

/** 假内核的 HTTP API：只回答 connectInternal 这一步真正要读的几项。 */
function startFakeCoreApi(configPath) {
  let text = '';
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    text = '';
  }
  const port = Number((/external-controller:\s*127\.0\.0\.1:(\d+)/.exec(text) || [])[1] || 0);
  const secret = ((/(?:^|\n)secret:\s*"?([^"\n]+)"?/.exec(text) || [])[1] || '').trim();

  const server = http.createServer((req, res) => {
    const send = (status, payload) => {
      const body = payload === undefined ? '' : JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    };
    const auth = String(req.headers.authorization || '');
    if (secret !== '' && auth !== `Bearer ${secret}`) {
      send(401, { message: 'unauthorized' });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    // 内核自己发起的节点延迟测试：/proxies/<node>/delay
    if (url.pathname.endsWith('/delay')) {
      if (workerData.nodeDelay === false) {
        send(504, { message: 'Timeout' });
        return;
      }
      const delayMs = Number(workerData.nodeDelayMs) || 0;
      if (delayMs > 0) setTimeout(() => send(200, { delay: 12 }), delayMs);
      else send(200, { delay: 12 });
      return;
    }
    if (url.pathname.startsWith('/proxies/')) {
       if (req.method === 'PUT') {
           coreStats.selects += 1;
           if (workerData.selectFail === true) {
             send(502, { message: 'injected select failure' });
             return;
           }
           const delayMs = Number(workerData.selectDelayMs) || 0;
           if (delayMs > 0) setTimeout(() => send(204, undefined), delayMs);
           else send(204, undefined);
           return;
         }
      // waitForGroup 只要求 all 是数组；selectOnCore 只是 PUT 一个名字。
      send(200, { name: 'PROXY', type: 'Selector', now: 'node-1', all: ['node-1'] });
      return;
    }
    if (url.pathname === '/version') {
      const payload = { version: workerData.coreVersion || 'v1.19.33-fake', meta: true };
      const delay = Number(workerData.coreApiDelayMs) || 0;
      if (delay > 0) setTimeout(() => send(200, payload), delay);
      else send(200, payload);
      return;
    }
    send(200, {});
  });
  server.on('error', () => {});
  server.listen(port, '127.0.0.1');
  return server;
}

/**
 * 配置自检（mihomo -t）：slowCheckMs 用来占住队列；checkFailure 模拟自检失败；
 * signal 被 abort 时像真实子进程被终止一样提前落定（并记录 checkAborts）。
 */
function fakeCheckHandle(options = {}) {
  const slowMs = Number(workerData.slowCheckMs) || 0;
  const failure = workerData.checkFailure === true;
  const result = failure ? { exitCode: 1, signal: null } : { exitCode: 0, signal: null };
  const done = new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(value);
    };
    if (slowMs > 0) timer = setTimeout(() => finish(result), slowMs);
    else finish(result);
    const signal = options.signal;
    if (signal !== undefined && signal !== null) {
      const onAbort = () => {
        coreStats.checkAborts += 1;
        finish({ exitCode: 1, signal: 'SIGTERM' });
      };
      if (signal.aborted === true) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return {
    collected: {
      stdout: { readFrom: () => ({ text: failure ? '' : 'configuration file test is successful' }) },
      stderr: { readFrom: () => ({ text: failure ? 'proxy 0: unsupported proxy type: x\n' : '' }) },
    },
    done,
    terminate() {},
    waitForExit() { return Promise.resolve(); },
  };
}

// 假内核的统计与崩溃入口：内核退出路径（failFromCoreExit）必须能被测试触发。
const coreStats = { spawns: 0, terminations: 0, waits: 0, aborts: 0, checkAborts: 0, selects: 0 };
let activeFakeCore = null;
const fakeCores = [];

/** 真正的内核进程替身：起 API server；done 默认永不落定，崩溃时可显式结束。 */
function fakeCoreHandle(options = {}) {
  const server = startFakeCoreApi(path.join(workerData.dir, 'config.yaml'));
  coreStats.spawns += 1;
  // 记录传给 spawn 的 AbortSignal 何时被 abort：apply() 重入时必须中止旧任务，
  // 否则旧内核/请求还会在后台继续跑（M14）。
  if (options.signal !== undefined && options.signal !== null) {
    if (options.signal.aborted === true) coreStats.aborts += 1;
    else {
      options.signal.addEventListener('abort', () => { coreStats.aborts += 1; }, { once: true });
    }
  }
  let logText = '';
  let resolveDone = null;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const state = {
    crashed: false,
    crash() {
      if (state.crashed) return;
      state.crashed = true;
      logText = 'level=error msg="fake core exited for test"';
      resolveDone({ exitCode: 1, signal: null });
    },
  };
  activeFakeCore = state;
  fakeCores.push(state);
  const handle = {
    done,
    collected: {
      stdout: { readFrom: () => ({ text: logText }) },
      stderr: { readFrom: () => ({ text: '' }) },
    },
    terminate() {
      coreStats.terminations += 1;
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // 已关闭。
      }
    },
    waitForExit() {
      coreStats.waits += 1;
      const wait = Number(workerData.coreWaitForExitMs) || 0;
      return wait > 0
        ? new Promise((resolve) => setTimeout(resolve, wait))
        : Promise.resolve();
    },
  };
  return handle;
}

// 宿主为每次 apply() 建立独立的 effect scope：旧实例的 disposer 与新实例的
// disposer 必须分开记录，测试才能只调用旧实例的 disposer 来复现「迟到的旧
// 卸载」竞态（F4），而不是把所有实例的 disposer 混在一起调用。
const effectDisposersByInstance = [];
let currentEffectDisposers = null;
globalThis.__tunnelShutdownOnProxyInstall = workerData.shutdownOnProxyInstall === true;
globalThis.__tunnelTriggerShutdown = () => {
  const list = effectDisposersByInstance[effectDisposersByInstance.length - 1] || [];
  for (const fn of list) {
    try {
      const result = fn();
      if (result !== undefined && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // 忽略
    }
  }
};
// 大多数用例沿用真实宿主形态（提供 tools 服务并记录注册调用）；hostTools:'absent'
// 用于验证插件不依赖该服务也能激活。
const hostToolsMode = String(workerData.hostTools || 'present');
const ctx = {
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  effect(fn) {
    const d = fn();
    const dispose = () => { if (typeof d === 'function') return d(); };
    if (currentEffectDisposers !== null) currentEffectDisposers.push(dispose);
    return dispose;
  },
  webServer: { register({ handler }) { apiHandler = handler; return () => {}; } },
  ...(hostToolsMode === 'absent'
    ? {}
    : { tools: { register(tool) { toolRegistrations.push(tool); return () => {}; } } }),
  connection: (() => {
    const mode = String(workerData.connectionApi);
    const owner = { peer: { principal: { kind: 'owner' } } };
    if (mode.startsWith('dsh3')) {
      return {
        admit: () => {
          if (mode === 'dsh3-async') return Promise.resolve(owner);
          if (mode === 'dsh3-async-undefined') return Promise.resolve({ ...owner, rejection: undefined });
          if (mode === 'dsh3-object') return { rejection: { code: 403 } };
          if (mode === 'dsh3-badvalue') return { rejection: 'nope' };
          // ISSUE-06 矩阵：可选字段形态（字段在但值为 undefined）、null、数字状态码。
          if (mode === 'dsh3-undefined') return { ...owner, rejection: undefined };
          if (mode === 'dsh3-undefined-viewer') return { peer: { principal: { kind: 'viewer' } }, rejection: undefined };
          if (mode === 'dsh3-null') return { ...owner, rejection: null };
          if (mode === 'dsh3-401') return { rejection: 401 };
          if (mode === 'dsh3-403') return { rejection: 403 };
          if (mode === 'dsh3-503') return { rejection: 503 };
          return owner;
        },
      };
    }
    return {
      requestRejection: () => {
        if (mode === 'legacy-401') return 401;
        if (mode === 'legacy-object') return Promise.resolve({ code: 403 });
        if (mode === 'legacy-null') return null;
        if (mode === 'legacy-string') return 'nope';
        return undefined;
      },
    };
  })(),
  subprocess: {
    spawn(options = {}) {
      if (!fakeCore) throw new Error('测试桩不应启动内核');
      const argv = Array.isArray(options.argv) ? options.argv : [];
      return argv.includes('-t') ? fakeCheckHandle(options) : fakeCoreHandle(options);
    },
  },
};

const mod = await import(pathToFileURL(path.resolve(workerData.entry)).href);
// 宿主热重载时会在这个模块实例上再跑一遍 apply()：模块级 state/runtime 被重置，
// loadState 重新从磁盘读。测试需要一个能重现那一刻的入口（见 reapply）。
function activate() {
  const instanceDisposers = [];
  effectDisposersByInstance.push(instanceDisposers);
  const previousDisposers = currentEffectDisposers;
  currentEffectDisposers = instanceDisposers;
  try {
    if (fakeCore) {
      // 自定义内核路径只要「文件存在」即可（ensureCore 对自定义路径跳过 pin）。
      const corePath = path.join(workerData.dir, 'fake-core.bin');
      writeFileSync(corePath, '');
      if (Number(workerData.coreDownloadHangMs) > 0) {
        mod.apply(ctx, {});
        return;
      }
      mod.apply(ctx, { corePath });
      return;
    }
    mod.apply(ctx, { corePath: 'C:/nonexistent/mihomo.exe' });
  } finally {
    currentEffectDisposers = previousDisposers;
  }
}
activate();
if (Number(workerData.leftoverProxyDisposeDelayMs) > 0) {
  if (mod.__testRuntime === null || typeof mod.__testRuntime !== 'object') {
    throw new Error('当前入口没有提供 __testRuntime，无法构造 C7 遗留资源');
  }
  mod.__testRuntime.proxyDispose = async () => {
    await new Promise((resolve) => setTimeout(resolve, Number(workerData.leftoverProxyDisposeDelayMs)));
  };
}

function call(body, peerOverride = undefined) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = Readable.from([payload]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json', 'content-length': String(payload.length) };
    const res = {
      statusCode: 200, headersSent: false, setHeader() {},
      end(text) {
        this.headersSent = true;
        // 403/405 等拒绝是空 body：resolve 一个可断言的结果，不能让调用悬挂。
        if (text === undefined || text === '') { resolve({ ok: false, status: this.statusCode }); return; }
        resolve(JSON.parse(text));
      },
    };
    const peer = peerOverride !== undefined
      ? peerOverride
      : (workerData.connectionApi === 'dsh3' ? { principal: { kind: workerData.connectionPeerKind || 'owner' } } : undefined);
    apiHandler(req, res, peer);
  });
}

parentPort.on('message', async (msg) => {
  const failure = (error) => ({
    message: String(error?.message ?? error),
    code: typeof error?.code === 'string' ? error.code : undefined,
  });
  // 同一 tick 内并发发出多个请求。
  //
  // 为什么要专门留这个入口：每条 message 是独立事件，微任务队列会在两条之间
  // 排空 —— 分别 post 两次「连接」时，第一条往往已经在第二条被处理前跑完了，
  // 根本构不成并发，测不出队列竞态。
  if (msg.batch) {
    try {
      const results = await Promise.all(
        msg.batch.map((body) => {
          // 批里可以夹一个「重载」项：sync 立即重载（抢在本轮微任务之前），
          // afterMs 延迟重载（让排队的写盘任务先入队、再换实例）。
          if (body && typeof body.reapply === 'object') {
            const after = Number.isFinite(body.reapply.afterMs) ? body.reapply.afterMs : 0;
            if (after > 0) return new Promise((resolve) => setTimeout(() => { activate(); resolve({ ok: true }); }, after));
            activate();
            return Promise.resolve({ ok: true });
          }
          return call(body);
        }),
      );
      parentPort.postMessage({ id: msg.id, result: results });
    } catch (error) {
      parentPort.postMessage({ id: msg.id, error: failure(error) });
    }
    return;
  }
  if (msg.reapply) {
    // 单独一次重载：等价于宿主在运行时重跑 apply()。
    if (Number.isFinite(msg.reapply.afterMs) && msg.reapply.afterMs > 0) {
      await new Promise((r) => setTimeout(r, msg.reapply.afterMs));
    }
    activate();
    parentPort.postMessage({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.type === 'toolRegistrations') {
    parentPort.postMessage({
      id: msg.id,
      result: {
        count: toolRegistrations.length,
        names: toolRegistrations.map((tool) => (tool && typeof tool.name === 'string' ? tool.name : null)),
        hostTools: hostToolsMode,
      },
    });
    return;
  }
  if (msg.type === 'egressCalls') {
    parentPort.postMessage({ id: msg.id, result: { count: egressCounter.value } });
    return;
  }
  if (msg.type === 'egressMode') {
    egressMode = typeof msg.mode === 'string' ? msg.mode : egressMode;
    parentPort.postMessage({ id: msg.id, result: { mode: egressMode } });
    return;
  }
  if (msg.type === 'armSelectReload') {
    globalThis.__tunnelArmedSelectReload = true;
    parentPort.postMessage({ id: msg.id, result: { ok: true } });
    return;
  }
  // 让假内核「真的退出」：覆盖 handle.done → failFromCoreExit 的崩溃路径。
  if (msg.type === 'crashCore') {
    const target = Number.isInteger(msg.index) ? fakeCores[msg.index] : activeFakeCore;
    if (target === undefined || target === null) {
      parentPort.postMessage({ id: msg.id, error: '当前没有运行中的假内核' });
      return;
    }
    target.crash();
    parentPort.postMessage({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.type === 'coreStats') {
    parentPort.postMessage({ id: msg.id, result: { ...coreStats } });
    return;
  }
  // 只读运行时探针：用于断言热重载后旧流程没有把句柄/代理写回新实例。
  if (msg.type === 'runtimeProbe') {
    const runtime = mod.__testRuntime;
    parentPort.postMessage({
      id: msg.id,
      result: {
        hasProxyDispose: typeof runtime?.proxyDispose === 'function',
        hasCoreHandle: runtime?.coreHandle !== null && runtime?.coreHandle !== undefined,
        phase: runtime?.phase ?? null,
        disposed: runtime?.disposed ?? null,
        connected: runtime?.connected ?? null,
        lastError: runtime?.lastError ?? null,
        connectGeneration: runtime?.connectGeneration ?? null,
        proxyInstalls: globalThis.__tunnelProxyInstalls || 0,
        proxyDisposes: globalThis.__tunnelProxyDisposes || 0,
        proxyDisposeCompletions: globalThis.__tunnelProxyDisposeCompletions || 0,
        httpProxy: process.env.http_proxy ?? null,
        httpsProxy: process.env.https_proxy ?? null,
        noProxy: process.env.no_proxy ?? null,
        httpProxyUpper: process.env.HTTP_PROXY ?? null,
        httpsProxyUpper: process.env.HTTPS_PROXY ?? null,
        noProxyUpper: process.env.NO_PROXY ?? null,
        proxyTarget: globalThis.__tunnelProxyTarget ?? null,
        allocateStarts: globalThis.__tunnelAllocateStarts || 0,
        coreDownloadStarts: globalThis.__tunnelCoreDownloadStarts || 0,
        coreDownloadAborts: globalThis.__tunnelCoreDownloadAborts || 0,
        fetchCalls: globalThis.__tunnelFetchCalls || 0,
        stateRenames: globalThis.__tunnelStateRenames || 0,
        stateChmods: globalThis.__tunnelStateChmods || 0,
        stateWrites: globalThis.__tunnelStateWrites || 0,
        subscriptionStallRequests: subscriptionStallRequests.value,
        applyInstances: effectDisposersByInstance.length,
      },
    });
    return;
  }
  if (msg.type === 'shutdown') {
    try {
      // 默认沿用旧行为：调用所有实例的 disposer（等价于宿主整体卸载）。
      // 指定 instance 时只调用那一次 apply() 注册的 disposer，用来构造
      // 「新实例已 apply，旧实例的 disposer 才迟到」的顺序（F4）。
      const instances = Number.isInteger(msg.instance)
        ? [msg.instance]
        : effectDisposersByInstance.map((_list, index) => index);
      const disposers = instances.flatMap((index) => effectDisposersByInstance[index] ?? []);
      const results = disposers.map((fn) => {
        try { return fn(); } catch { return undefined; }
      });
      await Promise.all(results.map((value) => Promise.resolve(value).catch(() => {})));
      parentPort.postMessage({ id: msg.id, result: { ok: true, disposers: disposers.length, instances } });
    } catch (error) {
      parentPort.postMessage({ id: msg.id, error: failure(error) });
    }
    return;
  }
  if (msg.type === 'sleep') {
    await new Promise((r) => setTimeout(r, msg.ms));
    parentPort.postMessage({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.type === 'waitReady') {
    try {
      // 仅启动屏障使用 owner peer：鉴权拒绝会在 await ready 之前提前返回，不能
      // 拿普通请求来等初始状态。t.call() 仍按 workerData 配置的鉴权模式执行。
      const result = await call({ action: 'state' }, { principal: { kind: 'owner' } });
      parentPort.postMessage({ id: msg.id, result });
    } catch (error) {
      parentPort.postMessage({ id: msg.id, error: failure(error) });
    }
    return;
  }
  try {
    const result = await call(msg.body);
    parentPort.postMessage({ id: msg.id, result });
  } catch (error) {
    parentPort.postMessage({ id: msg.id, error: failure(error) });
  }
});
parentPort.postMessage({ id: 0, ready: true });
