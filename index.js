/**
 * DSH Tunnel 插件的宿主端代码。
 *
 * 一条订阅变成一个本地 mihomo 进程。连接期间，
 * 插件会安装 DSH 的进程级出站代理策略，让 harness 自身的
 * `fetch` 流量（模型请求、联网工具、MCP）以及后续子进程都使用
 * 选中的节点。系统代理和操作系统路由表始终不会被改动。
 */

import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { needsEndpoint, parseSubscription, parseUserinfo } from './lib/subscription.js';
import { isDirectEntry } from './lib/direct-hosts.js';
import { pinnedFetchAny } from './lib/pinned-fetch.js';
import { normalizeForVisit, resolveRedirect } from './lib/redirect-policy.js';
import { assertSafeTarget } from './lib/ssrf-guard.js';
import { describePinned, pinIpv6OnlyServers } from './lib/resolve.js';
import { addConnectWarning, clearConnectWarnings } from './lib/notices.js';
import { renameWithRetry } from './lib/atomic-write.js';
import {
  buildConfig,
  CORE_VERSION,
  coreFetch,
  DATA_DIR,
  LEGACY_DATA_DIR,
  ensureCore,
  ensureGeodata,
  geodataStatus,
  allocatePorts,
  readCoreLog,
  removeConfig,
  resolveCorePath,
  waitForCore,
  waitForGroup,
  writeConfig,
  testConfig,
  describeCoreProblem,
  makeConfigRunner,
  isIpv6LiteralServer,
} from './lib/mihomo.js';

const API_PATH = '/dsh-tunnel/api';
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const MAX_SUBSCRIPTION_BYTES = 6 * 1024 * 1024;
const MAX_DIRECT_HOSTS = 200;
/**
 * 订阅响应体最长可以等待多久才到达。
 *
 * 拨号本身对每个地址有独立的上限，但连接建立后这个上限就不再适用：
 * 如果服务器发完响应头就卡住，读取会被永久阻塞，
 * 而 API 队列是串行的。
 */
const BODY_READ_TIMEOUT_MS = 30_000;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
/** 宿主代理 dispose 的等待上限；超时后不再让一条坏掉的收尾永久堵住整条串行链。 */
const PROXY_DISPOSE_TIMEOUT_MS = 5_000;
/**
 * 启动后延迟多久尝试自动连接。
 *
 * 留出宿主把 webServer / subprocess / connection 注册完的时间；太早拉内核
 * 会撞上宿主自己的初始化，表现为一条看起来毫无道理的失败。
 */
const AUTO_CONNECT_DELAY_MS = 1_200;

/** 直接粘贴进订阅输入框的节点 URI，每行一条。 */
const NODE_URI = /^(?:ss|vmess|trojan|vless|hysteria2|hy2|tuic|socks|socks5|socks5h):\/\//i;
const EGRESS_URLS = ['https://ifconfig.me/ip', 'https://api.ipify.org?format=json', 'https://ipinfo.io/ip'];
const DELAY_URL = 'https://www.gstatic.com/generate_204';

/**
 * 新建一份空状态。
 *
 * 首次启动与 apply() 重载都从这里取初值，字段列表只在一处维护：以前两处各写
 * 一遍，重载时漏列一个字段就会让结构缺项（见 directHosts 的说明）。
 */
function createEmptyState() {
  return {
    subscriptionUrl: '',
    nodes: [],
    selected: '',
    updatedAt: null,
    format: null,
    warnings: [],
    userinfo: null,
    hosts: {},
    allowInsecure: false,
    ipv6: false,
    // loadState 会从磁盘填入它；先放空数组让结构在读取完成前保持合法。
    directHosts: [],
    /**
     * 自动连接开关（用户设置，默认关闭）。
     *
     * 它记录**用户要不要**下次启动自动连，不是「上次退出时连没连」的快照。
     * 只有设置页的开关会改写它：连接成功、主动断开、连接失败都不碰，否则
     * 用户分不清这个开关是谁打开的，也没法表达「这次手动连、下次别连」。
     *
     * 失败时更不能被清成 false —— 否则一次网络抖动就把开关永久关掉，用户
     * 再也等不到下次自动重连。
     */
    autoConnect: false,
  };
}

/**
 * @typedef {{
 *   subscriptionUrl: string,
 *   nodes: Array<Record<string, unknown>>,
 *   selected: string,
 *   updatedAt: string | null,
 *   format: string | null,
 *   warnings: string[],
 *   userinfo: Record<string, number> | null,
 *   hosts: Record<string, string>,
 *   allowInsecure: boolean,
 *   ipv6: boolean,
 *   directHosts: string[],
 *   autoConnect: boolean,
 * }} TunnelState
 */
/** @type {TunnelState} */
let state = createEmptyState();

const runtime = {
  disposed: false,
  phase: 'idle',
  connected: false,
  port: null,
  apiPort: null,
  secret: null,
  group: null,
  coreVersion: null,
  exitIp: null,
  /**
   * 连接后自动出口检测的结果。**不落盘**：它是对「此刻网络」的观察，不是
   * 用户设置；写进 state.json 会让下次启动把上一轮的结论当成事实展示。
   *
   * status: 'unknown' | 'checking' | 'ok' | 'failed'
   * message: 面向用户的失败原因（只有 failed 时非 null）
   */
  egress: { status: 'unknown', message: null, latencyMs: null },
  /**
   * 出口检测的代号，每次发起检测（自动或手动）递增。
   *
   * 同一连接上可能同时存在后台探测与用户手点的「测试出口」：谁最后发起谁
   * 说了算，先发起的迟到结果不能覆盖后发起的新结论。连接层面的失效另外由
   * `generation` 兜住（断开/崩溃/重连都会递增）。
   */
  egressEpoch: 0,
  lastError: null,
  coreHandle: null,
  coreAbort: null,
  // 用户中途断开连接时，中止地理数据下载。
  connectAbort: null,
  /**
   * 「用户要求取消」的独立标记。
   *
   * 不能在 throwIfCancelled 里只看 connectAbort：teardownRuntime 会先
   * abort() 再把它置 null，而取消之后连接流程仍在跑 —— 此时
   * `runtime.connectAbort?.signal.aborted` 得到 undefined，检查变成空操作，
   * 用户点了取消却照样把内核拉起来。这个标记只由连接流程自己复位。
   */
  cancelRequested: false,
  /**
   * 「用户主动断开」的代号，**只在 disconnectInternal 里**递增。
   *
   * 排队中的连接只凭 cancelRequested 判断是不行的 —— connectInternal 一开始
   * 就会把它重置为 false，于是「用户在排队期间点了断开」这件事被抹掉，队列
   * 一空照样把内核拉起来。入队时记下当时的代号，真正开跑时再比一次。
   *
   * 关键：失败清理、内核崩溃、插件卸载也都会走 teardownRuntime，它们**不是**
   * 用户的停止意图。曾经把这个计数放在 teardownRuntime 里，后果是第一次连接
   * 失败（比如内核路径写错）之后，队列里排着的第二次连接直接报「连接已取消」，
   * 连试都不试 —— 用户连点两次「连接」就会撞上。
   */
  userDisconnectEpoch: 0,
  /**
   * 内核二进制是否已通过 SHA256 pin 校验。
   *
   * `coreAvailable` 只能说明文件存在 —— 被篡改的内核同样"存在"，设置页会
   * 显示成"内核已就绪"，用户点连接才被拒绝。这个字段记录真正的校验结果，
   * 让界面状态与实际可用性一致。null 表示尚未校验（还没连过）。
   */
  coreVerified: null,
  exitState: null,
  proxyDispose: null,
  generation: 0,
  /**
   * 连接尝试代号：每次 connectInternal 真正开始（通过 enqueue 守卫后）递增。
   * 同一实例内 disconnect→connect 会让旧尝试的收尾与新尝试并存；旧尝试的
   * catch/收尾只有在代号仍等于自己时才允许改共享 runtime/phase（PR15-03）。
   */
  connectGeneration: 0,
  stopping: false,
};

/**
 * 仅供测试构造「入口时已有遗留资源」的异常状态（C7）：worker-entry 在调用
 * connect 前通过它设置一个可控延迟的 proxyDispose。生产代码不读取这个导出。
 */
export const __testRuntime = runtime;

let ready = Promise.resolve();
let taskQueue = Promise.resolve();
/**
 * state.json 的写盘链。
 *
 * 和 taskQueue 是两条独立的串行链：开关不排队（见 dispatch 的 setAutoConnect）、
 * 但要和「选节点 / 订阅更新 / 连接收尾」这些写在同一条链上，否则两次 rename
 * 会撞在同一个目标上 —— Windows 直接 EPERM，而且先取快照的那次可能后落盘，
 * 把新值覆盖成旧的。
 */
let saveChain = Promise.resolve();
/**
 * 写盘链的实例代号，每次 apply() 递增。
 *
 * 热重载时宿主会在同一个模块实例上再跑一遍 apply()，而旧实例可能还有写盘任务
 * 排在 saveChain 上。那些任务执行时读到的是**新实例**的 state —— 重载刚把
 * state 重置成空、loadState 还没填回来，于是旧任务把空状态写进磁盘，覆盖掉
 * 刚落盘的用户数据。写盘任务带上自己的代号、执行时比对，就能让旧实例的写入
 * 直接作废，而不是拿它去覆盖新状态。
 */
let stateEpoch = 0;
/**
 * state.json 的**提交锁**：实际 rename（以及失配后的回滚）必须跨实例串行。
 *
 * 与 saveChain 不同，这条链**不能**在 apply() 里重置：旧实例可能已经走到
 * rename 的 await 上（Windows 占用重试、慢盘、杀软扫描都会拉长这段），此时
 * 新实例若同时 loadState / 写盘，就会读到旧值或互相覆盖。只把「写临时文件」
 * 留在可并行的 saveChain 里（Q4 要求新实例不被旧慢写盘阻塞），提交这一段按
 * 到达顺序跨实例排队：旧提交若在 await 期间发现已重载，会在同一个锁内把
 * 自己刚覆盖的文件回滚到之前的字节，然后才释放锁（见 writeStateFile）。
 */
let stateCommitChain = Promise.resolve();
/**
 * config.yaml 的当前归属令牌（{ epoch }）与跨实例串行链。
 *
 * config.yaml 是固定路径、含节点凭据与 api secret 的共享文件。apply() 重入时
 * 旧实例可能刚写过它却还没有句柄（ISSUE-03），也可能有一段后台 removeConfig()
 * 还在跑（ISSUE-04）；只按路径删会删掉新实例刚写好的配置。这里让每次写入/
 * 清理都带归属令牌，并在同一条链上执行：清理只在令牌仍是当前归属时才删，
 * 写入与删除不会交错。链同样不能随 apply() 重置。
 */
let configOwner = null;
let configChain = Promise.resolve();
/**
 * 代理环境变量安装/恢复的跨实例串行链与当前归属令牌。
 *
 * 宿主的 installProxyFromEnvironment 会保存安装前的 env、在返回的 dispose 里
 * 恢复它。旧 dispose 与新 install 并行/乱序时会把新连接刚写好的 http_proxy
 * 覆盖回 unset（PR15-02）。install/dispose 一律排进 proxyChain，dispose 只有在
 * 仍持有归属令牌时才执行；apply() 的后台清理也必须进这条链。
 */
let proxyChain = Promise.resolve();
let proxyOwner = null;
/**
 * 已交给 proxyChain 执行或等待的代理句柄。installProxy 返回后、写回 runtime
 * 之前的窄窗口里，宿主 disposer 看不到 runtime.proxyDispose；局部句柄必须仍
 * 可被同一把锁识别为已登记，避免与 catch 中的补偿释放重复 dispose。
 */
const proxyDisposeLeases = new WeakMap();
/**
 * 正在进行的 teardown / 代理清理 / 内核退出收尾；新的 connectInternal 在开始
 * 新连接前等它落定，不能只看 runtime 字段是否已被同步摘空（PR15-03）。
 */
let pendingCleanup = Promise.resolve();
/**
 * loadState 是否**成功**读过磁盘。
 *
 * 写盘守卫只看 `await ready` 不够：`ready` 把 loadState 的失败也吃掉了（catch
 * 里只记 lastError、把 phase 置 error），失败同样「结束」，`await ready` 照样
 * 立刻返回。而这时 state 是 apply() 重置后的空对象 —— 读失败之后再落一次盘，
 * 磁盘上还能救回来的 nodes / subscriptionUrl / selected 会被一起抹掉，接口却
 * 回 ok:true。所以除了「读成功」，只有「这次写的是完整状态」（导入订阅、删除
 * 订阅）才允许落盘。
 */
let stateLoaded = false;
/** 拒绝写盘时的提示：要让用户知道不是点坏了，而是磁盘根本没读出来。 */
const STATE_NOT_LOADED_MESSAGE =
  '本地状态读取失败，为避免用空状态覆盖磁盘上的订阅与节点，本次修改未保存；请重新导入订阅，或先修复 state.json';
/** 启动自动连接的定时器句柄：apply/shutdown 要能取消它，避免旧实例的定时器打进新实例。 */
let autoConnectTimer = null;
/**
 * 链上最后一个「已排队但还没提交到 state」的自动连接写入；null 表示没有排队。
 *
 * 存在的原因见 rememberAutoConnect：那里是「先落盘、成功后再提交内存」，
 * 所以 state.autoConnect 在整个写盘期间停在旧值，不能拿它做「值没变就跳过」
 * 的判据 —— 那会把用户的连续点击判成重复并静默丢弃。
 *
 * `promise` 是这条写入自己的成败：同值的第二次点击必须等它落定再回包，否则
 * 回来的还是提交前的旧值（界面显示未勾选、磁盘却是勾选）。
 *
 * @type {{ value: boolean, promise: Promise<void> } | null}
 */
let pendingAutoConnect = null;
let httpProxyPromise;
let shutdownPromise;
/** 独立订阅请求的实例级取消信号；apply / shutdown 时中止旧请求。 */
let subscribeAbort = new AbortController();
let hostContext;
let configuredCorePath = '';
/** 插件配置里用户希望固定走 DIRECT 的额外 hosts/IP。 */
let configuredDirectHosts = [];

export const inject = ['webServer', 'connection', 'subprocess'];

/** 按级别写宿主日志；logger 缺失或没有对应方法时静默跳过。 */
function logAt(level, message) {
  const logger = hostContext?.logger;
  if (logger && typeof logger[level] === 'function') logger[level](`tunnel: ${message}`);
}

function logInfo(message) {
  logAt('info', message);
}

function logWarn(message) {
  logAt('warn', message);
}

/** 静默中止一个 AbortController：请求可能已经结束，重复 abort 也不该影响流程。 */
function abortQuietly(controller) {
  if (controller === null || controller === undefined) return;
  try {
    controller.abort();
  } catch {
    // 请求可能已经结束。
  }
}

/** 静默终止子进程句柄：进程可能已经退出。 */
function terminateQuietly(handle) {
  if (handle === null || handle === undefined) return;
  try {
    handle.terminate();
  } catch {
    // 进程可能已经退出。
  }
}

/**
 * 收掉上一实例仍持有的内核、请求与代理。
 *
 * 模块热重载时 apply() 会同步重入，没法 await 旧实例的异步清理：这里同步
 * abort / terminate，把代理释放和内核退出等待登记到 pendingCleanup，新连接
 * 开始前会统一等它们落定（PR15-02 / PR15-03）。
 */
function retirePreviousInstance() {
  const staleCore = runtime.coreHandle;
  const staleCoreAbort = runtime.coreAbort;
  const staleConnectAbort = runtime.connectAbort;
  const staleProxyDispose = runtime.proxyDispose;
  const staleProxyOwner = proxyOwner;
  const staleSubscribeAbort = subscribeAbort;
  abortQuietly(staleCoreAbort);
  // 旧 geodata 下载 / 配置自检（-t）/ 内核下载都挂在 connectAbort 上：必须同步
  // 中止它，否则重载后旧子进程还会继续运行并用旧结论污染新实例（PR15-04）。
  abortQuietly(staleConnectAbort);
  abortQuietly(staleSubscribeAbort);
  subscribeAbort = new AbortController();
  terminateQuietly(staleCore);
  if (typeof staleProxyDispose === 'function') {
    // 代理清理必须进 proxyChain 并登记到 pendingCleanup：后台执行，但新
    // connect 的 install 必须等它落定，旧 dispose 不能恢复掉新连接的 env（PR15-02）。
    trackCleanup(disposeProxyLease(staleProxyDispose, staleProxyOwner));
  }
  if (staleCore !== null) {
    // 旧内核正在退出时，新连接不能立刻开跑：等待它退出（有上限）后再启动，
    // 避免旧 teardown/崩溃收尾与新连接交错改共享字段（PR15-03）。
    trackCleanup(withTimeout(Promise.resolve().then(() => staleCore.waitForExit()).catch(() => {}), 4_000));
  }
}

/**
 * 把运行时字段复位到新实例的初始值。
 *
 * 代号字段只递增、不归零：旧实例迟到的后台探测/内核退出回调会拿自己捕获的
 * (generation, egressEpoch) 与新实例比较；两边都从 0 重新计数时，旧结论会
 * 与新连接撞成同一组代号并被当成「当前连接的结论」。
 */
function resetRuntimeForApply() {
  runtime.disposed = false;
  runtime.phase = 'idle';
  runtime.connected = false;
  runtime.port = null;
  runtime.apiPort = null;
  runtime.secret = null;
  runtime.group = null;
  runtime.coreVersion = null;
  runtime.exitIp = null;
  runtime.egressEpoch += 1;
  runtime.egress = { status: 'unknown', message: null, latencyMs: null };
  runtime.lastError = null;
  runtime.coreHandle = null;
  runtime.coreAbort = null;
  runtime.connectAbort = null;
  runtime.cancelRequested = false;
  runtime.connectGeneration += 1;
  // 每个实例都从 0 重新计数：漏了这一行，上一个实例留下的大代号会让本实例
  // 入队的连接一开跑就"代号不匹配"，自动连接永远连不上。
  runtime.userDisconnectEpoch = 0;
  runtime.coreVerified = null;
  runtime.exitState = null;
  runtime.proxyDispose = null;
  runtime.generation += 1;
  runtime.stopping = false;
}

export function apply(ctx, config = {}) {
  hostContext = ctx;
  // DATA_DIR 是插件独占的运行数据目录：config.yaml 归插件所有，启动/重载
  // 无论上一实例是否还持有 token，都要清掉可能含凭据的旧文件/崩溃遗留。
  // 必须捕获旧 epoch，再交给 configChain 校验，避免误删新实例刚写的文件。
  const previousEpoch = stateEpoch;
  // 内核路径：插件配置优先，其次 DSH_TUNNEL_CORE_PATH 环境变量。
  // README 与校验失败提示里都把环境变量写成兜底出路，这里必须真的读取它，
  // 否则用户照做无效 —— 之前它只出现在文案里，从未被 process.env 读过。
  const envCorePath = typeof process.env.DSH_TUNNEL_CORE_PATH === 'string'
    ? process.env.DSH_TUNNEL_CORE_PATH.trim()
    : '';
  configuredCorePath = typeof config?.corePath === 'string' && config.corePath.trim() !== ''
    ? config.corePath
    : envCorePath;
  configuredDirectHosts = Array.isArray(config?.directHosts)
    ? config.directHosts.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  // A module can be re-activated after HMR without re-evaluation. 重入时旧实例
  // 可能还持有内核 / 代理 / AbortSignal —— 宿主若没有先走 dispose（或 dispose
  // 还没跑完），这里不完全收掉就是孤儿内核进程（端口继续监听），新实例随后
  // 还会再拉一个。apply() 是同步的，异步的 proxyDispose 不能 await，只能先同步
  // abort 请求、终止进程，再让代理清理在后台自己跑完。
  retirePreviousInstance();
  // 旧内核即使已 terminate，config.yaml 里仍有节点凭据和 api secret。清理
  // 不再看「有没有 core/proxy 句柄」：连接在 writeConfig 之后、spawn 之前
  // 被重载时两个句柄都是 null，文件却已经写下了（ISSUE-03）；也不能无条件
  // 按固定路径删，否则会删掉新实例马上写入的配置（ISSUE-04）。统一按
  // configOwner 的实例代号在 configChain 里做条件删除，见下方 stateEpoch 递增后。
  // 重置上一个实例卸载时标记为已释放的进程内运行时标志，并新建空状态。
  resetRuntimeForApply();
  state = createEmptyState();
  // 上一个实例可能还留着一个没到点的自动连接定时器：它跑起来会对着新实例的
  // runtime 发起连接（代号在 apply 里刚归零，比对永远成立），必须取消。
  if (autoConnectTimer !== null) {
    clearTimeout(autoConnectTimer);
    autoConnectTimer = null;
  }
  pendingAutoConnect = null;
  // 旧实例排在 saveChain 上的写盘任务从这里开始作废：重载后的 state 还是空的，
  // 让它们照常执行就是用空状态覆盖磁盘（见 stateEpoch）。
  stateEpoch += 1;
  // DATA_DIR 视为插件独占目录：启动/重载清理旧实例拥有的 config.yaml，也清理
  // configOwner===null 的崩溃遗留/无主文件。按旧实例代号判断，避免把新实例刚
  // 写入的配置删掉（PR15-04 / 方案 A）。
  void removeConfigForCleanup(previousEpoch).catch(() => {});
  // 本实例的代号：ready / 定时器 / 连接 / 探测都带上它，旧实例的迟到任务
  // 不能对着新实例的 runtime 继续跑（见 connectInternal 各 await 之后的实例代号复查）。
  const instanceEpoch = stateEpoch;
  // 新实例还没读过磁盘，写盘守卫要等 loadState 成功之后才放行（见 stateLoaded）。
  stateLoaded = false;
  shutdownPromise = undefined;
  taskQueue = Promise.resolve();
  // saveChain 与 taskQueue 对称重置：旧链任务已因 epoch 作废，新实例的第一次
  // 写盘不能排在旧链尾后等它（Q4）；旧任务若已走到 rename 前，由 writeStateFile
  // 的 epoch 复核阻止落盘（Q3）。
  saveChain = Promise.resolve();
  httpProxyPromise = undefined;

  ready = loadState(instanceEpoch)
    .then(() => {
      // 必须在 loadState 之后：state.autoConnect 是从磁盘读回来的。
      if (instanceEpoch !== stateEpoch) return;
      scheduleAutoConnect(instanceEpoch);
    })
    .catch((error) => {
      // 旧实例的 loadState 失败晚于重载落定时，不能把新实例的 phase 打成 error。
      if (instanceEpoch !== stateEpoch) return;
      runtime.lastError = `读取本地状态失败：${errorMessage(error)}`;
      runtime.phase = 'error';
      logWarn(runtime.lastError);
    });

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: API_PATH,
      handler: (req, res, peer) => handleApi(ctx, req, res, peer, instanceEpoch),
    }),
    'tunnel: management API',
  );

  ctx.effect(
    // 宿主可能在新实例 apply 之后才调用旧实例的 disposer：实例代号必须在
    // 注册时固化，不能等 disposer 执行时再读 stateEpoch（F4）。
    () => () => shutdown(instanceEpoch),
    'tunnel: runtime lifecycle',
  );
}

/**
 * 一次性把 1.1.4 及更早留在包目录里的 state.json 复制到用户数据目录。
 *
 * 复制而非移动：迁移中途断电或出错时，旧文件还在，用户最多是"订阅没被
 * 认出来"，不会"两头都缺一块"。复制失败不阻断 —— 插件照常启动，只是
 * 订阅为空，用户可以重填。
 */
export async function migrateLegacyData() {
  try {
    const marker = path.join(DATA_DIR, '.migrated');
    if (existsSync(marker)) return;
    const legacyState = path.join(LEGACY_DATA_DIR, 'state.json');
    if (!existsSync(legacyState)) return;
    await mkdir(DATA_DIR, { recursive: true });

    // 逐项复制，且不覆盖目标里已有的文件：DSH_TUNNEL_DATA_DIR 可能已经
    // 指向一个用户亲手配置好的目录，旧包数据绝不能把新数据顶掉。
    const items = [
      'state.json',
      'GeoSite.dat',  // 一并搬走，省去升级后重下 ~27 MB
      'GeoIP.dat',
      'mihomo',       // 内核二进制，省去重下 ~22 MB
    ];
    for (const name of items) {
      const from = path.join(LEGACY_DATA_DIR, name);
      const to = path.join(DATA_DIR, name);
      if (!existsSync(from)) continue;
      if (existsSync(to)) continue; // 目标已有，以新数据为准
      try {
        await copyFile(from, to);
      } catch {
        // 单个文件失败不阻断：缺哪个会由后续流程重新下载。
      }
    }

    // marker 只在新目录里没有 state 时写。写失败不重试 —— 否则每次启动
    // 都会再覆盖一遍目标（尽管上面已有 existsSync(to) 兜底，仍保持幂等）。
    await writeFile(marker, new Date().toISOString()).catch(() => {});
  } catch {
    // 迁移是尽力而为：失败时旧数据仍留在原处，用户可手工处理。
  }
}

async function loadState(expectedEpoch = stateEpoch) {
  // 上一个实例可能正停在 rename 的 await 上（Windows 占用重试/慢盘）。它的
  // 提交与失配回滚都在 stateCommitChain 里完成，必须等它们落定再读磁盘，
  // 否则可能读到旧值，随后旧提交回滚成另一份内容，内存与磁盘再次相反。
  await waitForStateCommits();
  if (expectedEpoch !== stateEpoch) return;
  await migrateLegacyData();
  if (expectedEpoch !== stateEpoch) return;
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await chmod(DATA_DIR, 0o700).catch(() => {});
  if (expectedEpoch !== stateEpoch) return;
  let raw;
  try {
    raw = await readFile(STATE_PATH, 'utf8');
  } catch (error) {
    // 没有 state.json 是新装用户：磁盘上没有可丢的数据，允许后续写盘。
    if (error?.code === 'ENOENT') {
      if (expectedEpoch === stateEpoch) stateLoaded = true;
      return;
    }
    throw error;
  }
  // 读盘完成前已经重载：旧实例的 loadState 不得再把内容灌进新实例的 state。
  if (expectedEpoch !== stateEpoch) return;
  let parsed;
  try {
    // Windows 上手工编辑/某些编辑器保存的 UTF-8 会带 BOM，JSON.parse 不认它。
    // 这不是「损坏」：剥掉 BOM 后内容完全可用，不该因此走「读失败 → 用空状态
    // 覆盖磁盘」的自救路径（那会把其它设置一起清空）。
    const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
    parsed = JSON.parse(text);
  } catch {
    // 真正的损坏也要留下可恢复证据：先备份原文件，再让上层报错。用户按提示
    // 「重新导入订阅」自救时，至少还能从备份里找回 ipv6/directHosts 等设置。
    const backupPath = `${STATE_PATH}.broken-${Date.now()}`;
    try {
      await copyFile(STATE_PATH, backupPath);
    } catch (error) {
      // 保留底层 fs 错误（EACCES/EPERM/ENOSPC/EROFS…）：错误消息本身不内嵌原因，
      // 上层统一用 errorMessage() 展示，那里会拼接 error.cause.message，避免重复。
      // copyFile 可能在已创建目标文件后才失败（如 ENOSPC），不能留下半截备份。
      await rm(backupPath, { force: true }).catch(() => {});
      throw new Error('state.json 不是有效的 JSON，且备份原文件失败；请先手动保留原文件再修复', { cause: error });
    }
    throw new Error(`state.json 不是有效的 JSON（原文件已备份为 ${path.basename(backupPath)}）`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    // 合法 JSON 但不是对象：没有任何可用字段，等同于全新安装。
    if (expectedEpoch === stateEpoch) stateLoaded = true;
    return;
  }

  state.subscriptionUrl = typeof parsed.subscriptionUrl === 'string' ? parsed.subscriptionUrl : '';
  state.updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;
  state.format = typeof parsed.format === 'string' ? parsed.format : null;
  state.warnings = Array.isArray(parsed.warnings)
    ? parsed.warnings.filter((item) => typeof item === 'string').slice(0, 8)
    : [];
  state.userinfo = sanitizeUserinfo(parsed.userinfo);
  state.nodes = Array.isArray(parsed.nodes) ? parsed.nodes.filter(isStoredNode) : [];
  state.hosts = sanitizeHosts(parsed.hosts);
  state.selected = typeof parsed.selected === 'string' ? parsed.selected : '';
  state.allowInsecure = parsed.allowInsecure === true;
  state.ipv6 = parsed.ipv6 === true;
  // 升级兼容：旧版本关闭开关时追加的「已隐藏」警告，在开关已重新开启的
  // 状态里已经不成立（节点实际可见）。读入时直接摘掉，界面不会显示误导提示；
  // 只按前缀过滤，订阅自带/连接产生的其它警告原样保留。
  if (state.allowInsecure === true) {
    state.warnings = state.warnings.filter((item) => !item.startsWith('已隐藏 '));
  }
  state.directHosts = Array.isArray(parsed.directHosts)
    ? parsed.directHosts.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, MAX_DIRECT_HOSTS)
    : [];
  // 只有明确的 true 才算「开启」：旧版本没有这个字段，缺省即关闭，
  // 升级上来的用户不会因为我们读错一个 undefined 就在启动时被连上代理。
  state.autoConnect = parsed.autoConnect === true;
  // 用 activeNodes()：被安全策略隐藏的节点不能当默认选中项。
  const loadable = activeNodes();
  if (!loadable.some((node) => node.name === state.selected)) state.selected = loadable[0]?.name ?? '';
  // 到这里 state 才是「磁盘内容的忠实投影」，后续写盘不会丢用户数据。
  stateLoaded = true;
}

/**
 * 把 state 序列化成 state.json 的内容。
 *
 * 默认从当前 state 取快照；订阅写入会把候选状态显式传给 saveState，成功提交
 * 后才替换公共 state。`overrides` 给「还没有提交到 state、但要先写盘」的值用
 * （自动连接开关就是这么写的）。`snapshot` 为候选状态，不改变公共 state。
 *
 * @param {{autoConnect?: boolean}} [overrides]
 * @param {object} [snapshot]
 * @returns {string}
 */
function serializeState(overrides, snapshot = state) {
  const autoConnect =
    overrides !== undefined && typeof overrides.autoConnect === 'boolean'
      ? overrides.autoConnect
      : snapshot.autoConnect === true;
  return JSON.stringify(
    {
      version: 1,
      subscriptionUrl: snapshot.subscriptionUrl,
      updatedAt: snapshot.updatedAt,
      format: snapshot.format,
      warnings: snapshot.warnings,
      userinfo: snapshot.userinfo,
      hosts: snapshot.hosts,
      nodes: snapshot.nodes,
      selected: snapshot.selected,
      allowInsecure: snapshot.allowInsecure,
      ipv6: snapshot.ipv6 === true,
      directHosts: Array.isArray(snapshot.directHosts) ? snapshot.directHosts : [],
      // 落盘的就是用户设置本身，启动时按它决定要不要自动连接。
      autoConnect,
    },
    null,
    2,
  );
}

/**
 * 把当前 state 写进 state.json。
 *
 * 两件事必须一起成立，缺一个都会丢用户数据：
 *
 * 1. **写盘串行**：state.json 是用户唯一的一份本地状态。Windows 上两次 rename
 *    同时指向同一个目标会失败（EPERM），而「自动连接开关」是唯一不经过
 *    taskQueue 的状态写入（见 dispatch），必须靠这一层保证它不会和
 *    选节点/订阅更新/连接收尾互相踩。
 * 2. **快照在链任务里取**：串行化之后写入顺序已经是确定的，执行时取快照
 *    能保证最后一条写入一定带最新内存值；反过来，调用时取快照会让「排在
 *    后面的写入带着更旧的快照」成为可能。
 *
 * 这条链与 taskQueue 无关，所以开关依然能立刻落盘，慢订阅拖不住它。
 *
 * 链任务开始先等 `ready`：apply() 一进来就把 state 重置成空，loadState 要过
 * 几个 I/O 才填回来；这个窗口里取快照会把空状态写进磁盘。再比对一次
 * `stateEpoch`：热重载之前排进来的任务属于上一个实例，不许用它的名义写盘。
 *
 * 但 `ready` 只保证「loadState 结束了」，不保证「它成功了」—— 失败也会结束。
 * 所以真正决定能否写盘的是 `stateLoaded`：读失败之后 state 仍是空的，这时写
 * 一次盘就会把磁盘上的订阅与节点清空（这一条与平台无关，实测会丢数据）。
 *
 * 两道额外守卫（stateEpoch / stateLoaded）都是纵深防御，不是被单点测试守住的
 * 不变量：`await ready` 与 stateEpoch 在当前用例集里都没有直接覆盖。
 *
 * @param {{replace?: boolean, epoch?: number, nextState?: object}} [options]
 *   replace：本次写的是完整状态（导入订阅、删除订阅），不要求先成功读过磁盘。
 *   nextState：候选完整状态（普通写入与 replace 均可用；普通写入仍受 stateLoaded
 *   守卫约束）。写盘成功且实例代号仍有效时，在同一个 saveChain 任务里原子替换
 *   公共 state；失败或重载时公共 state 不变。
 * @returns {Promise<void>}
 */
function saveState(options = {}) {
  const replace = options.replace === true;
  const nextState = options.nextState;
  if (nextState !== undefined && (nextState === null || typeof nextState !== 'object')) {
    throw new Error('state 候选状态无效');
  }
  // 写盘任务必须带上调用方入队时捕获的实例代号：执行时才读 stateEpoch 会让
  // 旧队列任务冒用新实例身份通过守卫（PR15-01/06）。
  const epoch = options.epoch ?? stateEpoch;
  if (typeof epoch !== 'number') throw new Error('state 写盘缺少实例代号');
  const run = saveChain.then(async () => {
    await ready;
    if (epoch !== stateEpoch) throw new Error('插件已重新加载，本次状态写入已作废');
    if (runtime.disposed === true) throw cancelledError('插件已卸载');
    if (!stateLoaded && !replace) throw new Error(STATE_NOT_LOADED_MESSAGE);
    let body;
    if (nextState !== undefined) {
      // autoConnect 不属于订阅事务。候选快照可能在并发的开关写盘前就已生成，
      // 这里必须取本 saveChain 任务执行时的最新已提交值，避免候选提交把用户
      // 刚保存成功的开关覆盖回旧值。
      nextState.autoConnect = state.autoConnect === true;
      body = serializeState(undefined, nextState);
    } else {
      body = serializeState();
    }
    await writeStateFile(body, epoch);
    // 写盘期间可能发生热重载：旧实例这次写盘即使成功，也不能把新实例的
    // stateLoaded 守卫翻成 true 或发布候选状态（A7 / 候选状态必须提交到原实例）。
    if (epoch !== stateEpoch) throw new Error('插件已重新加载，本次状态写入已作废');
    if (nextState !== undefined) state = nextState;
    // replace 写成功之后磁盘与内存一致了：后续的增量写盘要能放行，否则用户
    // 靠「删除订阅 / 重新导入」自救完，下一次点开关还是被拒绝，等于没救活。
    if (replace) stateLoaded = true;
  });
  // 链条自身只承载顺序，不承载错误：一次写失败不能让它后面的每一次都失败。
  saveChain = run.catch(() => {});
  return run;
}

/** 等此前所有实例的 state.json 提交（含失配回滚）完成。 */
function waitForStateCommits() {
  return stateCommitChain.then(() => undefined, () => undefined);
}

/**
 * 把一次 state.json 提交（含签名核对与失配回滚）排进跨实例的提交锁。
 * 注意只锁提交段：慢的临时文件写入仍在新实例自己的 saveChain 上，Q4 不受影响。
 */
function withStateCommitLock(task) {
  const run = stateCommitChain.then(task, task);
  stateCommitChain = run.then(() => undefined, () => undefined);
  return run;
}

function staleStateWriteError() {
  return new Error('插件已重新加载，本次状态写入已作废');
}

/** 本次 state.json 写盘是否已经作废；仍然有效时返回 null。 */
function stateWriteInvalidation(expectedEpoch) {
  if (expectedEpoch !== stateEpoch) return staleStateWriteError();
  if (runtime.disposed === true) return cancelledError('插件已卸载');
  return null;
}

/** 写盘流程的每个 await 之后复核实例代号与卸载状态，失效就抛出对应错误。 */
function assertStateWriteCurrent(expectedEpoch) {
  const invalidated = stateWriteInvalidation(expectedEpoch);
  if (invalidated !== null) throw invalidated;
}

/**
 * 旧实例的 rename 在 await 期间落盘、返回时才发现已经重载：commit 无法撤销，
 * 只能把提交前的字节恢复回去（或恢复「原来没有这个文件」）。调用方必须持有
 * stateCommitChain 提交锁，且新实例的 loadState 会等锁释放，因此不会被读到
 * 中间状态。
 */
async function restoreStateFile(previous) {
  if (previous === null) {
    await rm(STATE_PATH, { force: true });
    return;
  }
  const temporary = `${STATE_PATH}.${randomBytes(4).toString('hex')}.restore`;
  try {
    await writeFile(temporary, previous, { mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => {});
    await renameWithRetry(temporary, STATE_PATH);
    await chmod(STATE_PATH, 0o600).catch(() => {});
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * 原子写 state.json：临时文件 + rename（瞬时占用会退避重试，见 lib/atomic-write.js），
 * 失败时清掉临时文件。
 *
 * 落盘窗口的三层保护（ISSUE-02）：
 * 1. rename 每次尝试前由 beforeAttempt 复核实例代号（覆盖重试退避期间的重载）；
 * 2. 提交段跨实例串行（withStateCommitLock），新写入/读取不会与旧提交交错；
 * 3. 若重载落在 rename 的 await 内（已经无法阻止这次 syscall），回来后在同一
 *    把锁内把文件恢复为提交前内容，再报「已作废」。
 */
async function writeStateFile(body, expectedEpoch) {
  if (typeof expectedEpoch !== 'number') throw new Error('state.json 写盘缺少实例代号');
  assertStateWriteCurrent(expectedEpoch);
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  assertStateWriteCurrent(expectedEpoch);
  await chmod(DATA_DIR, 0o700).catch(() => {});
  assertStateWriteCurrent(expectedEpoch);
  const temporary = `${STATE_PATH}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, body, { mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => {});
    await withStateCommitLock(async () => {
      // 写临时文件期间可能已经重载：锁内再查一次，旧任务不得进入提交。
      assertStateWriteCurrent(expectedEpoch);
      // 记下提交前内容，供 rename 在途期间发生重载时回滚（恢复到字节级原样）。
      let previous = null;
      try {
        previous = await readFile(STATE_PATH);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await renameWithRetry(temporary, STATE_PATH, {
        beforeAttempt: () => assertStateWriteCurrent(expectedEpoch),
      });
      // rename 是落盘点，且 await 期间事件循环可以跑 apply()。此时这次提交
      // 已经发生，必须回滚到提交前内容再报作废，不能让磁盘停着旧实例的值。
      let invalidated = stateWriteInvalidation(expectedEpoch);
      if (invalidated !== null) {
        await restoreStateFile(previous);
        throw invalidated;
      }
      await chmod(STATE_PATH, 0o600).catch(() => {});
      // chmod 也允许出事件循环：期间可能重载或卸载。apply() 会把 disposed
      // 复位，所以必须同时复查实例代号，否则会被判成“已作废但仍留在磁盘”。
      invalidated = stateWriteInvalidation(expectedEpoch);
      if (invalidated !== null) {
        await restoreStateFile(previous);
        throw invalidated;
      }
    });
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * config.yaml 的写/删必须在同一条跨实例链上按到达顺序执行：旧实例后台延迟的
 * 删除不能与新实例的写入交错（ISSUE-04），旧实例的写入也不能在新实例清理之后
 * 才落盘（ISSUE-03）。链不复位。
 */
function enqueueConfigTask(task) {
  const run = configChain.then(task, task);
  configChain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * 写 config.yaml 并把归属交给这次连接尝试的 token。若排队期间已经重载，
 * 直接报「已作废」且不碰文件（旧流程随后走 stale 收尾）。
 */
async function writeConfigOwned(token, text) {
  await enqueueConfigTask(async () => {
    if (token === null || typeof token !== 'object' || token.epoch !== stateEpoch) {
      throw new Error('插件已重新加载，本次连接已作废');
    }
    // 同一实例内 disconnect 也会让排队中的旧 connect 的写 config 任务作废：
    // 只比实例代号不够（PR15-01/03：旧任务不能冒用同一实例的新尝试身份）。
    if (token.stopEpoch !== undefined && token.stopEpoch !== runtime.userDisconnectEpoch) {
      throw cancelledError();
    }
    // 先登记归属再写：写文件的 await 期间若发生重载，apply() 凭这份归属排队
    // 删除；写完后删除任务排在写入之后执行，不会留下半截/旧实例的凭据文件。
    configOwner = token;
    await writeConfig(text);
  });
}

/**
 * 清理属于本实例（或无人认领的遗留）config.yaml；绝不删除另一个实例 epoch 的配置。
 * 用于 clear / apply 旧实例清理等整实例级别的清理（PR15-05）。
 */
async function removeConfigForCleanup(epoch) {
  return enqueueConfigTask(async () => {
    if (configOwner !== null && configOwner.epoch !== epoch) return false;
    configOwner = null;
    await removeConfig();
    return true;
  });
}

/** 仅当 config.yaml 无主（上一次进程崩溃/强退遗留）时删除。 */
async function removeConfigIfUnowned() {
  return enqueueConfigTask(async () => {
    if (configOwner !== null) return false;
    await removeConfig();
    return true;
  });
}

/** 仅当 config.yaml 仍归指定连接尝试（精确 token）所有时才删除。 */
async function removeConfigIfOwner(token) {
  return enqueueConfigTask(async () => {
    if (token === null || configOwner !== token) return false;
    configOwner = null;
    await removeConfig();
    return true;
  });
}

/**
 * teardown / failFromCoreExit 的配置清理：按启动清理时捕获的归属判定。
 * - 捕获到属于本实例的 token：只删这个精确尝试的配置（同实例新尝试不受影响）；
 * - 捕获时无主（configOwner===null）：清理遗留文件，但执行时若已有新写入则跳过；
 * - 捕获到别的 epoch 的 token：不碰。
 */
async function removeConfigForTeardown(epoch, ownerAtStart) {
  if (ownerAtStart !== null) {
    if (ownerAtStart.epoch !== epoch) return false;
    return removeConfigIfOwner(ownerAtStart);
  }
  return removeConfigIfUnowned();
}

/** 把一段异步收尾登记为「正在进行」，新连接开始前会等它完成（PR15-03）。 */
function trackCleanup(promise) {
  const tracked = Promise.resolve(promise).catch(() => {});
  pendingCleanup = pendingCleanup.then(() => tracked, () => tracked);
  return tracked;
}

/** 等待所有已登记的 teardown / 代理 / 内核退出收尾落定。 */
function waitForPendingCleanup() {
  return pendingCleanup;
}

/** 代理 install/dispose 跨实例串行提交（PR15-02）。链不能随 apply 重置。 */
function enqueueProxyTask(task) {
  const run = proxyChain.then(task, task);
  proxyChain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * 执行一次代理清理；ownerToken 仍是当前 owner 时先摘除归属，但不因归属
 * 不匹配而跳过释放。ownerToken 为 null 表示测试/旧式遗留的可清理句柄
 * （C7 注入）。清理后的 env 重放交给 disposeProxyWithinTimeout 统一处理。
 */
function disposeProxyLease(dispose, ownerToken = null) {
  if (typeof dispose === 'function' && proxyDisposeLeases.has(dispose)) {
    return proxyDisposeLeases.get(dispose);
  }
  const lease = enqueueProxyTask(async () => {
    if (ownerToken !== null && proxyOwner === ownerToken) {
      proxyOwner = null;
    }
    // 归属已被别的 install 接管时也必须释放旧句柄：跳过会让旧代理永久泄漏，
    // 并把新连接断开时的基线带成旧端口。这里只清自己的 owner，不抢当前 owner；
    // dispose 完成/超时/迟到后由下方统一按当前归属重放 env（F1）。
    return disposeProxyWithinTimeout(dispose, ownerToken);
  });
  if (typeof dispose === 'function') proxyDisposeLeases.set(dispose, lease);
  return lease;
}

/** 仅按精确 token 摘除某个尚未写回 runtime 的局部代理句柄。 */
function releaseLocalProxyLease(dispose, ownerToken) {
  if (typeof dispose !== 'function' || ownerToken === null || proxyOwner !== ownerToken) return Promise.resolve(false);
  return disposeProxyLease(dispose, ownerToken);
}

const PROXY_ENV_KEYS = ['http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];

/** 宿主 install/dispose 会改写这些代理变量；超时后用同一组键做本地 env 兜底恢复。 */
function snapshotProxyEnvironment() {
  return Object.fromEntries(PROXY_ENV_KEYS.map((name) => [name, process.env[name]]));
}

function restoreProxyEnvironment(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return;
  for (const name of PROXY_ENV_KEYS) {
    if (snapshot[name] === undefined) delete process.env[name];
    else process.env[name] = snapshot[name];
  }
}

/**
 * 一次 dispose 结束（正常/超时/迟到）后恢复“当前仍然有效”的 env。
 * 只有仍属于当前实例的 proxyOwner 才能作为重放目标：热重载后旧 epoch 的
 * token 已经失效，即使它还挂在 proxyOwner 上也不能把旧端口重放回来（F1）。
 */
function restoreProxyEnvironmentAfterLateDispose(ownerToken) {
  if (proxyOwner !== null && proxyOwner !== ownerToken && proxyOwner.epoch === stateEpoch) {
    restoreProxyEnvironment(proxyOwner.proxyEnv?.after);
    return;
  }
  restoreProxyEnvironment(ownerToken?.proxyEnv?.before);
}

/**
 * 等一次宿主 dispose 最多 PROXY_DISPOSE_TIMEOUT_MS，无论最终结果如何都让调用方继续。
 * 超时只代表“不再等”，不代表宿主已经恢复干净：先做 env 兜底，迟到完成时再按
 * 当前归属恢复。正常完成也要重放：宿主恢复的是它 install 时的 prev，可能
 * 正好是已被接管/已失效的旧端口。调用前已校验归属，所以这里不会把 owner 写回。
 */
async function disposeProxyWithinTimeout(dispose, ownerToken = null) {
  let timedOut = false;
  let timer = null;
  const attempt = Promise.resolve().then(() => dispose());
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(); }, PROXY_DISPOSE_TIMEOUT_MS);
  });
  try {
    await Promise.race([attempt.catch(() => {}), expiry]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  restoreProxyEnvironmentAfterLateDispose(ownerToken);
  if (!timedOut) return true;
  attempt.then(
    () => restoreProxyEnvironmentAfterLateDispose(ownerToken),
    () => restoreProxyEnvironmentAfterLateDispose(ownerToken),
  );
  return true;
}

function staleOperationError() {
  return new Error('插件已重新加载，本次操作已作废');
}

function assertInstanceCurrent(instanceEpoch) {
  if (instanceEpoch !== stateEpoch) throw staleOperationError();
  if (runtime.disposed === true) throw cancelledError('插件已卸载');
}

function isStoredNode(node) {
  return (
    node !== null &&
    typeof node === 'object' &&
    typeof node.name === 'string' &&
    node.name !== '' &&
    typeof node.type === 'string' &&
    (!needsEndpoint(node.type) || (typeof node.server === 'string' && Number.isInteger(node.port)))
  );
}

function sanitizeUserinfo(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const key of ['upload', 'download', 'total', 'expire']) {
    if (Number.isFinite(value[key]) && value[key] >= 0) result[key] = value[key];
  }
  return Object.keys(result).length === 0 ? null : result;
}

function normalizeDirectEntry(value) {
  return typeof value === 'string' ? value.trim().replace(/^\./, '') : '';
}

function sanitizeDirectHosts(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    const item = normalizeDirectEntry(raw);
    if (item === '' || seen.has(item)) continue;
    if (!isDirectEntry(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_DIRECT_HOSTS) break;
  }
  return out;
}

function sanitizeHosts(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [key, target] of Object.entries(value)) {
    if (typeof target !== 'string' || key === '' || key === '__proto__') continue;
    result[key] = target;
  }
  return result;
}

/**
 * 当前允许参与建配置的节点。
 *
 * 关闭「允许不安全节点」时只隐藏，不删除：这个开关是安全偏好，不是数据操作。
 * 删了之后用户再打开开关也拿不回来，而订阅链接本身不会告诉他少了什么。
 */
function activeNodes() {
  return state.allowInsecure === true
    ? state.nodes
    : state.nodes.filter((node) => node.insecure !== true);
}

/** 因为关闭「允许不安全节点」而被隐藏的节点数。 */
function countHiddenNodes() {
  return state.nodes.length - activeNodes().length;
}

function publicState() {
  return {
    phase: runtime.phase,
    connected: runtime.connected,
    port: runtime.port,
    coreVersion: runtime.coreVersion,
    exitIp: runtime.exitIp,
    // 连接建立 ≠ 流量出得去。内核起来、代理组就绪只说明配置被接受；出口
    // 是否真的通由连接后的后台探测回答（见 startEgressProbe）。这里如实
    // 暴露探测状态，界面据此把「已连接」降级显示，而不是让用户对着绿灯打不开网页。
    egress: egressSnapshot(),
    lastError: runtime.lastError,
    group: runtime.group,
    coreAvailable: existsSync(resolveCorePath(configuredCorePath)),
    // coreAvailable 只代表文件存在；coreVerified 才代表它通过了 pin 校验。
    // null = 还没连过、未校验，或用的是自定义内核（按设计跳过校验）；
    // true = 通过 pin 校验；false = 校验失败被拒。
    coreVerified: runtime.coreVerified,
    // 是否在使用自定义内核。自定义内核跳过 pin 校验，前端要据此说明
    // 「未校验」而不是显示成「内核已就绪」，否则两种完全不同的可信度会被混为一谈。
    coreCustom: typeof configuredCorePath === 'string' && configuredCorePath.trim() !== '',
    // 分流规则数据库是否已在磁盘上。首次连接必须
    // 先把它们下载下来，这要花几十秒；界面会说明这一点，而不是
    // 让用户在 `preparing` 状态上看到一段没有解释的等待。
    geodataReady: geodataStatus(),
    subscription: {
      url: maskSubscriptionUrl(state.subscriptionUrl),
      hasSubscription: state.subscriptionUrl !== '',
      updatedAt: state.updatedAt,
      format: state.format,
      warnings: state.warnings,
      userinfo: state.userinfo,
      nodeCount: activeNodes().length,
      allowInsecure: state.allowInsecure,
      ipv6: state.ipv6 === true,
      // 自动连接开关的当前值，设置页据此渲染复选框。
      autoConnect: state.autoConnect === true,
    },
    nodes: state.nodes.map((node) => ({
      name: node.name,
      type: node.type,
      insecure: node.insecure === true,
      hidden: node.insecure === true && state.allowInsecure !== true,
    })),
    selected: state.selected,
    directHosts: Array.isArray(state.directHosts) ? state.directHosts : [],
  };
}

/** 连接层准入：DSH 0.3 用 connection.admit；旧版本用 requestRejection。 */
async function connectionRejection(ctx, req) {
  const connection = ctx.connection;
  // HTTP 状态码只能是数字：对象/任意值直接赋给 statusCode 会被 Node 抛
  // ERR_HTTP_INVALID_STATUS_CODE，再被 handleApi 的 catch 吞成 200+ok:false（Q6）。
  const normalize = (value) => (value === 401 || value === 403 || value === 503 ? value : 403);
  try {
    if (connection && typeof connection.admit === 'function') {
      // admit 在 DSH 0.3 类型上是同步的，但 Promise 形态也兼容；await 同步值无副作用。
      const admission = await connection.admit(req);
      if (admission === null || typeof admission !== 'object') return 403;
      // DSH 0.3 的契约是 { peer } | { rejection: 401|403|503 } 联合；但宿主若用
      // 「可选字段恒存在」的形态返回 { peer, rejection: undefined }，undefined
      // 表示未拒绝，不能归一成 403（ISSUE-06）。只有实际给出的拒绝值（含非法
      // 值/null，归一为合法数字）才提前返回；undefined/缺失继续走 owner 兜底。
      const rejection = admission.rejection;
      if (rejection !== undefined) return normalize(rejection);
      if (admission.peer?.principal?.kind !== 'owner') return 403;
      return undefined;
    }
    if (connection && typeof connection.requestRejection === 'function') {
      const rejection = await connection.requestRejection(req);
      return rejection === undefined ? undefined : normalize(rejection);
    }
    return 401;
  } catch {
    return 403;
  }
}

async function handleApi(ctx, req, res, peer, instanceEpoch = stateEpoch) {
  try {
    assertInstanceCurrent(instanceEpoch);
    // 新版本 WebServer 已把准入后的 Peer 传进来；旧版本没有 Peer，才在这里补做准入。
    if (peer === undefined) {
      const rejection = await connectionRejection(ctx, req);
      if (rejection !== undefined) {
        res.statusCode = rejection;
        res.end();
        return;
      }
    } else if (peer.principal?.kind !== 'owner') {
      res.statusCode = 403;
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('allow', 'POST');
      res.end();
      return;
    }
    const mediaType = String(req.headers['content-type'] ?? '')
      .split(';', 1)[0]
      .trim()
      .toLowerCase();
    if (mediaType !== 'application/json') {
      sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: '请求必须使用 application/json' } });
      return;
    }

    const raw = await readBody(req, MAX_REQUEST_BYTES);
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'bad-json', message: '请求体不是有效的 JSON' } });
      return;
    }
    if (message === null || typeof message !== 'object' || typeof message.action !== 'string') {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 action' } });
      return;
    }

    await ready;
    // ready 的 await 期间可能发生热重载（旧 handler 仍被宿主握在手里）。
    assertInstanceCurrent(instanceEpoch);
    const result = await dispatch(message.action, message, instanceEpoch);
    sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    if (!res.headersSent) {
      const unloaded = instanceEpoch === stateEpoch && runtime.disposed === true;
      sendJson(res, 200, {
        ok: false,
        error: {
          code: unloaded ? 'tunnel-cancelled' : (error?.code ?? 'tunnel-error'),
          message: unloaded ? '插件已卸载' : errorMessage(error),
        },
      });
    }
  }
}

/** 排队执行一个 state 变更动作，并回传最新公开状态。 */
async function runQueuedState(task, instanceEpoch, staleMessage) {
  await enqueue(task, instanceEpoch, staleMessage);
  return { state: publicState() };
}

/**
 * 改直连名单：要求未连接（已连接时内核仍按旧配置分流），入队后再确认一次 ——
 * 排队期间 connect 可能已经连上。
 */
async function applyDirectHostsChange(message, instanceEpoch) {
  if (runtime.connected) throw new Error('请先断开连接，再修改直连名单');
  let directResult;
  await enqueue(async () => {
    // 实例代号与 disposed 已由 enqueue 的执行前守卫校验。
    // 入队前的检查可能已经过期：排队期间 connect 可能连上了。
    if (runtime.connected) throw new Error('请先断开连接，再修改直连名单');
    const previous = Array.isArray(state.directHosts) ? state.directHosts : [];
    const next = sanitizeDirectHosts(message.directHosts);
    if (typeof message.entry === 'string') {
      // 添加操作的结果只能由宿主判定：前端看到的旧名单可能含非法/重复条目，
      // “清洗后长度是否变大”无法区分成功、重复、格式无效和已满。
      const before = sanitizeDirectHosts(previous);
      const entry = normalizeDirectEntry(message.entry);
      let reason;
      if (entry !== '' && before.includes(entry)) reason = 'duplicate';
      else if (!isDirectEntry(entry)) reason = 'invalid';
      else if (before.length >= MAX_DIRECT_HOSTS) reason = 'limit';
      // 只有实际要写入的清洗后名单确实包含该条目，才返回 added；异常客户端
      // 或陈旧快照可能让 entry 与 directHosts 不同源，不能只看旧名单长度。
      // 清洗后的名单仍不含它（例如候选数组被截断或 entry 不在 directHosts 中）
      // 按已满/格式无效处理；重复与否已由上面基于旧有效名单判断。
      else if (!next.includes(entry)) reason = 'invalid';
      else reason = 'added';
      directResult = { ok: reason === 'added', reason };
    }
    if (next.join('\n') !== previous.join('\n')) {
      const nextState = { ...state, directHosts: next };
      await saveState({ epoch: instanceEpoch, nextState });
    }
  }, instanceEpoch);
  return directResult === undefined ? { state: publicState() } : { state: publicState(), directResult };
}

/**
 * 切换「允许不安全节点」：要求未连接。这个开关决定 activeNodes()，已连接时改
 * 会把 state.selected 回退到「内核并未切换到的节点」，出口 IP 还是旧节点的结论。
 */
async function applyAllowInsecureChange(message, instanceEpoch) {
  if (runtime.connected) throw new Error('请先断开连接，再修改「允许不安全节点」');
  await enqueue(async () => {
    // 实例校验由 enqueue 守卫完成；这里只需复核排队期间是否已连上。
    if (runtime.connected) throw new Error('请先断开连接，再修改「允许不安全节点」');
    const next = message.allowInsecure === true;
    if (next !== state.allowInsecure) {
      const nextState = { ...state };
      nextState.allowInsecure = next;
      // 不删节点：只提示隐藏了几个，重新打开即可恢复。
      const hidden = nextState.nodes.filter((node) => node.insecure === true).length;
      const withoutHiddenWarning = Array.isArray(nextState.warnings)
        ? nextState.warnings.filter((item) => typeof item !== 'string' || !item.startsWith('已隐藏 '))
        : [];
      if (next === false && hidden > 0) {
        nextState.warnings = [`已隐藏 ${hidden} 个关闭证书校验的节点（重新开启即可恢复）`, ...withoutHiddenWarning].slice(0, 8);
      } else if (next === true) {
        nextState.warnings = withoutHiddenWarning;
      }
      // 关掉开关后，原先选中的节点可能正好被隐藏：建配置只用 activeNodes()，
      // 若不在这里回退，连接时会把内核不认识的名字 PUT 给代理组而失败。
      const usable = next === true ? nextState.nodes : nextState.nodes.filter((node) => node.insecure !== true);
      if (!usable.some((node) => node.name === nextState.selected)) nextState.selected = usable[0]?.name ?? '';
      await saveState({ epoch: instanceEpoch, nextState });
    }
  }, instanceEpoch);
  return { state: publicState() };
}

/**
 * 切换 IPv6：要求未连接。UI 上连接时会禁用这个开关，但 API 调用不经过 UI：
 * 状态文件说"开了"、正在跑的内核却还是关的，是最难查的那种不一致。
 */
async function applyIpv6Change(message, instanceEpoch) {
  if (runtime.connected) throw new Error('请先断开连接，再修改 IPv6 设置');
  await enqueue(async () => {
    // 实例校验由 enqueue 守卫完成；排队期间 connect 可能已经完成。
    if (runtime.connected) throw new Error('请先断开连接，再修改 IPv6 设置');
    const next = message.ipv6 === true;
    if (next !== state.ipv6) {
      const nextState = { ...state, ipv6: next };
      await saveState({ epoch: instanceEpoch, nextState });
    }
  }, instanceEpoch);
  return { state: publicState() };
}

/**
 * 把 API action 分发到对应处理。
 *
 * 实例校验由唯一调用方 handleApi 在进入前同步完成；排队任务由 enqueue 守卫
 * 复核。需要串行化的动作走 enqueue；disconnect / latency / test / setAutoConnect
 * 刻意不排队（取消必须插队，测试出口与开关各有实时性要求）。
 */
async function dispatch(action, message, instanceEpoch = stateEpoch) {
  switch (action) {
    case 'state':
      return { state: publicState() };
    case 'subscribe': {
      // 掩码串是展示用的，拿它去请求只会拿到 401，然后报一句与真相无关的错。
      if (typeof message.url === 'string' && message.url.includes('***')) {
        throw new Error('订阅链接是脱敏后的展示值，请重新填写完整链接');
      }
      return runQueuedState(
        () => updateSubscription(String(message.url ?? ''), instanceEpoch, subscribeAbort.signal),
        instanceEpoch,
      );
    }
    case 'import':
      return runQueuedState(
        () => importSubscription(String(message.content ?? ''), instanceEpoch),
        instanceEpoch,
      );
    case 'clear':
      return runQueuedState(() => clearSubscription(instanceEpoch), instanceEpoch);
    case 'connect': {
      // 把入队这一刻的取消代号与实例代号一起带上：排队期间用户点了断开，或插件
      // 发生了热重载，这条任务就该作废（重载后 stateEpoch 已经递增）。
      const epoch = runtime.userDisconnectEpoch;
      return runQueuedState(
        () => connectInternal(epoch, instanceEpoch),
        instanceEpoch,
        '插件已重新加载，本次连接已作废',
      );
    }
    case 'disconnect': {
      // 取消必须插队：连接最长占队列 6 分钟，排队等它跑完就失去了「立即断开」的意义。
      await disconnectInternal(instanceEpoch);
      if (instanceEpoch !== stateEpoch) throw staleOperationError();
      if (runtime.disposed === true) throw cancelledError('插件已卸载');
      return { state: publicState() };
    }
    case 'select':
      return runQueuedState(() => selectNode(String(message.name ?? ''), instanceEpoch), instanceEpoch);
    case 'latency': {
      const result = await measureLatency(typeof message.name === 'string' ? message.name : '', instanceEpoch);
      return { ...result, state: publicState() };
    }
    case 'test':
      // testEgress 已经返回 { ip, latencyMs, state }，不要再 publicState() 序列化一遍。
      return testEgress(instanceEpoch);
    case 'setDirectHosts':
      return applyDirectHostsChange(message, instanceEpoch);
    case 'setAllowInsecure':
      return applyAllowInsecureChange(message, instanceEpoch);
    case 'setAutoConnect':
      // 刻意**不**走 enqueue。
      //
      // 这个开关不碰运行时，只写一个偏好；排队会把它拖在慢订阅/收尾后面 ——
      // 用户勾了一下，界面没反应，1 秒后磁盘还是旧值；更糟的是「关掉自动连接
      // 后退出」，请求还在队列里没落盘，重启又按旧值连上了。
      // 与之相对，setIpv6 必须排队：它要和正在跑的内核保持一致。
      await rememberAutoConnect(message.autoConnect === true, instanceEpoch);
      return { state: publicState() };
    case 'setIpv6':
      return applyIpv6Change(message, instanceEpoch);
    default:
      throw new Error(`未知操作：${action}`);
  }
}

function enqueue(task, instanceEpoch = stateEpoch, staleMessage = '插件已重新加载，本次操作已作废') {
  // 旧 taskQueue 上的闭包在重载后仍会执行：入队时快照的实例代号必须在任务
  // 真正开跑前复核，否则 import/clear/select 等非 connect 动作会以新实例身份
  // 改 state/写盘/删 config（PR15-01）。重置 taskQueue 不等于取消旧任务。
  const guarded = async () => {
    if (instanceEpoch !== stateEpoch) throw new Error(staleMessage);
    if (runtime.disposed === true) throw cancelledError('插件已卸载');
    return task();
  };
  const run = taskQueue.then(guarded, guarded);
  taskQueue = run.catch(() => {});
  return run;
}

/** 取消是流程状态，不是故障：统一带 code，HTTP 层原样透传给前端。 */
function cancelledError(message = '连接已取消') {
  const error = new Error(message);
  error.code = 'tunnel-cancelled';
  return error;
}

/** 连接流程每一步后调用：用户断开或插件重载时立刻停手。 */
function throwIfCancelled(instanceEpoch, connectGeneration = undefined) {
  if (runtime.disposed) throw cancelledError('插件已卸载');
  // 热重载后旧实例的连接必须作废：新实例已经重置了 runtime/state，旧流程再
  // 继续跑会往新实例上写（重载落在连接收尾几毫秒就会造出 connected=true 但
  // 端口全 null）。instanceEpoch 由调用方在入队时快照并传入。
  // 缺失/非法代号也按「不属于当前实例」处理：不能静默跳过守卫，否则漏传参数
  // 就等于把整套实例代际保护关掉（ISSUE-01 的根因）。
  if (instanceEpoch !== stateEpoch) {
    throw new Error('插件已重新加载，本次连接已作废');
  }
  // 同一实例内 disconnect→connect 会让旧连接变成被新尝试接管的过期流程：
  // 不能继续推进、也不能在 catch 里 teardown 新尝试的 runtime（PR15-03）。
  if (connectGeneration !== undefined && runtime.connectGeneration !== connectGeneration) {
    throw cancelledError('连接已被新的连接请求接管');
  }
  // 只看 cancelRequested：connectAbort 会被 teardown 置 null，靠它判断
  // 会让取消之后的检查全部失效。
  if (runtime.cancelRequested === true) throw cancelledError();
}

/**
 * 连接已拉起内核后的收尾校验：除了用户取消/重载/新尝试接管，还必须确认
 * 本次内核尝试没有被 failFromCoreExit 判死（它会递增 runtime.generation）。
 * 否则内核在 waitForGroup/selectOnCore/installProxy 的 await 期间退出后，
 * 旧连接会继续写回 connected=true，留下 port=null 的假在线状态（N1）。
 */
function throwIfConnectionLost(instanceEpoch, connectGeneration, generation, exitState) {
  throwIfCancelled(instanceEpoch, connectGeneration);
  if (runtime.generation !== generation || runtime.stopping) {
    const detail = typeof exitState?.detail === 'string' && exitState.detail !== ''
      ? exitState.detail
      : '内核进程已退出';
    throw new Error(`mihomo 已退出：${detail}`);
  }
}

/**
 * 手动处理重定向并逐跳校验，禁止跟随重定向进入内网地址。
 *
 * 每一跳都用 `pinnedFetchAny` 连到**刚校验过的那些地址**：普通 `fetch` 会自己
 * 再解析一次域名，那正是 DNS rebinding 的窗口。重定向仍由这里手工处理
 * （`redirect: 'manual'` 的语义），下一跳的地址同样先校验再连接。
 *
 * 跳数上限、协议白名单、降级拒绝与环路检测都在 `lib/redirect-policy.js`，
 * 那里可以脱离网络测试；这里只负责把策略串起来。
 *
 * 返回一个 `{ status, headers, body }` 形状的对象，与 `fetch` 的消费方式一致。
 */
async function fetchSubscription(initialUrl, signal = undefined) {
  let current = initialUrl;
  const visited = new Set([normalizeForVisit(initialUrl)]);
  for (let hop = 0; ; hop += 1) {
    const target = await assertSafeTarget(current);
    // 同一域名可能返回多条地址，只有部分可达（常见：IPv6 无路由）。回退是安全的
    // —— 列表里每一条都已通过守卫，不是「重试到能用为止」。
    const timeoutSignal = AbortSignal.timeout(30_000);
    const response = await pinnedFetchAny(current, target.addresses, {
      headers: {
        'user-agent': 'clash.meta/1.19.33',
        accept: 'text/yaml,text/plain,application/yaml,*/*',
      },
      signal: signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]),
    });
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      // 把重定向响应体抽干，确保套接字在进入下一跳前被释放。
      response.resume();
      const decision = resolveRedirect(current, response.headers.location, visited, hop);
      if (decision.action === 'stop') {
        if (decision.reason === 'too-many-hops') throw new Error('订阅地址重定向次数过多');
        if (decision.reason === 'redirect-loop') throw new Error('订阅地址重定向出现环路');
        if (decision.reason === 'downgrade-refused') {
          throw new Error('订阅地址从 HTTPS 重定向到 HTTP，已拒绝（会丢失传输加密）');
        }
        if (decision.reason.startsWith('protocol-not-allowed')) {
          throw new Error('订阅地址重定向到了不受支持的协议');
        }
        // 重定向本身有问题时给出自己的诊断。返回 body:null 会让上层报
        // 「订阅地址没有返回内容」，那是在说另一件事，会误导排障。
        if (decision.reason === 'missing-location') {
          throw new Error(`订阅地址返回了重定向（HTTP ${status}）但没有 Location 头`);
        }
        if (decision.reason === 'invalid-location') {
          throw new Error(`订阅地址返回了无法解析的重定向地址（HTTP ${status}）`);
        }
        throw new Error(`订阅地址重定向失败（HTTP ${status}）`);
      }
      current = decision.url;
      continue;
    }
    return { status, headers: response.headers, body: response };
  }
}

/** 脱敏订阅 URL，避免把内嵌令牌/密码暴露给前端。 */
function maskSubscriptionUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return '';
  try {
    const parsed = new URL(rawUrl);
    parsed.search = parsed.search === '' ? '' : '?***';
    parsed.hash = parsed.hash === '' ? '' : '#***';
    parsed.username = parsed.username === '' ? '' : '***';
    parsed.password = parsed.password === '' ? '' : '***';
    // 机场常用 /link/<token>、/api/v1/client/subscribe/<token> 这种路径式令牌，
    // 只遮 query 等于没遮。常规路径段（api / v1 / client / subscribe）都短于 12。
    // 阈值取 12：低于它会把正常短段也遮掉，而短 token（如 /sub/abc123）没有
    // 无副作用的判定方式，只能接受这一小段不遮。
    parsed.pathname = parsed.pathname
      .split('/')
      .map((segment) => (segment.length >= 12 ? '***' : segment))
      .join('/');
    // 主机名里也可能带 token（<token>.sub.example.com）。4 级及以上域名、
    // 且最左 label 足够长时，遮掉最左 label；正常三级域名不受影响。
    const labels = parsed.hostname.split('.');
    if (labels.length >= 4 && labels[0].length >= 6) {
      labels[0] = '***';
      parsed.hostname = labels.join('.');
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

async function updateSubscription(rawUrl, instanceEpoch = stateEpoch, signal = undefined) {
  assertInstanceCurrent(instanceEpoch);
  if (runtime.connected) throw new Error('请先断开连接，再更新订阅');
  const url = rawUrl.trim();
  if (url === '') throw new Error('请输入订阅链接');
  if (url.length > 4096) throw new Error('订阅链接过长');
  // 节点 URI（vless://、ss:// 等）是单个代理，不是可拉取的 URL。
  // 把它交给本地解析器处理，粘贴分享链接就能直接生效。
  if (NODE_URI.test(url)) return importSubscription(url, instanceEpoch);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('订阅链接不是有效的 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('订阅链接必须使用 http 或 https');
  }
  // 地址校验交给 fetchSubscription 的逐跳守卫：这里再查一次只会让同一个域名
  // 被解析两遍，而且它拿到的地址并不会被用于连接（真正钉住的是循环里那次）。

  let response;
  try {
    response = await fetchSubscription(parsed, signal);
  } catch (error) {
    if (instanceEpoch !== stateEpoch) throw staleOperationError();
    if (runtime.disposed === true) throw cancelledError('插件已卸载');
    if (signal?.aborted === true) throw cancelledError();
    throw new Error(`获取订阅失败：${errorMessage(error).split(url).join('<订阅链接>')}`);
  }
  assertInstanceCurrent(instanceEpoch);
  if (signal?.aborted === true) throw cancelledError();
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`订阅地址返回 HTTP ${response.status}`);
  }
  if (response.body === null) throw new Error('订阅地址没有返回内容');
  let body;
  try {
    body = await readCapped(response.body, MAX_SUBSCRIPTION_BYTES, '订阅内容', undefined, signal);
  } catch (error) {
    // 独立订阅的实例级取消：卸载/重载必须按语义区分，不能把正文读取中断
    // 当成普通超时或网络错误。
    if (instanceEpoch !== stateEpoch) throw staleOperationError();
    if (runtime.disposed === true) throw cancelledError('插件已卸载');
    throw error;
  }
  assertInstanceCurrent(instanceEpoch);
  if (signal?.aborted === true) throw cancelledError();
  if (body.trim().startsWith('<')) throw new Error('订阅地址返回了网页而不是节点配置，请检查链接是否需要 Clash UA 或已过期');

  let result;
  try {
    result = parseSubscription(body);
  } catch (error) {
    throw new Error(errorMessage(error));
  }

  return applySubscription(result, {
    url,
    // `fetchSubscription` 返回的是 Node 的普通响应头对象（键已小写），
    // 不是 WHATWG `Headers` —— 所以这里没有 `.get()`。按 key 读取
    // 是唯一正确的形式；调用 `.get()` 曾在每次成功更新时抛错。
    userinfo: parseUserinfo(response.headers['subscription-userinfo']) ?? state.userinfo,
  }, instanceEpoch);
}

/**
 * 从界面导入原始 Clash YAML 文档（或 base64/纯文本 URI 列表）。它
 * 没有可用于更新的 URL，所以会清空存储的 URL，改以缓存的节点
 * 作为事实来源。
 */
async function importSubscription(rawContent, instanceEpoch = stateEpoch) {
  // 只由 enqueue 调度，或从 updateSubscription 的同步段（入口刚校验过）调用。
  if (runtime.connected) throw new Error('请先断开连接，再导入配置');
  const content = String(rawContent ?? '');
  if (content.trim() === '') throw new Error('请粘贴 Clash YAML 或节点列表');
  if (Buffer.byteLength(content, 'utf8') > MAX_SUBSCRIPTION_BYTES) {
    throw new Error(`配置内容超过 ${Math.round(MAX_SUBSCRIPTION_BYTES / 1024 / 1024)} MB`);
  }
  if (content.trim().startsWith('<')) throw new Error('内容看起来是网页而不是 YAML 配置');

  let result;
  try {
    result = parseSubscription(content);
  } catch (error) {
    throw new Error(errorMessage(error));
  }
  return applySubscription(result, { url: '', userinfo: null }, instanceEpoch);
}

async function applySubscription(result, options, instanceEpoch = stateEpoch) {
  assertInstanceCurrent(instanceEpoch);
  // 先在独立的候选对象上改订阅字段。写盘成功前不碰公共 state：否则并发的
  // setAutoConnect 会把它当成已提交状态整份序列化，失败的导入也会被它带进
  // 磁盘（A3 的并发绕过）。saveState 成功时才把候选发布为公共 state。
  const nextState = { ...state };
  nextState.subscriptionUrl = options.url;
  nextState.nodes = result.nodes;
  nextState.hosts = result.hosts ?? {};
  nextState.format = result.format;
  nextState.warnings = [...(result.warnings ?? [])];
  nextState.updatedAt = new Date().toISOString();
  nextState.userinfo = options.userinfo ?? null;
  // 不在这里删除 insecure 节点：默认策略由 activeNodes() 在建配置时执行，
  // 这样「允许不安全节点」这个开关才是可逆的 —— 关掉再打开，节点还在。
  const visible = nextState.allowInsecure === true
    ? nextState.nodes
    : nextState.nodes.filter((node) => node.insecure !== true);
  if (!visible.some((node) => node.name === nextState.selected)) nextState.selected = visible[0]?.name ?? '';
  // 完整的新订阅数据：写的就是刚刚解析出来的全部内容，不依赖读没读出来磁盘。
  // 这也是「state.json 损坏」之后用户能自救的路径之一，必须放行。
  await saveState({ replace: true, epoch: instanceEpoch, nextState });
  if (instanceEpoch !== stateEpoch) throw staleOperationError();
  // 写盘已经成功提交的请求在卸载期间按完成处理，不能再倒回去改 runtime.phase。
  if (runtime.disposed) return publicState();
  // 写盘成功后才清旧错误（N3 / ISSUE-07）：失败时 lastError 必须保持原样。
  runtime.lastError = null;
  // 自救之后别再停在「读取失败」上：数据已经是可用的了。
  if (runtime.phase === 'error') setPhase('idle');
  return publicState();
}

async function clearSubscription(instanceEpoch = stateEpoch) {
  // 只由 enqueue 调度：实例代号与 disposed 由 enqueue 的执行前守卫校验。
  if (runtime.connected) throw new Error('请先断开连接，再删除订阅');
  const nextState = {
    subscriptionUrl: '',
    nodes: [],
    selected: '',
    updatedAt: null,
    format: null,
    warnings: [],
    userinfo: null,
    hosts: {},
    allowInsecure: false,
    // IPv6 和直连名单一样，是用户设置：清除订阅
    // 不能悄悄把它重新关掉。
    ipv6: state.ipv6 === true,
    // 移除订阅会清掉随订阅一起带来的内容，但直连名单是
    // 用户自己的设置，不属于订阅 —— 它会保留下来。
    directHosts: Array.isArray(state.directHosts) ? state.directHosts : [],
    // 自动连接也是用户自己的设置：删订阅不等于关掉它。
    autoConnect: state.autoConnect === true,
  };
  // 删除本实例拥有的 config，或清理无主遗留文件；不能干掉别的实例刚写入的。
  await removeConfigForCleanup(instanceEpoch);
  if (instanceEpoch !== stateEpoch) throw staleOperationError();
  // 用户明确要「清空」，落盘的就是清空后的完整状态：放行。
  // 读不出来磁盘时它同样可用 —— 否则用户被损坏的 state.json 锁死，连删订阅都做不到。
  await saveState({ replace: true, epoch: instanceEpoch, nextState });
  if (instanceEpoch !== stateEpoch) throw staleOperationError();
  if (runtime.disposed) return publicState();
  // 写盘成功后才清旧错误（N3 / ISSUE-07）；失败时 lastError 必须保留。
  runtime.lastError = null;
  // 清空也是一次自救：磁盘已经能写、状态已经可用，不该继续显示「读取失败」。
  if (runtime.phase === 'error') setPhase('idle');
  return publicState();
}

/**
 * 记下「下次打开 DSH 时是否要自动连接」。
 *
 * 只由设置页的开关调用。连接成功、断开、连接失败都不碰它 —— 这是用户
 * 自己的偏好，不是「上次连接状态的快照」。替用户自动改写会让他分不清
 * 这个开关是谁打开的，也没法表达「这次手动连、下次别连」。
 *
 * @param {boolean} next
 */
async function rememberAutoConnect(next, instanceEpoch = stateEpoch) {
  assertInstanceCurrent(instanceEpoch);
  const value = next === true;
  // 读盘失败时 state 停在默认值 false：若不先拦，`setAutoConnect(false)` 会命中
  // 下面的「同值早退」直接回 ok:true，而磁盘一个字节都没动，同一个 API 对
  // true/false 两种入参给出两种口径。守卫必须在任何早退之前。
  if (!stateLoaded) throw new Error(STATE_NOT_LOADED_MESSAGE);
  // 判据比的是「链上最后一个待提交的写入」，不是 state.autoConnect。
  //
  // 这里是「先落盘、成功后才提交内存」，所以写盘期间 state.autoConnect 仍是
  // 旧值。若拿它做早退判据，同 tick 连点两下（勾上 → 取消）时第二下会看到
  // 旧值 false 恰好等于自己要写的 false 而直接返回，用户的最后一次点击被
  // 静默丢弃，随后第一下提交 true —— 磁盘与用户意图相反，重启后会自己连上。
  const queued = pendingAutoConnect;
  if (queued !== null && queued.value === value) {
    // 同一个值已经在链上了：不要重复写盘，但**也不能就这样返回**。
    //
    // 早退那一刻 state.autoConnect 还是提交前的旧值，dispatch 会拿它构造回包
    // （publicState 读的就是 state.autoConnect），于是第二次回包与内存/磁盘
    // 正好相反：界面把复选框改回未勾选，磁盘却已经勾选，下次启动自己连上。
    // 等价于这次点击什么都没得到，只能等那一条写入落定再回包。
    try {
      await queued.promise;
    } catch (error) {
      if (error?.code === 'tunnel-cancelled') throw error;
      throw new Error(`保存自动连接设置失败：${errorMessage(error)}`);
    }
    return;
  }
  // 链上排着别的值（或什么都没排）时，只有当内存已经是这个值才可以跳过；
  // 排着别的值就必须排进去，否则下一次提交会把它覆盖成别的值。
  if (queued === null && state.autoConnect === value) return;
  // **先落盘、成功之后再提交内存。**
  //
  // 不能「先改内存、失败再回滚」：回滚之前，另一个并发写入可能已经把乐观值
  // 拍进它的快照并排在后面，于是磁盘留下 true、内存回到 false —— 界面报错，
  // 重启却自动连接，方向正好反了。也不能「写完再改内存」但把提交留在链外：
  // 提交与下一条写入之间仍有窗口。
  //
  // 所以写和提交放在**同一个链任务**里：下一条写入一定在提交之后才取快照。
  // 写失败时内存从未改变，不需要回滚，三份状态（界面/内存/磁盘）天然一致。
  const epoch = instanceEpoch;
  /** @type {{ value: boolean, promise: Promise<void> }} */
  const entry = { value, promise: undefined };
  const run = saveChain.then(async () => {
    // 与 saveState 同理：loadState 完成前 state 是空的，取快照会写坏磁盘。
    await ready;
    if (epoch !== stateEpoch) throw new Error('插件已重新加载，本次写入已作废');
    // 读失败时 state 也是空的：这时把「开关」写进磁盘会顺手清掉订阅与节点。
    // 一个偏好不值得拿用户的节点列表去换，宁可让这次点击失败。
    if (!stateLoaded) throw new Error(STATE_NOT_LOADED_MESSAGE);
    await writeStateFile(serializeState({ autoConnect: value }), epoch);
    // 写盘期间可能发生了热重载：这时把值提交进 state 就是往新实例的状态里塞
    // 旧实例的结果，新实例随后 loadState 读到的磁盘内容反而是对的。
    if (epoch !== stateEpoch) throw new Error('插件已重新加载，本次写入已作废');
    state.autoConnect = value;
    // 只有它仍是最后一条待提交写入时才清空：后面可能已经排了更新的点击。
    if (pendingAutoConnect === entry) pendingAutoConnect = null;
  });
  entry.promise = run;
  pendingAutoConnect = entry;
  saveChain = run.catch(() => {});
  try {
    await run;
  } catch (error) {
    // 这个开关没有「本轮生效」这一说：它唯一的用途就是下次启动时被读回来。
    // 写盘失败 = 这次点击什么也没做，必须让请求失败，界面才能显示错误。
    // 待提交写入同样要清掉：这次没写成功，下一次同值点击不能被当成重复跳过。
    if (pendingAutoConnect === entry) pendingAutoConnect = null;
    if (error?.code === 'tunnel-cancelled') throw error;
    throw new Error(`保存自动连接设置失败：${errorMessage(error)}`);
  }
}

/** 自动连接的「用户意图」：链上还有待提交值时以它为准，否则读内存。 */
function autoConnectIntent() {
  return pendingAutoConnect !== null ? pendingAutoConnect.value : state.autoConnect === true;
}

/**
 * 启动时按用户设置自动连接。
 *
 * 只有「开关打开」且「现在还有可用节点」才动手；其余情况一律什么都不做
 * —— 没订阅的人不该在打开 DSH 时看到一条连接错误。
 *
 * 失败不重试、也不改 autoConnect：网络可能只是还没就绪，用户下次打开
 * DSH 时应该再试一次，而不是被这次失败永久关掉。
 */
function scheduleAutoConnect(instanceEpoch) {
  if (runtime.disposed) return;
  if (autoConnectIntent() !== true) return;
  if (runtime.connected) return;
  // 没有可连接的节点就别开——启动时弹一条"请先填写订阅"毫无意义。
  if (activeNodes().length === 0) return;
  // 代号必须在**安排这一刻**读走。
  //
  // 写进下面的回调里就晚了一步：用户在这 1.2 秒里点了断开，回调读到的已经是
  // 递增后的新值，比对永远成立，自动连接照样发起 —— 界面明明回到 idle，几秒
  // 后又自己连上了。
  const epoch = runtime.userDisconnectEpoch;
  // 实例代号由 apply() 传进来（不是在函数体里取 stateEpoch）：旧实例的
  // `ready.then(scheduleAutoConnect)` 若在新 apply() 之后才跑到这里，函数体里
  // 读到的必然是**新**的 stateEpoch，比对恒等成立 —— 那个守卫就是死代码。
  // 取调用方（旧实例）自己的代号，新 apply 递增后才能真正判定它已过期。
  // 延后一拍再连：apply() 期间 webServer / subprocess 刚注册好，立刻
  // 拉内核容易撞上宿主还在初始化的窗口。unref 保证它不会拖住宿主退出。
  autoConnectTimer = setTimeout(() => {
    autoConnectTimer = null;
    if (runtime.disposed || runtime.connected || autoConnectIntent() !== true) return;
    // 这个定时器属于上一个实例：已经重载过了，别再发起连接。
    if (instanceEpoch !== stateEpoch) return;
    // 这 1.2 秒里用户点过断开，就别再连了。
    if (epoch !== runtime.userDisconnectEpoch) return;
    // 走 enqueue：自动连接与用户点击共用同一条串行队列，不会两个内核
    // 同时被拉起来。定时器里也把 apply() 传入的 instanceEpoch 带上：检查
    // 通过到任务真正开跑之间还隔着队列，期间重载同样必须作废。
    enqueue(() => connectInternal(epoch, instanceEpoch), instanceEpoch, '插件已重新加载，本次连接已作废').catch((error) => {
      // 启动期没有界面可弹窗，只落日志；状态页仍会显示 lastError。
      logWarn('自动连接失败：' + errorMessage(error));
    });
  }, AUTO_CONNECT_DELAY_MS);
  autoConnectTimer.unref?.();
}

/** 连接前确保订阅里有可用节点：没有就先拉一次，仍然没有则给出可执行的错误。 */
async function ensureConnectableNodes(instanceEpoch, connectGeneration, signal) {
  if (state.nodes.length === 0) {
    if (state.subscriptionUrl === '') throw new Error('请先在设置中填写订阅链接');
    await updateSubscription(state.subscriptionUrl, instanceEpoch, signal);
    throwIfCancelled(instanceEpoch, connectGeneration);
  }
  if (state.nodes.length === 0) throw new Error('订阅中没有可用节点');
  // 有节点但全被安全策略隐藏时，建出来的配置是空的。这种情况必须说清楚
  // 原因，否则用户只会看到内核报错，读不出「节点被隐藏了」。
  if (activeNodes().length === 0) {
    throw new Error(`当前 ${countHiddenNodes()} 个节点都关闭了证书校验，已被安全策略隐藏；如需使用请开启「允许不安全节点」`);
  }
}

/**
 * 确保内核与分流数据库就绪。
 *
 * 自定义内核按设计跳过 pin 校验，coreVerified 留 null（不能谎报「已通过校验」）。
 * 数据库缺失时不阻断连接：返回 cnDirect=false 与 geodataNote，由调用方把提示写入
 * warnings / lastError，连接降级为全局代理。
 */
async function prepareCoreForConnect(instanceEpoch, connectGeneration, signal) {
  // 自定义内核（配置项 corePath / DSH_TUNNEL_CORE_PATH）按设计跳过 pin 校验，
  // ensureCore 对它提前 return。这种内核不能记成「已通过校验」—— 那会把
  // 「由你自己对这份二进制负责」谎报成「插件校验过了」。留 null 表示未校验，
  // 前端据此区分「校验通过」与「自定义内核、未校验」两种状态。
  const customCore = typeof configuredCorePath === 'string' && configuredCorePath.trim() !== '';
  const corePath = await ensureCore(
    configuredCorePath,
    () => setPhase('downloading'),
    { signal },
  );
  // 先查实例代号再写 runtime，否则旧流程会在重载后覆盖新实例的 coreVerified。
  throwIfCancelled(instanceEpoch, connectGeneration);
  runtime.coreVerified = customCore ? null : true;

  // 中国直连规则会引用 GeoSite.dat 和 GeoIP.dat。规则所引用的
  // 数据库缺失会让内核完全无法启动，所以会先准备数据库；
  // 准备失败时就丢弃这些规则：一条没有分流但仍可用的
  // 隧道，总好过没有隧道。
  const missingGeodata = await ensureGeodata({
    log: logInfo,
    signal,
  });
  throwIfCancelled(instanceEpoch, connectGeneration);
  const cnDirect = missingGeodata.length === 0;
  let geodataNote = null;
  if (!cnDirect) {
    // 分三处说明，因为每一处都面向不同的读者：给排查问题的人看日志，给刚点下
    // 连接的人看连接错误行，`warnings` 则给设置页看。分流悄悄没生效时，
    // 只说一句“连接成功”而不给任何解释是最糟糕的提示。
    const detail = missingGeodata.join('、');
    logWarn(`分流规则数据库不可用（${detail}），已回退为全局代理`);
    // 这条提示也要按轮清理，否则每次连接都会再堆一条同样的文案。记录在
    // geodataNote 里，等下面清完上一轮再追加（见 refreshConnectWarnings）。
    geodataNote = `分流规则数据库不可用（${detail}），本次连接已回退为全局代理：所有流量仍走所选节点，国内站点不会直连。`;
    runtime.lastError = `分流未生效：缺少 ${detail}，已回退为全局代理`;
  }
  return { corePath, cnDirect, geodataNote };
}

/** 尽力保存连接提示：写不进磁盘不能把整次连接拖失败（A4）。 */
async function saveConnectWarnings(instanceEpoch) {
  await saveState({ epoch: instanceEpoch }).catch((error) => {
    logWarn('连接提示保存失败（不影响连接）：' + errorMessage(error));
  });
}

/**
 * 按本轮连接清理并重建提示，返回清理后的内容（用于判断后续是否又追加了提示）。
 *
 * 每次连接先把上一轮的同族提示全部摘掉（见 lib/notices.js），本轮有问题再重新
 * 追加；清理结果先落盘，后面 resolve / buildConfig 失败或用户取消时旧提示不会复活。
 */
async function refreshConnectWarnings(nodesInUse, geodataNote, instanceEpoch, connectGeneration) {
  // 未启用 IPv6 时，server 是 IPv6 字面量的节点在收发第一个字节前就会被内核拒绝。
  const ipv6LiteralNodes = nodesInUse.filter((node) => isIpv6LiteralServer(node.server));
  const warningsBefore = state.warnings.join('\n');
  state.warnings = clearConnectWarnings(state.warnings);
  if (state.ipv6 !== true && ipv6LiteralNodes.length > 0) {
    const note = `有 ${ipv6LiteralNodes.length} 个 IPv6 字面量节点，但未启用 IPv6，这些节点可能连不上（设置页可开启）`;
    if (!state.warnings.includes(note)) state.warnings = addConnectWarning(state.warnings, note);
  }
  if (geodataNote !== null) state.warnings = addConnectWarning(state.warnings, geodataNote);
  const warningsAfterCleanup = state.warnings.join('\n');
  if (warningsAfterCleanup !== warningsBefore) {
    await saveConnectWarnings(instanceEpoch);
    throwIfCancelled(instanceEpoch, connectGeneration);
  }
  return warningsAfterCleanup;
}

/** 被 buildConfig 摘掉非法 VLESS encryption 时给用户的提示；没有则返回 null。 */
function describeDroppedEncryption(droppedEncryption) {
  if (droppedEncryption.length === 0) return null;
  const names = droppedEncryption.slice(0, 3).join('、');
  const suffix = droppedEncryption.length > 3 ? ' 等' : '';
  return `${droppedEncryption.length} 个节点的 VLESS 加密参数内核不接受，已忽略（这些节点可能连不上）：${names}${suffix}`;
}

/**
 * 启动内核进程，把句柄写回 runtime，并挂好退出监控。
 *
 * 返回本次尝试自己的 generation 与 exitState；句柄同时记在 owned 里，供 stale
 * 收尾只清理本流程拉起的资源。
 */
function spawnCoreForConnect(corePath, { mixedPort, apiPort, secret, group }, owned) {
  const abort = new AbortController();
  const exitState = { exited: false, detail: '' };
  const generation = ++runtime.generation;
  owned.coreGeneration = generation;
  runtime.stopping = false;
  setPhase('starting');

  const handle = hostContext.subprocess.spawn({
    argv: [corePath, '-d', DATA_DIR, '-f', path.join(DATA_DIR, 'config.yaml')],
    cwd: DATA_DIR,
    env: { HOME: DATA_DIR, TMPDIR: DATA_DIR },
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 256 * 1024 },
      stderr: { maxBytes: 256 * 1024 },
    },
    graceMs: 2_000,
    signal: abort.signal,
  });

  runtime.coreHandle = handle;
  runtime.coreAbort = abort;
  owned.handle = handle;
  owned.abort = abort;
  runtime.exitState = exitState;
  runtime.port = mixedPort;
  runtime.apiPort = apiPort;
  runtime.secret = secret;
  runtime.group = group;
  runtime.coreVersion = null;

  handle.done
    .then(async (outcome) => {
      const detail = await readCoreLog(handle);
      exitState.exited = true;
      exitState.detail = detail || `退出码 ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`;
      if (generation !== runtime.generation || runtime.stopping) return;
      await failFromCoreExit(generation, exitState.detail);
    })
    .catch(async (error) => {
      exitState.exited = true;
      exitState.detail = errorMessage(error);
      if (generation !== runtime.generation || runtime.stopping) return;
      await failFromCoreExit(generation, exitState.detail);
    });

  return { generation, exitState };
}

/**
 * 等内核 API 与代理组就绪、选中节点、装好进程级代理，最后标记连接成功并启动
 * 后台出口探测。任何 await 之后都用 throwIfConnectionLost 复核本次尝试仍有效。
 */
async function finishConnect({
  instanceEpoch,
  connectGeneration,
  configToken,
  connectSignal,
  connection,
  coreSession,
  owned,
}) {
  const { mixedPort, apiPort, secret, group, nodesInUse } = connection;
  const { generation, exitState } = coreSession;

  const version = await waitForCore(apiPort, secret, exitState);
  throwIfConnectionLost(instanceEpoch, connectGeneration, generation, exitState);
  runtime.coreVersion = typeof version.version === 'string' ? version.version : CORE_VERSION;
  const groupInfo = await waitForGroup(apiPort, secret, group, exitState);
  throwIfConnectionLost(instanceEpoch, connectGeneration, generation, exitState);
  if (groupInfo === null || typeof groupInfo !== 'object') throw new Error('mihomo 没有创建代理组');
  // 防御：selected 正常已被 selectNode/setAllowInsecure/loadState 对齐到
  // activeNodes()，但这里再兜一次，避免把组里不存在的名字 PUT 给内核。
  const selectedToUse = nodesInUse.some((node) => node.name === state.selected)
    ? state.selected
    : (nodesInUse[0]?.name ?? '');
  if (selectedToUse !== '') {
    await selectOnCore(group, selectedToUse, connectSignal);
    throwIfConnectionLost(instanceEpoch, connectGeneration, generation, exitState);
  }
  owned.proxyDispose = await installProxy(mixedPort, configToken);
  // 先确认这次内核尝试仍有效，再把代理句柄写回共享 runtime；内核在 install
  // await 期间退出时，failFromCoreExit 已经清理过 runtime，不能把旧句柄写回。
  throwIfConnectionLost(instanceEpoch, connectGeneration, generation, exitState);
  runtime.proxyDispose = owned.proxyDispose;
  // 重载或内核退出可能正好落在最后几毫秒：此刻 runtime 已被重置，再写
  // connected/port 就会造出「已连接但端口全 null」的僵尸状态。
  throwIfConnectionLost(instanceEpoch, connectGeneration, generation, exitState);
  runtime.connected = true;
  runtime.exitIp = null;
  setPhase('connected');
  // 到这里只能证明「内核接受配置并起了代理组」，不能证明「节点真的能把
  // 流量带出去」。实测过 IPv6 字面量节点 + ipv6:false：内核正常启动、代理组
  // 正常就绪，所有代理请求却 502。后台补一次出口探测，失败只降级提示，
  // 不把已经建立的连接翻成失败（见 startEgressProbe 的三条边界）。
  startEgressProbe(generation);
  // 这里刻意不碰 autoConnect：自动连接是用户自己的设置，连接成功不代表
  // 他想要「下次自动连」。替用户勾选过一次之后，他就再也分不清这个开关
  // 到底是谁打开的，也没法通过「不勾选」来表达「这次连了但下次别连」。
  return publicState();
}

/**
 * @param {number} [epoch] 入队时的取消代号。排队期间发生过断开（代号变了）
 *   就说明这条连接已经被用户取消，必须直接放弃，否则用户点了断开、界面也
 *   回到了 idle，队列一空它又会把内核拉起来。
 */
async function connectInternal(epoch, instanceEpoch) {
  // 两个调用点都先经过 enqueue：它在任务真正开跑前用本次连接的 staleMessage
  // 校验实例代号（'插件已重新加载，本次连接已作废'），并在实例已卸载时抛
  // cancelledError('插件已卸载')。因此这里不再重复同一段同步检查；
  // 等待收尾、下载、自检等 await 之后的复查仍保留在下面。
  // 读盘失败时 state 是空的：再往下走会把「读取本地状态失败」覆盖成
  // 「请先填写订阅链接」，把真实排障线索抹掉（Q5）。
  if (!stateLoaded) throw new Error(STATE_NOT_LOADED_MESSAGE);
  if (typeof epoch === 'number' && epoch !== runtime.userDisconnectEpoch) throw cancelledError();
  // 这次连接尝试的代号：同一实例内 disconnect→connect 时旧尝试会变成过期流程。
  const connectGeneration = ++runtime.connectGeneration;
  // 等上一轮 teardown/代理/内核退出收尾完全落定再开始新连接（PR15-03）。
  await waitForPendingCleanup();
  if (instanceEpoch !== stateEpoch) {
    throw new Error('插件已重新加载，本次连接已作废');
  }
  if (runtime.disposed) throw cancelledError('插件已卸载');
  if (typeof epoch === 'number' && epoch !== runtime.userDisconnectEpoch) throw cancelledError();
  if (runtime.connected) return publicState();
  if (runtime.proxyDispose !== null || runtime.coreHandle !== null) await teardownRuntime();
  // teardownRuntime 可能等过代理清理/内核退出（最长数秒），期间发生热重载时
  // 旧流程必须在此停手，不能继续改新实例的 runtime.phase/connectAbort（ISSUE-05）。
  // 这里只查实例代号：teardown 自身会把 cancelRequested 置 true，那不是用户取消。
  if (instanceEpoch !== stateEpoch) throw new Error('插件已重新加载，本次连接已作废');
  if (runtime.disposed) throw cancelledError('插件已卸载');
  if (runtime.connectGeneration !== connectGeneration) throw cancelledError('连接已被新的连接请求接管');
  // teardown 期间用户可能点了断开：入队时的代号已经过期，不能继续连（C7）。
  if (typeof epoch === 'number' && epoch !== runtime.userDisconnectEpoch) throw cancelledError();

  // 本流程属于哪个插件实例由调用方在入队时快照（enqueue 的执行前守卫已挡住
  // 排队期间的重载）。热重载（apply 重入）后 stateEpoch 变化：旧实例的连接
  // 不能继续往新实例的 runtime/state 上写，所有 await 之后都要复查一次。
  // 自己拉起的资源先记在局部：stale 收尾时只能清自己，不能碰新实例。
  const configToken = { epoch: instanceEpoch, stopEpoch: epoch };
  const owned = {
    handle: null,
    abort: null,
    proxyDispose: null,
    coreGeneration: null,
  };

  runtime.lastError = null;
  const connectAbort = new AbortController();
  runtime.connectAbort = connectAbort;
  runtime.cancelRequested = false;
  setPhase('preparing');
  try {
    await ensureConnectableNodes(instanceEpoch, connectGeneration, connectAbort.signal);
    const { corePath, cnDirect, geodataNote } = await prepareCoreForConnect(
      instanceEpoch,
      connectGeneration,
      connectAbort.signal,
    );

    const { mixedPort, apiPort } = await allocatePorts();
    throwIfCancelled(instanceEpoch, connectGeneration);
    const secret = randomBytes(24).toString('hex');
    const nodesInUse = activeNodes();
    const warningsAfterCleanup = await refreshConnectWarnings(
      nodesInUse,
      geodataNote,
      instanceEpoch,
      connectGeneration,
    );
    const { hosts, pinned } = await resolveProxyServers(nodesInUse, state.hosts);
    throwIfCancelled(instanceEpoch, connectGeneration);
    const { text, group, droppedEncryption } = buildConfig(nodesInUse, {
      mixedPort,
      apiPort,
      secret,
      hosts,
      cnDirect,
      ipv6: state.ipv6 === true,
      // 配置文件面向的是部署方维护的固定列表；界面里的列表则是
      // 用户刚刚输入的内容。两者都生效，且配置优先，
      // 这样部署方固定的值绝不会被悄悄丢掉。
      directHosts: [...configuredDirectHosts, ...(Array.isArray(state.directHosts) ? state.directHosts : [])],
    });
    // 形状被内核拒绝的 encryption 已经在 buildConfig 里摘掉了，否则一条坏值会让
    // 整份配置加载失败。但摘掉之后节点会以裸 VLESS 去握手、连不上，所以必须告诉
    // 用户是哪个节点、为什么 —— Clash YAML 订阅走不到 parseVless 的 warning。
    const droppedNote = describeDroppedEncryption(droppedEncryption);
    if (droppedNote !== null) state.warnings = addConnectWarning(state.warnings, droppedNote);
    // 追加了丢弃提示才需要再落一次盘。
    if (state.warnings.join('\n') !== warningsAfterCleanup) {
      await saveConnectWarnings(instanceEpoch);
      throwIfCancelled(instanceEpoch, connectGeneration);
    }
    await writeConfigOwned(configToken, text);
    throwIfCancelled(instanceEpoch, connectGeneration);
    const pinNote = describePinned(pinned);
    if (pinNote !== '') logInfo(pinNote);
    throwIfCancelled(instanceEpoch, connectGeneration);

    // 在正式启动前，先用内核自己的解析器检查文件。
    // 这里能在节点列表还在手中时抓住坏节点：
    // 内核只按索引报告 "proxy 3: ..."，等这条信息
    // 传到设置页时，连接早已失败，用户
    // 根本无从知道两百个节点里该删的是哪一个。
    const diagnosis = await diagnoseConfig(corePath, nodesInUse, instanceEpoch, connectAbort.signal);
    // 现在这项检查可以被中断，因此检查期间的“断开连接”必须在此处
    // 终止连接流程。没有这一步，流程会继续执行并启动一个
    // 用户刚刚要求关闭的内核。
    throwIfCancelled(instanceEpoch, connectGeneration);
    if (diagnosis !== null) throw new Error(diagnosis);

    const coreSession = spawnCoreForConnect(corePath, { mixedPort, apiPort, secret, group }, owned);
    // 必须 await：finishConnect 的失败要由本函数的 catch 统一收尾（teardown / phase）。
    return await finishConnect({
      instanceEpoch,
      connectGeneration,
      configToken,
      connectSignal: connectAbort.signal,
      connection: { mixedPort, apiPort, secret, group, nodesInUse },
      coreSession,
      owned,
    });
  } catch (error) {
    const message = errorMessage(error);
    // 旧实例的连接收尾绝对不能碰新实例的 runtime：apply() 已经重置了句柄，
    // 这里再 teardownRuntime() 会杀掉新实例刚拉起来的内核、删掉它的 config。
    // 只清理本流程自己创建的句柄/代理，然后如实把「已作废」报给调用方。
    const staleInstance = instanceEpoch !== stateEpoch;
    // 同一实例内 disconnect→connect 后，旧尝试也属于过期流程：同样只能清理
    // 自己的局部资源，不能用 teardownRuntime() 动新尝试的 runtime/phase（PR15-03）。
    const superseded = runtime.connectGeneration !== connectGeneration;
    const cancelled = runtime.cancelRequested === true || runtime.disposed === true;
    const disconnectEpochAtCatch = runtime.userDisconnectEpoch;
    // 内核在连接中退出：failFromCoreExit 已递增 generation 并开始清理/写错误态。
    // 这次连接只能清理自己的局部资源，不能 teardownRuntime 覆盖它的 error/lastError。
    const coreLost = owned.coreGeneration !== null
      && runtime.generation !== owned.coreGeneration
      && !staleInstance
      && !superseded
      && !cancelled;
    // R-05：取消/卸载可能落在 installProxy 返回后、runtime.proxyDispose 写回
    // 之前；局部句柄还没进入 runtime，teardownRuntime 找不到它。这里只按精确
    // token 释放，且只在仍是当前 owner 时执行（不会碰新连接/新实例的代理）。
    if (!staleInstance && !superseded && !coreLost && typeof owned.proxyDispose === 'function'
      && (cancelled || runtime.userDisconnectEpoch !== disconnectEpochAtCatch)
      && runtime.proxyDispose === null && proxyOwner === configToken) {
      await releaseLocalProxyLease(owned.proxyDispose, configToken);
      owned.proxyDispose = null;
    }
    if (staleInstance || superseded || coreLost) {
      await cleanupStaleConnect(owned.handle, owned.abort, owned.proxyDispose, configToken);
      if (coreLost) {
        // 等 failFromCoreExit 的清理落定（它会写 lastError/phase=error），
        // 再把本次连接失败原样返回；不能把它改写成“已重新加载/已取消”。
        await waitForPendingCleanup();
        throw error;
      }
      if (superseded && !staleInstance) throw error;
      if (/插件已重新加载/.test(message)) throw error;
      throw new Error(`插件已重新加载，本次连接已作废：${message}`);
    }
    // 用户自己点的取消不是故障：置 error 会让设置页弹一条红条，
    // 而用户刚刚做的正是「停止」。teardown 已经跑过，这里只需要回到 idle。
    // 注意顺序：必须在 teardownRuntime() 之前读 cancelled —— teardown 会把
    // cancelRequested 再次置 true，先读才能拿到"这次连接是否被用户取消"。
    // 内核校验失败要让界面知道：coreAvailable 仍是 true（文件确实存在），
    // 但 coreVerified 置 false，避免设置页显示"内核已就绪"却连不上。
    if (!cancelled && /内核完整性校验失败|内核完整性校验无法完成/.test(message)) {
      runtime.coreVerified = false;
    }
    await teardownRuntime();
    // teardown 的 await 期间可能已有新连接接管：旧尝试不能再覆盖新尝试的 phase。
    if (runtime.connectGeneration !== connectGeneration || instanceEpoch !== stateEpoch) throw error;
    if (cancelled || runtime.disposed === true || runtime.userDisconnectEpoch !== disconnectEpochAtCatch) {
      // 取消仍要从 HTTP 层返回 ok:false（调用方需要知道这次连接没成），但必须
      // 带独立错误码：前端据 code 决定不弹红条，而不是把「取消」当故障。
      runtime.lastError = null;
      setPhase('idle');
      throw cancelledError(message);
    }
    runtime.lastError = message;
    setPhase('error');
    throw error;
  }
}

/**
 * 热重载之后，旧连接流程的收尾：只释放它自己创建的资源。
 *
 * 不能走 teardownRuntime —— 那会动新实例的 runtime。config.yaml 也不能无条件
 * 删：文件路径是共享的，新实例可能已经写了自己的配置。只按本流程的归属令牌
 * 做条件删除（ISSUE-03）：写完配置后、spawn 前被重载时，旧实例留下的凭据
 * 文件由这里清掉；新实例已接手的配置不会被误删（ISSUE-04）。
 */
async function cleanupStaleConnect(handle, abort, proxyDispose, configToken = null) {
  if (abort !== null) {
    abortQuietly(abort);
  }
  if (handle !== null) {
    terminateQuietly(handle);
    await withTimeout(handle.waitForExit(), 2_000);
  }
  if (typeof proxyDispose === 'function') {
    // 旧 dispose 也必须进 proxyChain 且带归属：不能在新连接 install 之后
    // 才恢复旧 env（PR15-02 场景 B）。
    await disposeProxyLease(proxyDispose, configToken);
  }
  await removeConfigIfOwner(configToken);
}

/**
 * 让内核检查生成的配置文件，并把拒绝原因转成可执行的建议。
 *
 * 文件没问题时返回 `null`。否则在把那些有问题的节点
 * 从已保存的订阅中移除后，返回一条说明哪些节点有问题、
 * 会如何处理它们的消息，这样下一次连接就能成功。
 *
 * 移除才是关键。用户无法在设置页编辑单个节点，
 * 而为了去掉一个坏条目重新导入整份订阅
 * 也不是合理的请求。既然订阅更新时会整体重建，
 * 从**已保存的副本**里删掉不可用的条目既安全又能自愈：
 * 更新订阅会把它们带回来，
 * 如果服务商修好了，它们又能正常使用。
 *
 * @param {string} corePath
 * @param {{ name?: string, type?: string }[]} nodes
 * @returns {Promise<string | null>}
 */
async function diagnoseConfig(corePath, nodes, instanceEpoch = stateEpoch, signal = undefined) {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  let result;
  try {
    const service = hostContext?.subprocess;
    const runner = typeof service?.spawn === 'function'
      ? makeConfigRunner(service, { env: { HOME: DATA_DIR, TMPDIR: DATA_DIR } })
      : undefined;
    result = await testConfig(corePath, { runner, signal });
  } catch (error) {
    // 检查本身失败绝不能顶替真正的错误路径：
    // 直接走正常启动，让内核报告它实际报告的内容。
    logWarn('配置自检不可用，跳过：' + errorMessage(error));
    return null;
  }
  if (result.ok) return null;
  if (result.problems.length === 0) {
    // 因解析器无法识别的原因被拒绝。展示输出尾部，
    // 而不是宣称成功。
    return `内核拒绝了生成的配置：${result.raw.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`;
  }

  const lines = result.problems.map((problem) => describeCoreProblem(problem, nodes));
  // 只有内核指明了位置的节点才能移除；索引为 -1 意味着
  // 问题无法归到某一个条目上，靠猜只会删错
  // 东西。
  const badIndexes = new Set(
    result.problems
      .filter((problem) => problem.index >= 0 && problem.index < nodes.length)
      .map((problem) => problem.index),
  );
  if (badIndexes.size === 0) {
    return `内核拒绝了生成的配置：${lines.join('；')}`;
  }

  // 自检可能耗时几十秒；期间发生重载/断开时，旧结论不能改写新实例的
  // state/runtime.lastError，也不能以新实例身份 saveState（PR15-04/06）。
  assertInstanceCurrent(instanceEpoch);
  if (signal?.aborted === true) throw cancelledError();
  const badNames = new Set(
    [...badIndexes].map((index) => nodes[index]?.name).filter((name) => typeof name === 'string'),
  );
  // 只有订阅能把节点补回来时，删除条目才具备自愈能力。
  // 用户粘贴进来的节点列表没有其他来源：删掉它
  // 会让设置页变空，而且没有任何地方可以重新导入。
  if (state.subscriptionUrl === '') {
    return `${lines.join('；')}。这些节点无法使用，请更新订阅或重新导入后再试`;
  }
  state.nodes = state.nodes.filter((node) => !badNames.has(node.name));
  const remaining = activeNodes();
  if (!remaining.some((node) => node.name === state.selected)) state.selected = remaining[0]?.name ?? '';
  const removedNames = [...badNames].slice(0, 5).join('、');
  const removedSuffix = badNames.size > 5 ? ' 等' : '';
  const note = `已自动移除 ${badNames.size} 个无法使用的节点（${removedNames}${removedSuffix}），请重新点击连接`;
  state.warnings = [note, ...state.warnings].slice(0, 8);
  runtime.lastError = `${lines.join('；')}。${note}`;
  try {
    await saveState({ epoch: instanceEpoch });
  } catch (error) {
    // 重载发生在保存期间：旧流程不能把失败写进新实例的 lastError。
    assertInstanceCurrent(instanceEpoch);
    // 自检可以继续，但不能假装清理已保存（Q7）：内存已删节点、磁盘没删，
    // 下次启动读回来会再次自检、再次删除。把失败写进本轮状态行，不落盘。
    logWarn('自动清理不可用节点保存失败：' + errorMessage(error));
    runtime.lastError = `${runtime.lastError ?? ''}；清理结果保存失败：${errorMessage(error)}（下次启动可能再次出现）`;
  }
  assertInstanceCurrent(instanceEpoch);

  if (state.nodes.length === 0) {
    throw new Error(`订阅中没有能用的节点：${lines.join('；')}`);
  }
  return `${lines.join('；')}。${note}`;
}

/**
 * 为每个只解析出 IPv6 的代理服务器，在已保存的 host 覆盖项里
 * 补充一条固定地址。
 */
async function resolveProxyServers(nodes, storedHosts) {
  const base = storedHosts !== null && typeof storedHosts === 'object' ? storedHosts : {};
  try {
    return await pinIpv6OnlyServers(nodes, base);
  } catch (error) {
    // 解析是尽力而为：这里的失败绝不能阻塞连接。
    // 但仍要把失败暴露出来，以免解析器的回归被悄悄吞掉。
    logWarn('节点 IPv6 解析降级，继续连接：' + errorMessage(error));
    return { hosts: { ...base }, pinned: [] };
  }
}

async function disconnectInternal(instanceEpoch = stateEpoch) {
  // 用户亲手点断开：让所有排队中的连接作废，包括还没到点的启动自动连接。
  // 这是**唯一**递增点 —— 失败清理不算用户意图（见 teardownRuntime 注释）。
  runtime.userDisconnectEpoch += 1;
  runtime.lastError = null;
  runtime.exitIp = null;
  setPhase('stopping');
  await teardownRuntime();
  // teardown 的 await 期间可能重载：旧实例的断开收尾不能再改新实例的字段。
  if (instanceEpoch !== stateEpoch) return publicState();
  // 同实例的新 connect 可能已在 teardown 收尾后接管（phase 已不是 stopping）：
  // 只有仍停在本轮断开里时才允许把 phase 落回 idle（PR15-03）。
  if (runtime.phase === 'stopping') setPhase('idle');
  // 同样不碰 autoConnect。断开是「这一次断开」，不等于「以后都别连」：
  // 勾着自动连接的人临时断一下，下次启动仍然应该按他的设置连上。
  return publicState();
}

async function teardownRuntime() {
  // 这个 teardown 所属的实例代号：await 期间可能重载，之后的 config 条件删除
  // 也必须按它判断归属；共享 runtime 字段一律在最前面同步摘除。
  const epoch = stateEpoch;
  // 捕获启动清理时的 config 归属：只删这次捕获到的 token（或无主遗留），
  // 不能按 epoch 误删同实例新连接刚写入的 config（PR15-03）。
  const ownerAtStart = configOwner;
  const proxyOwnerAtStart = proxyOwner;
  runtime.stopping = true;
  runtime.generation += 1;
  // 这里**不**递增 userDisconnectEpoch。
  //
  // 这个函数同时被「用户断开」「连接失败清理」「内核崩溃」「插件卸载」调用，
  // 只有第一种是用户的停止意图。放在这里递增，会让一次失败把队列里别人的
  // 连接一起判成「已取消」—— 用户什么都没点，却看到"取消"。
  // 递增点只在 disconnectInternal（见那里）。
  // 记下"用户要求停止"这件事本身，而不是只留下一个会被置空的 AbortSignal。
  runtime.cancelRequested = true;
  // 连接过程中断开必须立刻停止地理数据下载；
  // fetch 会中止，ensureGeodata 会立即返回仍然缺失的列表。
  if (runtime.connectAbort !== null) {
    abortQuietly(runtime.connectAbort);
    runtime.connectAbort = null;
  }
  const proxyDispose = runtime.proxyDispose;
  const handle = runtime.coreHandle;
  const abort = runtime.coreAbort;
  runtime.proxyDispose = null;
  runtime.coreHandle = null;
  runtime.coreAbort = null;
  runtime.exitState = null;
  runtime.connected = false;
  resetEgress();
  runtime.port = null;
  runtime.apiPort = null;
  runtime.secret = null;
  runtime.group = null;
  runtime.coreVersion = null;
  // 所有共享字段在第一个 await 之前摘除/复位：之后即使 apply() 重入、新实例
  // 启动，这个旧 teardown 也只会清理自己捕获的局部资源，不会再写回 runtime
  // （ISSUE-05：旧流程跨 await 把新实例的 phase/handle 污染）。
  if (abort !== null) {
    abortQuietly(abort);
  }
  if (handle !== null) {
    terminateQuietly(handle);
  }
  const cleanup = (async () => {
    if (proxyDispose !== null) {
      await disposeProxyLease(proxyDispose, proxyOwnerAtStart);
    }
    if (handle !== null) {
      await withTimeout(handle.waitForExit(), 4_000);
    }
    await removeConfigForTeardown(epoch, ownerAtStart);
  })();
  await trackCleanup(cleanup);
}

async function failFromCoreExit(generation, detail) {
  if (generation !== runtime.generation || runtime.stopping) return;
  const epoch = stateEpoch;
  const ownerAtStart = configOwner;
  const proxyOwnerAtStart = proxyOwner;
  runtime.stopping = true;
  const token = ++runtime.generation;
  const proxyDispose = runtime.proxyDispose;
  runtime.proxyDispose = null;
  const cleanup = (async () => {
    if (proxyDispose !== null) {
      await disposeProxyLease(proxyDispose, proxyOwnerAtStart);
    }
    // await 之间可能已经被新连接/断开接管：旧内核的退出不能清掉新实例
    // 的句柄与状态（这段是唯一不在 taskQueue 里写 runtime 的路径）。
    if (token !== runtime.generation) return;
    await removeConfigForTeardown(epoch, ownerAtStart);
    if (token !== runtime.generation) return;
    runtime.connected = false;
    resetEgress();
    runtime.exitIp = null;
    runtime.port = null;
    runtime.apiPort = null;
    runtime.secret = null;
    runtime.group = null;
    runtime.coreVersion = null;
    runtime.coreHandle = null;
    runtime.coreAbort = null;
    runtime.exitState = null;
    runtime.lastError = `mihomo 已退出：${detail}`;
    setPhase('error');
  })();
  await trackCleanup(cleanup);
}

async function selectNode(name, instanceEpoch = stateEpoch, signal = undefined) {
  // 只由 enqueue 调度：入口校验由 enqueue 守卫完成；await 之后的复查保留在下方。
  const node = activeNodes().find((candidate) => candidate.name === name);
  if (node === undefined) {
    const hidden = state.nodes.find((candidate) => candidate.name === name);
    if (hidden !== undefined) throw new Error('该节点关闭了证书校验，已按安全策略隐藏；如需使用请先开启「允许不安全节点」');
    throw new Error('节点不存在，请刷新订阅');
  }
  if (runtime.connected && runtime.group !== null) {
    await selectOnCore(runtime.group, name, signal);
  }
  assertInstanceCurrent(instanceEpoch);
  state.selected = name;
  // 「换节点」这件事在内核 PUT 成功时就已经发生：出口结论的作废必须与它同时
  // 完成，不能等 saveState()。写盘失败时若把作废/重探测跳过，界面会继续把上一个
  // 节点的出口 IP 当成当前事实，而且不会再有任何探测来纠正它。
  if (runtime.connected) {
    runtime.exitIp = null;
    startEgressProbe(runtime.generation);
  }
  await saveState({ epoch: instanceEpoch });
  if (instanceEpoch !== stateEpoch) throw staleOperationError();
  return publicState();
}

async function selectOnCore(group, name, signal = undefined) {
  if (runtime.apiPort === null || runtime.secret === null) throw new Error('内核尚未就绪');
  const timeoutSignal = AbortSignal.timeout(5_000);
  await coreFetch(runtime.apiPort, runtime.secret, `/proxies/${encodeURIComponent(group)}`, {
    method: 'PUT',
    body: JSON.stringify({ name }),
    signal: signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]),
  });
}

/**
 * 测速 await 之后复核：仍是当前实例、同一次连接，且期间没有断开/重连。
 * 任何一项不再成立，本次测速结果都作废。
 */
function assertLatencyCurrent(instanceEpoch, generation, userDisconnectEpoch) {
  assertInstanceCurrent(instanceEpoch);
  if (
    runtime.generation !== generation
    || runtime.userDisconnectEpoch !== userDisconnectEpoch
    || runtime.connected !== true
  ) {
    throw cancelledError('连接已断开，本次测速已作废');
  }
}

async function measureLatency(name, instanceEpoch = stateEpoch) {
  assertInstanceCurrent(instanceEpoch);
  if (!runtime.connected || runtime.apiPort === null || runtime.secret === null) {
    throw new Error('请先连接后再测速');
  }
  const generation = runtime.generation;
  const userDisconnectEpoch = runtime.userDisconnectEpoch;
  if (name.trim() !== '') {
    let delay;
    try {
      delay = await delayFor(name.trim());
    } catch (error) {
      assertLatencyCurrent(instanceEpoch, generation, userDisconnectEpoch);
      throw error;
    }
    assertLatencyCurrent(instanceEpoch, generation, userDisconnectEpoch);
    return { results: { [name.trim()]: delay } };
  }
  // 只测能用的节点：隐藏节点在内核的组里根本不存在，测了只会全部返回 null。
  const usable = activeNodes();
  const names = usable.map((node) => node.name).slice(0, 80);
  const results = {};
  let cursor = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (cursor < names.length) {
      const current = names[cursor++];
      try {
        results[current] = await delayFor(current);
      } catch {
        results[current] = null;
      }
    }
  });
  await Promise.all(workers);
  assertLatencyCurrent(instanceEpoch, generation, userDisconnectEpoch);
  return { results, tested: names.length, total: usable.length };
}

async function delayFor(name) {
  const params = new URLSearchParams({ timeout: '3000', url: DELAY_URL });
  const resource = `/proxies/${encodeURIComponent(name)}/delay?${params.toString()}`;
  const info = await coreFetch(runtime.apiPort, runtime.secret, resource, { signal: AbortSignal.timeout(6_000) });
  return info !== null && typeof info === 'object' && Number.isFinite(info.delay) ? info.delay : null;
}

/** 清空出口检测结果：断开 / 内核崩溃 / 重载后，上一轮的观察不再成立。 */
function resetEgress() {
  runtime.egressEpoch += 1;
  runtime.egress = { status: 'unknown', message: null, latencyMs: null };
}

function egressSnapshot() {
  return {
    status: runtime.egress.status,
    message: runtime.egress.message,
    latencyMs: runtime.egress.latencyMs,
  };
}

/**
 * 连接建立后，在后台确认「流量真的出得去」。
 *
 * 为什么必须做：内核起来、代理组就绪只说明配置被接受了，不说明节点可达。
 * 实测（IPv6 字面量节点 + `ipv6:false`）内核正常启动、代理组正常创建，但所有
 * 代理请求 502 —— 插件此时判定「已连接」，开了自动连接的用户更不会去点
 * 「测试出口」，界面就能一直停在绿色的已连接上。
 *
 * 三条边界：
 * - **不阻塞连接**：探测最坏要走完三个出口服务（每个 10s），不能挂在 connect 返回上。
 * - **不改 phase / connected**：内核确实起来了。把一次可能误报的出口检测翻成
 *   「连接失败」，会误伤「节点正常、只是检测服务被拦」的用户。只记录 egress，
 *   由界面降级提示，连接保持可用。
 * - **按代号作废**：探测期间用户断开、重连或手动测速，旧结果不能写进新状态
 *   （`generation` + `egressEpoch` 双保险）。
 */
function startEgressProbe(generation) {
  const epoch = ++runtime.egressEpoch;
  runtime.egress = { status: 'checking', message: null, latencyMs: null };
  void (async () => {
    const result = await runEgressCheck();
    if (!egressProbeCurrent(generation, epoch)) return;
    if (result.ok) {
      runtime.exitIp = result.ip;
      runtime.egress = { status: 'ok', message: null, latencyMs: result.latencyMs };
      return;
    }
    const message = await describeEgressFailure(result.error);
    if (!egressProbeCurrent(generation, epoch)) return;
    runtime.egress = { status: 'failed', message, latencyMs: null };
    logWarn(message);
  })().catch(() => {
    // 出口检测是附加信息：任何内部异常都不该把连接流程带崩。
  });
}

function egressProbeCurrent(generation, epoch) {
  return generation === runtime.generation
    && epoch === runtime.egressEpoch
    && runtime.connected === true
    && runtime.disposed !== true;
}

/**
 * 出口检测失败时，尽量分清「节点不可达」与「检测服务被拦」。
 *
 * 内核自己的延迟测试是节点级的：它失败说明节点本身连不通（例如 IPv6 字面量
 * 节点没开 IPv6）。它成功而出口请求失败，则更可能是那三个检测服务都被网络
 * 拦了——这时提示「网页若能打开可忽略」，避免把正常连接说成坏的。
 */
async function describeEgressFailure(reason) {
  // 这里不再带「出口检测失败：」前缀：界面警告条自己有标题、状态行也有前缀，
  // 三处都拼一次就是「出口检测未通过: 出口检测失败：…」。返回值只描述原因。
  const parts = [reason];
  const nodeName = state.selected;
  let nodeDelay = null;
  if (nodeName !== '' && runtime.apiPort !== null && runtime.secret !== null) {
    try {
      nodeDelay = await delayFor(nodeName);
    } catch {
      nodeDelay = null;
    }
  }
  const ipv6Literal = activeNodes().filter((node) => isIpv6LiteralServer(node.server));
  if (nodeName !== '' && nodeDelay === null) {
    parts.push(`所选节点「${nodeName}」也未通过内核延迟测试，可能不可用或网络不通`);
    if (state.ipv6 !== true && ipv6Literal.length > 0) {
      parts.push(`当前有 ${ipv6Literal.length} 个 IPv6 字面量节点，需要开启 IPv6 才可能连上（设置页可开启）`);
    }
  } else {
    // 节点级延迟测试通过，说明节点本身能连。出口请求仍失败通常是检测服务被
    // 此网络拦截；不能再让用户「点测试出口复核」—— 那是同一条检测路径，
    // 服务被拦时它必然也失败，属于循环建议。
    parts.push('若网页与模型请求仍能正常使用，说明是本机到出口检测服务的网络被拦截，可忽略本提示');
  }
  return parts.join('；');
}

/**
 * 走代理取一次出口 IP。返回结果而不是抛错，供「测试出口」与后台探测共用。
 *
 * @returns {Promise<{ok:true, ip:string, latencyMs:number} | {ok:false, error:string}>}
 */
async function runEgressCheck() {
  const started = Date.now();
  let lastError = '';
  for (const url of EGRESS_URLS) {
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': 'dsh-tunnel/1.0', accept: 'application/json,text/plain' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        continue;
      }
      const text = (await response.text()).trim();
      let ip = text.slice(0, 80);
      if (text.startsWith('{')) {
        try {
          const data = JSON.parse(text);
          if (data !== null && typeof data === 'object' && typeof data.ip === 'string') ip = data.ip;
        } catch {
          // 保留原始文本，作为尽力而为的返回结果。
        }
      }
      if (ip === '') {
        lastError = 'empty response';
        continue;
      }
      return { ok: true, ip, latencyMs: Date.now() - started };
    } catch (error) {
      lastError = errorMessage(error);
    }
  }
  return { ok: false, error: lastError || '没有可用的出口检测服务' };
}

async function testEgress(instanceEpoch = stateEpoch) {
  assertInstanceCurrent(instanceEpoch);
  if (!runtime.connected) throw new Error('请先连接后再测试出口');
  // 手动测速与后台探测只保留最后发起的那一次结论。
  const epoch = ++runtime.egressEpoch;
  const result = await runEgressCheck();
  assertInstanceCurrent(instanceEpoch);
  const current = runtime.connected === true && epoch === runtime.egressEpoch;
  if (!current) throw cancelledError('连接已断开或探测已被新的检测取代，本次出口测试已作废');
  if (!result.ok) {
    // 手动测试失败后，本连接此前的出口 IP 结论就不再成立；不清掉会同时
    // 显示「出口异常」和旧的出口 IP（外部核对项 C2）。
    runtime.exitIp = null;
    // 手动测试与后台探测共用同一套诊断：一次网络抖动不该把「检测服务被拦 /
    // IPv6 未启用」这种可执行结论替换成裸 `fetch failed`，而且之后不会再
    // 有探测来纠正它（egressChecking 只在连接建立时触发一次）。
    const message = await describeEgressFailure(result.error);
    assertInstanceCurrent(instanceEpoch);
    if (runtime.connected !== true || epoch !== runtime.egressEpoch) {
      throw cancelledError('连接已断开或探测已被新的检测取代，本次出口测试已作废');
    }
    runtime.egress = { status: 'failed', message, latencyMs: null };
    throw new Error(`出口测试失败：${result.error}`);
  }
  runtime.exitIp = result.ip;
  runtime.egress = { status: 'ok', message: null, latencyMs: result.latencyMs };
  return { ip: result.ip, latencyMs: result.latencyMs, state: publicState() };
}

/**
 * 无论规则集怎么写，都绝不能进入隧道的 hosts。
 *
 * mihomo 里的 DIRECT 规则仍会把连接送进内核：
 * 请求在回环端口上被接受，内核自己去拨目标
 * 地址。这对延迟来说没什么问题，但它把这些请求都交给了
 * 一个同时承载海外出口节点流量的进程 —— 而且至少
 * 有一个本地服务会拒绝经由它到达的请求（WorkBuddy
 * bridge 只在隧道连接时返回 502 传输失败，
 * 而同样的 URL 直接请求却正常）。
 *
 * NO_PROXY 是唯一能让请求完全绕开内核的机制，
 * 所以这里列出了重要的国内服务，由宿主进程
 * 自己发起请求。
 *
 * 环境变量里已有的值会追加而不是替换：已经固定了
 * 自己绕过列表的部署能保留原有配置。
 */
const DEFAULT_NO_PROXY = [
  'localhost',
  '127.0.0.1',
  '::1',
  // WorkBuddy bridge 的上游（腾讯）。属于国内服务，目前经内核
  // 访问时会出问题 —— 见上面的注释。
  //
  // 这些是精确主机名，不是通配后缀。NO_PROXY 里带前导点的
  // 项会匹配整个域名（".tencent.com" 会绕过所有腾讯主机，
  // 包括用户可能希望走隧道的那些）。该 bridge 只
  // 与这三个主机通信，所以精确列出它们能让绕过范围保持最小。
  'copilot.tencent.com',
  'www.codebuddy.cn',
  'www.workbuddy.ai',
];

/** 代理安装前复核：实例未重载/卸载，且这次连接尝试没有被新的断开取代。 */
function assertProxyInstallCurrent(token, instanceEpoch) {
  assertInstanceCurrent(instanceEpoch);
  if (token?.stopEpoch !== undefined && token.stopEpoch !== runtime.userDisconnectEpoch) {
    throw cancelledError();
  }
}

/** 安装期间连接已作废：释放刚拿到的代理句柄，再把作废原因抛给上层。 */
async function discardInstalledProxy(dispose, token, error) {
  await disposeProxyWithinTimeout(dispose, token);
  throw error;
}

async function installProxy(port, token) {
  // 整个 install 都排进 proxyChain：前一个连接/旧实例的 dispose 必须完成后
  // 才能安装新代理，否则旧 dispose 会把新 env 恢复回 unset（PR15-02）。
  return enqueueProxyTask(async () => {
    const instanceEpoch = token?.epoch;
    assertProxyInstallCurrent(token, instanceEpoch);
    const module = await loadHttpProxy();
    // 加载模块的 await 期间可能已重载/断开：此时连环境变量都不要碰。
    assertProxyInstallCurrent(token, instanceEpoch);
    const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
    const values = new Map([
      ['http_proxy', `http://127.0.0.1:${port}`],
      ['https_proxy', `http://127.0.0.1:${port}`],
    ]);
    // 始终设置 no_proxy：把上面这些主机留在内核路径中，
    // 正是让它们出问题的原因。环境变量里的值会并入，而不是被替换。
    const bypass = existingNoProxy === ''
      ? DEFAULT_NO_PROXY
      : [...DEFAULT_NO_PROXY, ...existingNoProxy.split(',').map((item) => item.trim()).filter(Boolean)];
    values.set('no_proxy', bypass.join(','));
    const env = {
      get(name) {
        const value = values.get(name);
        return value === undefined ? undefined : { value };
      },
    };
    // 上一轮 cleanup 还没轮到（F1 的跨实例窗口）时，当前 env 仍是旧端口；
    // 新连接要继承真正的“连接前基线”，否则它断开时宿主只恢复旧端口。
    const previousOwner = proxyOwner !== null && proxyOwner !== token ? proxyOwner : null;
    const envBeforeInstall = snapshotProxyEnvironment();
    const dispose = await module.installProxyFromEnvironment(env, (message) => {
      logWarn(message);
    });
    const envAfterInstall = snapshotProxyEnvironment();
    if (token !== null && typeof token === 'object') {
      // 超时/迟到/正常完成时都按这份快照把 env 拉回当前实例应有的值（不保存凭据）。
      const baseline = previousOwner?.proxyEnv?.before;
      token.proxyEnv = {
        before: baseline !== null && typeof baseline === 'object' ? baseline : envBeforeInstall,
        after: envAfterInstall,
      };
    }
    if (runtime.disposed === true) {
      // shutdown 落在宿主 install 的 await 期间：还没写回 runtime 的代理句柄必须在这里
      // 立刻清掉，否则 connect 的取消分支只会 teardown 已摘空的 runtime，留下孤儿 env。
      await discardInstalledProxy(dispose, token, cancelledError('插件已卸载'));
    }
    // install 的 await 期间可能已重载/断开：在同一个串行任务里立即撤销，
    // 不能让旧 dispose 留给后续与下一连接的 install 竞争（PR15-02 场景 B）。
    if (instanceEpoch !== stateEpoch) {
      await discardInstalledProxy(dispose, token, new Error('插件已重新加载，本次连接已作废'));
    }
    if (token?.stopEpoch !== undefined && token.stopEpoch !== runtime.userDisconnectEpoch) {
      await discardInstalledProxy(dispose, token, cancelledError());
    }
    proxyOwner = token;
    return dispose;
  });
}

async function loadHttpProxy() {
  if (httpProxyPromise !== undefined) return httpProxyPromise;
  httpProxyPromise = (async () => {
    const candidates = [];
    const entry = process.argv[1];
    if (typeof entry === 'string' && entry !== '') {
      const root = path.resolve(path.dirname(entry), '..');
      candidates.push(path.join(root, 'node_modules', '@deepseek-ai', 'dsh-http-proxy', 'lib', 'index.js'));
      try {
        candidates.push(createRequire(entry).resolve('@deepseek-ai/dsh-http-proxy'));
      } catch {
        // 全局安装的目录布局不一样；继续尝试剩下的候选路径。
      }
    }
    try {
      candidates.push(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-http-proxy')));
    } catch {
      // 不是作为本 bundle 的直接依赖安装的。
    }

    const seen = new Set();
    for (const candidate of candidates) {
      if (seen.has(candidate) || !existsSync(candidate)) continue;
      seen.add(candidate);
      try {
        const module = await import(pathToFileURL(candidate).href);
        if (typeof module.installProxyFromEnvironment === 'function') return module;
      } catch {
        // 尝试下一个候选。
      }
    }
    throw new Error('无法加载 DSH 的 http-proxy 模块，外网路由未启用');
  })().catch((error) => {
    httpProxyPromise = undefined;
    throw error;
  });
  return httpProxyPromise;
}

async function shutdown(ownerEpoch = stateEpoch) {
  // 旧实例迟到的 disposer 不能卸载已经接替它的新实例（F4）：ownerEpoch 在
  // ctx.effect 注册时固化，不随 apply 重置。无参调用明确作用于当前实例。
  if (ownerEpoch !== stateEpoch) return;
  if (shutdownPromise !== undefined) return shutdownPromise;
  const epoch = ownerEpoch;
  shutdownPromise = (async () => {
    runtime.disposed = true;
    abortQuietly(subscribeAbort);
    if (autoConnectTimer !== null) {
      clearTimeout(autoConnectTimer);
      autoConnectTimer = null;
    }
    await teardownRuntime();
    // teardown 的 await 期间可能已经热重载；旧实例的卸载收尾绝不能改写新实例。
    if (epoch === stateEpoch) {
      runtime.connected = false;
      runtime.lastError = null;
      setPhase('idle');
    }
  })();
  return shutdownPromise;
}

function setPhase(phase) {
  runtime.phase = phase;
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.byteLength;
      if (size > maxBytes) {
        fail(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', fail);
  });
}

/**
 * 以硬性字节上限读取响应体。
 *
 * 接收固定请求产生的 `IncomingMessage`（Node 可读流，不是
 * WHATWG `Response`），因此通过 `for await` 读取，并在超过上限时
 * 立刻销毁套接字 —— 把超大响应体的剩余部分留在连接上
 * 只会让连接白白保持存活。
 */
async function readCapped(stream, maxBytes, label, timeoutMs = BODY_READ_TIMEOUT_MS, signal = undefined) {
  const length = Number(stream.headers['content-length'] ?? '');
  if (Number.isFinite(length) && length > maxBytes) {
    throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
  }
  const chunks = [];
  let size = 0;
  // 服务器可以发完响应头后停住不动，让 `for await` 永远阻塞。
  // API 队列是串行的，一次停滞的读取就会卡住之后所有
  // 操作，直到宿主重启 —— 所以截止时间必须在这里强制执行，
  // 作用在读取本身，而不是拨号阶段。
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stream.destroy();
  }, timeoutMs);
  timer.unref?.();
  const onAbort = () => {
    aborted = true;
    stream.destroy();
  };
  if (signal !== undefined && signal !== null) {
    if (signal.aborted === true) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timeoutError = () => new Error(`${label}读取超时（${Math.round(timeoutMs / 1000)} 秒未收到完整内容）`);
  try {
    for await (const value of stream) {
      size += value.byteLength;
      if (size > maxBytes) {
        stream.destroy();
        throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (timedOut) throw timeoutError();
    if (aborted || signal?.aborted === true) throw cancelledError();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  if (timedOut) throw timeoutError();
  const contentType = String(stream.headers['content-type'] ?? '');
  const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  let decoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder();
  }
  return decoder.decode(Buffer.concat(chunks));
}

/** 最迟在 `ms` 后 resolve，这样卡住的清理流程不会阻塞关闭。 */
function withTimeout(promise, ms) {
  let timer = null;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => null), expiry]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return `${message}${cause}`;
}
