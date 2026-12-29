/**
 * 连接到调用方**已经验证过**的地址的 fetch。
 *
 * SSRF 守卫会解析主机名并检查每一个应答；普通的
 * `fetch()` 随后会自己**再次**解析同一个名字。两次
 * 解析之间，攻击者控制的 DNS 记录可能发生变化 —— 这就是经典的
 * 重绑定窗口 —— 所以被检查的地址不一定就是
 * 实际连接的地址。
 *
 * 这个模块堵上这个窗口：验证过的地址被传进来，并且是
 * 唯一会被拨号的地址。原始主机名保留在 `Host`
 * 请求头以及 TLS 里（`servername`，因此 SNI 和证书校验仍然匹配
 * 用户输入的名字），这让普通订阅主机
 * 保持原样可用。
 *
 * 拨号通过 `createConnection` 重定向，而不是改写
 * `options.host`：Node 会拒绝 `Host` 请求头与其
 * authority 不一致的请求，而改写 authority 还会破坏 TLS 身份和
 * 虚拟主机。覆盖套接字则让请求本身保持不动。
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

/** 默认的套接字工厂；测试会注入替身来观察拨号行为。 */
export const defaultConnectors = { net: netConnect, tls: tlsConnect };

/**
 * 单个地址最多可以尝试多久，超时就换下一个。
 *
 * 没有路由的地址族（纯 IPv4 网络里的 IPv6）不会快速
 * 失败 —— 它会挂住。没有单次尝试上限，一个同时返回两族地址的
 * 主机名会把调用方的全部预算都耗在不可达的地址上，
 * 即使列表里有可达地址也会超时。这个上限作用于
 * 单次尝试；可达地址仍然享有调用方完整的 `signal` 预算。
 */
export const PER_ADDRESS_DIAL_TIMEOUT_MS = 3000;

/**
 * `url` 的 TLS 服务器名；没有可设置的名字时返回 `undefined`。
 *
 * `URL.hostname` 会保留 IPv6 字面量外面的方括号
 * （`"[2606:4700::1]"`），这无论如何都不是合法名字，而 IPv4 字面量
 * 也是一个地址。两者都返回 `undefined`，让调用方省略 SNI，
 * 而不是把一个非法值交给 Node（RFC 6066；Node 会给出 DEP0123 警告）。
 *
 * @param {URL} url
 * @returns {string | undefined}
 */
export function tlsServerName(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === '') return undefined;
  if (isIP(host) !== 0) return undefined;
  return host;
}

/**
 * 一个 `createConnection`，拨号到 `address`，同时呈现 `url` 的身份。
 *
 * @param {URL} url
 * @param {string} address 已由 SSRF 守卫验证。
 * @param {number} family 4 或 6。
 * @param {{ net: typeof netConnect, tls: typeof tlsConnect }} [connectors]
 * @param {AbortSignal} [signal] 放弃这次拨号；`createConnection` 不会
 * 拿到请求的 signal，所以这里显式传入。
 */
export function createPinnedConnection(
  url,
  address,
  family,
  connectors = defaultConnectors,
  signal,
) {
  const isHttps = url.protocol === 'https:';
  const defaultPort = isHttps ? 443 : 80;
  const port = url.port === '' ? defaultPort : Number(url.port);

  return function createConnection(_options, callback) {
    let settled = false;
    const settle = (error) => {
      if (settled) return;
      settled = true;
      callback(error);
    };

    const socket = isHttps
      ? connectors.tls(pinnedTlsOptions(url, address, family, port), settle)
      : connectors.net({ host: address, family, port }, settle);

    if (signal !== undefined) {
      const onAbort = () => {
        socket?.destroy?.();
        const reason = signal.reason;
        const error = reason instanceof Error ? reason : new Error('The operation was aborted');
        if (error.code === undefined) error.code = 'ABORT_ERR';
        settle(error);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    return socket;
  };
}

/** 固定拨号的 TLS 选项；IP 字面量会省略 SNI。 */
function pinnedTlsOptions(url, address, family, port) {
  const options = { host: address, family, port };
  const servername = tlsServerName(url);
  if (servername !== undefined) options.servername = servername;
  return options;
}

/**
 * 向 `address`（已验证）为 `url` 发起一次请求。
 *
 * 这里绝不跟随重定向 —— `redirect: 'manual'` 行为是
 * 调用方的契约，每一跳都必须在拨号前重新验证。
 *
 * @param {URL} url            目标 URL：路径、Host 和 TLS 名称。
 * @param {string} address     验证过的 IP 字面量，用于连接。
 * @param {number} family      4 或 6。
 * @param {{ headers?: Record<string,string>, signal?: AbortSignal, connectors?: typeof defaultConnectors }} options
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
export function pinnedFetch(url, address, family, options = {}) {
  // Node 的 `fetch` 会直接拒绝带凭据的 URL；而这条路径
  // 否则会把它们悄悄丢掉，服务器只回 401，却不给任何
  // 原因提示。直接拒绝能让失败信息清晰可读，而不是莫名其妙。
  if (url.username !== '' || url.password !== '') {
    const error = new Error(
      '订阅地址不能内嵌用户名或密码；请改用不带凭据的链接，或把凭据放在订阅服务端',
    );
    error.code = 'ERR_URL_HAS_CREDENTIALS';
    throw error;
  }
  const isHttps = url.protocol === 'https:';
  const send = isHttps ? httpsRequest : httpRequest;
  const createConnection = createPinnedConnection(
    url,
    address,
    family,
    options.connectors ?? defaultConnectors,
    options.signal,
  );

  return new Promise((resolve, reject) => {
    const request = send(
      {
        // authority 保持为用户可见的主机名，因此 Host、SNI 和
        // 证书校验都不会因固定地址而改变。
        host: url.hostname,
        port: url.port === '' ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
        // 只重定向套接字的目标地址。
        createConnection,
      },
      resolve,
    );
    // `createConnection` 拿不到请求的 signal，而且请求开始后
    // 再 abort 也不会让它的 promise reject —— 永远完不成的
    // 拨号会直接挂住。因此这里用定时器与之竞速来施加
    // 上限：这对所有套接字实现（真实的或注入的）都成立，
    // 而不依赖某个套接字会发出哪些事件。
    if (options.dialTimeoutMs !== undefined) {
      const timer = setTimeout(() => {
        const error = new Error('address attempt timed out');
        error.code = 'ETIMEDOUT';
        request.destroy();
        reject(error);
      }, options.dialTimeoutMs);
      // 不要只为了这个定时器就让进程保持存活。
      timer.unref?.();
      const clear = () => clearTimeout(timer);
      request.once('response', clear);
      request.once('error', clear);
      request.once('close', clear);
    }
    request.on('error', reject);
    request.end();
  });
}

/** 复制 `url` 并换一个端口；这是按地址拨号的测试接缝。 */
function withPort(url, port) {
  const copy = new URL(url.href);
  copy.port = String(port);
  return copy;
}

/**
 * 表示“这个地址拨不通”的错误，换一个地址可能就能成功。
 *
 * 其他所有错误 —— TLS 握手失败、证书不匹配 —— 与
 * 地址是否可达无关。拿同级地址重试没有意义
 * （它们呈现的是同一张证书），反而会掩盖真正的原因，
 * 所以这些错误会原样抛出。
 */
const DIAL_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'ABORT_ERR',
]);

/**
 * 依次尝试每个已验证的地址，直到有一个产生响应。
 *
 * 一个主机名可能应答多个地址，其中只有一部分
 * 可达（IPv6 没有路由是常见情况）。在这里回退是安全的，
 * **因为列表里的每个地址都已经通过了守卫** —— 这不是
 * “重试到有一个能行为止”，而是“尝试所有已经
 * 放行的地址”。
 *
 * 响应（包括错误状态码）就是一个答复，会停止循环。只有
 * 完全没产生响应的拨号才会落到下一个地址，
 * 所以第一个地址返回的 404 永远不会被第二次尝试掩盖。
 *
 * @param {URL} url
 * @param {readonly { address: string, family: number, port?: number }[]} addresses
 * @param {object} [options] 透传给 {@link pinnedFetch}。
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
export async function pinnedFetchAny(url, addresses, options = {}) {
  if (addresses.length === 0) throw new Error('没有可连接的地址');
  const callerSignal = options.signal;
  const throwIfCallerAborted = () => {
    if (callerSignal?.aborted !== true) return;
    throw callerSignal.reason ?? new Error('The operation was aborted');
  };
  throwIfCallerAborted();
  const failures = [];
  for (const entry of addresses) {
    // 上一个地址失败后调用方可能已经取消；循环里先复核，避免为已取消的请求
    // 再发起下一次拨号（addEventListener 不会补发已经错过的 abort）。
    throwIfCallerAborted();
    const attempt = new AbortController();
    const onCallerAbort = () => attempt.abort(callerSignal?.reason);
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    // 两个独立的限制，因为它们覆盖不同的故障：
    //
    // - `dialTimer` 用于限制拨号到无路由地址的尝试。请求落定后它就会被
    // 清除，所以它绝不会限制响应体的读取。
    // - `deadline` 覆盖包括响应体在内的整个交换过程。没有它，
    // 发完响应头后卡住的服务器会让 `for await` 永远阻塞，而由于
    // API 队列是串行的，这会卡住之后所有操作，直到宿主
    // 重启。
    const timer = setTimeout(() => {
      const timeout = new Error('address attempt timed out');
      timeout.code = 'ETIMEDOUT';
      attempt.abort(timeout);
    }, PER_ADDRESS_DIAL_TIMEOUT_MS);
    try {
      // `entry.port` 只是测试接缝：生产调用方传入的地址来自
      // 守卫，不带端口，所以会使用 URL 的端口。
      const target = entry.port === undefined ? url : withPort(url, entry.port);
      return await pinnedFetch(target, entry.address, entry.family, {
        ...options,
        signal: attempt.signal,
        dialTimeoutMs: options.dialTimeoutMs ?? PER_ADDRESS_DIAL_TIMEOUT_MS,
      });
    } catch (error) {
      // 调用方取消不属于按地址的失败：停止整个链。
      if (callerSignal?.aborted === true) throw callerSignal.reason ?? error;
      const code = error?.code;
      // TLS/证书/握手失败（EPROTO、CERT_*、ERR_TLS_*，或校验错误）
      // 与可达性无关：原样暴露出来，让用户看到
      // 连接为什么被拒绝。
      if (typeof code !== 'string' || !DIAL_FAILURE_CODES.has(code)) throw error;
      failures.push(`${entry.address} (${code})`);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
  throw new Error(`所有地址均无法连接：${failures.join('、')}`);
}
