// 测试脚手架：每个用例在**独立 worker 线程**里启动插件，通过消息驱动 HTTP API。
//
// 为什么必须隔离：index.js 的 runtime 是模块级单例，lib/mihomo.js 的 DATA_DIR
// 在 import 时求值一次。同线程里连起两个实例，第二个会读到第一个的状态 ——
// 表现为「单独跑通过、一起跑就挂」，且挂得毫无道理。
//
// 为什么用 worker 而不是 child_process：子进程的管道 stdio 在受限沙箱里会
// 被拒绝（spawn EPERM）。worker 有独立的模块图与全局环境，隔离效果足够。
import { Worker } from 'node:worker_threads';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(path.dirname(here));
const entryPath = path.join(here, 'worker-entry.js');

let seq = 0;

export const demoNode = {
  name: 'demo', type: 'ss', server: '127.0.0.1', port: 8388,
  cipher: 'aes-128-gcm', password: 'x',
};

export async function boot({
  nodes = [demoNode],
  autoConnect = false,
  ipv6 = false,
  mutateState = null,
  // 假内核模式：subprocess.spawn 被测试桩接住，起一个最小的 mihomo HTTP API。
  // 这样才走得到 connectInternal 的「已连接」分支 —— 真内核的管道 stdio 在
  // 受限沙箱里 EPERM，没有它，出口探测这段逻辑永远没有行为级覆盖。
  fakeCore = false,
  // 出口网络的行为：ok / fail / hang / slow-ok。只影响三个出口检测域名，
  // 内核 API 与订阅请求照常走真实 fetch。
  egress = 'ok',
  // 假内核的节点延迟测试是否通过：false 模拟「节点本身不可达」。
  nodeDelay = true,
  // 假内核 /proxies/<node>/delay 的响应延迟：把 latency 停在 await 上（R-02/R-08）。
  nodeDelayMs = 0,
  // 假内核 /version 的响应延迟：把连接停在 spawn 之后、waitForCore 期间（B3b）。
  coreApiDelayMs = 0,
  // 假内核 handle.waitForExit() 的延迟：让旧连接的 stale cleanup 晚于新连接 install。
  coreWaitForExitMs = 0,
  egressDelayMs = 0,
  // 配置自检（假的 mihomo -t）延迟多久：用来可控地占住 taskQueue，
  // 不再把行为测试押在真实网络对 8.8.8.8:9 的反应上。
  slowCheckMs = 0,
  // 配置自检返回失败（配合 slowCheckMs 复现旧自检结论跨重载污染新实例）。
  checkFailure = false,
  // 假内核 API 的 PUT /proxies/<group>（selectOnCore）延迟多久。
  selectDelayMs = 0,
  // 延迟 allocatePorts 的 listen(0) 回调（PR15-06 窗口）。
  allocatePortsDelayMs = 0,
  // 让 ensureCore 走下载分支并把 fetch 挂起；到时或 abort 才拒绝（PR15-06）。
  coreDownloadHangMs = 0,
  // 直接写入 state.json 的原始文本（用于构造 BOM / 损坏状态）。
  rawState = null,
  // 假代理 dispose 的耗时：用于复现「内核退出清理 vs 新连接」竞态（P3-1）。
  proxyDisposeDelayMs = 0,
  // 假代理 install 的耗时：用于复现「重载落在 installProxy 的 await 期间」（ISSUE-05）。
  proxyInstallDelayMs = 0,
  // 只延迟 config.yaml 的删除，用于复现 failFromCoreExit 第二个 token 守卫（P3-1）。
  removeConfigDelayMs = 0,
  // 延迟 state.json 临时文件的写入，用于复现 replace 写盘 × 热重载窗口（P2）。
  stateWriteDelayMs = 0,
  // 逐次延迟 state.json 的临时文件写入（第 1 次、第 2 次…）：让旧写盘慢、新写盘快（Q4）。
  stateWriteDelays = null,
  // 让指定序号的 state.json 临时文件写入失败（0 = 第 1 次写入），用于失败并发测试。
  stateWriteFailAt = null,
  // 拉长 renameWithRetry 的 20/40ms 退避窗口（R-03 M09），仅测试注入。
  stateRetryDelayMs = 0,
  // 延迟 state.json 的 rename（Q3 检查已通过之后），用于命中写盘后复查（A7）。
  stateRenameDelayMs = 0,
  // 按 rename 序号（0 起）分别延迟 state.json 的提交。
  stateRenameDelays = null,
  // 按 rename 序号注入失败：{ index, code, count }（count 覆盖含重试在内的连续次数）。
  stateRenameFailures = null,
  // 延迟 state.json 自身的 chmod（rename 之后、写盘返回之前）。
  stateChmodDelayMs = 0,
  // 按 chmod 序号（0 起）分别延迟 state.json 的 chmod。
  stateChmodDelays = null,
  // 让损坏 state.json 的备份 copyFile 失败（用于覆盖「备份原文件失败」分支）。
  stateCopyFail = false,
  // 入口预置一个可控延迟的遗留 proxyDispose，用于覆盖 teardown 后复查（C7）。
  leftoverProxyDisposeDelayMs = 0,
  // 模拟宿主在代理 install 返回后立即（第二微任务）卸载：覆盖 R-05 窄窗口。
  shutdownOnProxyInstall = false,
  // 假内核 PUT /proxies/<group> 返回 502：用于构造 spawn 后的连接失败（R-07）。
  selectFail = false,
  // 让订阅抓取进入「已收到响应头、正文永不结束」的卡住状态（R-11/M12）。
  subscriptionStall = false,
  // 把外部 geodata 目录与 DATA_DIR 分开（R-04 外部分支取消测试）。
  externalGeodata = false,
  // 宿主 Connection API：legacy（requestRejection）或 dsh3（admit + Peer）。
  connectionApi = 'legacy',
  // WebServer 传入的 Peer 身份：owner 或 viewer。
  connectionPeerKind = 'owner',
  // 假装运维目录里没有 GeoSite/GeoIP：走 mihomo 的「外部目录缺失」分支（A2）。
  missingGeodata = false,
  // 宿主是否提供 tools 服务：present（默认，记录注册调用）或 absent。
  hostTools = 'present',
  // 初始 loadState 失败（state.phase === 'error'）时是否允许 boot() 正常返回。
  // 默认不允许：初始化失败必须在 boot() 阶段直接报错；只有专门验证损坏状态
  // 启动的用例才显式传 true，并在用例里自己断言 phase/lastError。
  allowBootError = false,
} = {}) {
  seq += 1;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tunnel-w' + seq + '-'));
  const stateFile = path.join(dir, 'state.json');

  const seed = {
    version: 1, subscriptionUrl: '', nodes, selected: nodes[0]?.name ?? '', updatedAt: null,
    format: 'yaml', warnings: [], userinfo: null, hosts: {}, allowInsecure: false,
    ipv6, directHosts: [], autoConnect,
  };
  if (typeof mutateState === 'function') mutateState(seed);
  await writeFile(stateFile, typeof rawState === 'string' ? rawState : JSON.stringify(seed, null, 2));

  const worker = new Worker(entryPath, {
    // path.resolve 而不是 join：TUNNEL_ENTRY 既可以是被测入口的相对路径，
    // 也可以是另一个检出（对照实验）的绝对路径。
    workerData: {
      dir,
      entry: path.resolve(root, process.env.TUNNEL_ENTRY || 'index.js'),
      fakeCore,
      egress,
      nodeDelay,
      nodeDelayMs,
      coreApiDelayMs,
      coreWaitForExitMs,
      egressDelayMs,
      slowCheckMs,
      checkFailure,
      selectDelayMs,
      allocatePortsDelayMs,
      coreDownloadHangMs,
      proxyDisposeDelayMs,
      proxyInstallDelayMs,
      removeConfigDelayMs,
      stateWriteDelayMs,
      stateWriteDelays,
      stateWriteFailAt,
      stateRetryDelayMs,
      stateRenameDelayMs,
      stateRenameDelays,
      stateRenameFailures,
      stateChmodDelayMs,
      stateChmodDelays,
      stateCopyFail,
      leftoverProxyDisposeDelayMs,
      shutdownOnProxyInstall,
      selectFail,
      subscriptionStall,
      externalGeodata,
      connectionApi,
      connectionPeerKind,
      missingGeodata,
      hostTools,
    },
  });

  let nextId = 1;
  const pending = new Map();

  const cleanup = async () => {
    const problems = [];
    try { await worker.terminate(); }
    catch (error) { problems.push(`terminate: ${error?.message ?? error}`); }
    try { await rm(dir, { recursive: true, force: true }); }
    catch (error) { problems.push(`rm(${path.basename(dir)}): ${error?.message ?? error}`); }
    if (problems.length > 0) console.warn(`[tunnel-harness] 清理失败：${problems.join('；')}`);
  };

  worker.on('message', (msg) => {
    if (msg.ready) { pending.get(0)?.resolve(msg); return; }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) {
      const info = typeof msg.error === 'string' ? { message: msg.error } : msg.error;
      const error = new Error(info.message);
      if (typeof info.code === 'string') error.code = info.code;
      waiter.reject(error);
    } else waiter.resolve(msg.result);
  });
  worker.on('error', (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  worker.on('exit', (code) => {
    if (pending.size === 0) return;
    const error = new Error(`worker 已退出（退出码 ${code}），请求未完成`);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });

  const ready = new Promise((resolve, reject) => {
    const settle = (fn) => (value) => {
      clearTimeout(timer);
      pending.delete(0);
      fn(value);
    };
    const waiter = { resolve: settle(resolve), reject: settle(reject) };
    const timer = setTimeout(() => waiter.reject(new Error('worker 启动超时')), 20000);
    timer.unref?.();
    pending.set(0, waiter);
  });
  try {
    await ready;
  } catch (error) {
    // ready 超时或 worker 启动失败时调用方还拿不到 t，不能留下 worker/临时目录。
    await cleanup();
    throw error;
  }

  const send = (msg, timeoutMs = 40000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('worker 无响应: ' + JSON.stringify(msg).slice(0, 80)));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    worker.postMessage({ id, ...msg });
  });

  // worker 的 ready 只表示 apply() 同步段返回，loadState 仍在进行。专用
  // waitReady 屏障以 owner 身份走 API handler 的 await ready（避开鉴权拒绝的
  // 提前返回），等含 loadState 的初始化落定后再返回；固定 sleep 在慢 runner
  // 上会让测试抢在 loadState 之前改动 state.json。
  try {
    const bootState = await send({ type: 'waitReady' });
    const bootPhase = bootState?.state?.phase;
    const bootPhaseOk = bootPhase === 'idle' || (allowBootError && bootPhase === 'error');
    if (bootState?.ok !== true || !bootPhaseOk) {
      const lastError = bootState?.state?.lastError;
      const expected = allowBootError ? 'idle 或 error' : 'idle';
      throw new Error(`初始状态握手失败（期望 state.phase 为 ${expected}，实际为 ${bootPhase ?? '未知'}）${lastError ? `：${lastError}` : `：${JSON.stringify(bootState).slice(0, 200)}`}`);
    }
  } catch (error) {
    // 握手失败时调用方还拿不到 t，不能把 worker 和临时目录留给后续用例。
    await cleanup();
    throw error;
  }

  const call = (body, timeoutMs = 40000) => send({ body }, timeoutMs);
  /** 宿主 tools.register 被调用的次数与工具名（回归锁定：必须为 0）。 */
  const toolRegistrations = () => send({ type: 'toolRegistrations' });
  /** 同一 tick 内并发发出多个请求，用于制造真实的队列竞态。 */
  const callBatch = (bodies) => send({ batch: bodies }, 60000);
  /** 模拟宿主热重载：在同一个模块实例上再跑一遍 apply()。 */
  const reapply = (afterMs = 0) => send({ reapply: { afterMs } });
  const state = async () => (await call({ action: 'state' })).state;
  /** 出口检测域名被请求了几次（用于断言每次连接只探测一次）。 */
  const egressCalls = async () => (await send({ type: 'egressCalls' })).count;
  /** 切换出口网络行为：ok / fail / hang / slow-ok / http-502 / fallback。 */
  const setEgressMode = (mode) => send({ type: 'egressMode', mode });
  /** 让假内核真实退出（走 handle.done → failFromCoreExit）。可指定第 N 个内核（0 起）。 */
  const crashCore = (index = null) => send({ type: 'crashCore', index });
  /** 武装下一次 PUT /proxies/<group>：其响应正常返回给 selectNode 之前触发热重载（M13）。 */
  const armSelectReload = () => send({ type: 'armSelectReload' });
  /** 假内核的 spawn / terminate 次数：守护热重载不丢内核。 */
  const coreStats = () => send({ type: 'coreStats' });
  /** 只读运行时探针：断言没有旧流程把 proxyDispose/coreHandle 写回新实例。 */
  const runtimeProbe = () => send({ type: 'runtimeProbe' });
  /**
   * 模拟宿主卸载：调用 ctx.effect 收集到的 disposers（含 shutdown）。
   * 传入 instance（0 起的 apply 次数）时只调用该实例的 disposers，
   * 用于模拟旧实例 disposer 晚于新实例 apply 才到达（F4）。
   */
  const shutdown = (timeoutMs = 40000, instance = null) =>
    send({ type: 'shutdown', ...(instance === null ? {} : { instance }) }, timeoutMs);
  const disk = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const wait = (ms) => send({ type: 'sleep', ms }, ms + 10000);
  // 每轮测试都会 mkdtemp（带两份 1.1MB 占位数据），不清理会留下几十 MB/轮。
  // terminate 是异步的，等它落定再删目录，避免和 worker 收尾竞争。
  const kill = () => cleanup();

  return { call, callBatch, toolRegistrations, reapply, state, disk, wait, kill, dir, stateFile, egressCalls, setEgressMode, crashCore, armSelectReload, coreStats, runtimeProbe, shutdown };
}
