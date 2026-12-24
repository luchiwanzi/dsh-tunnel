/**
 * 订阅拉取的重定向策略。
 *
 * 订阅 URL 由调用方手动跟随，而不是交给 HTTP 客户端，因为
 * 每一跳都必须针对 SSRF 守卫重新验证。这使循环本身
 * 与安全相关，所以规则放在这个模块里，便于
 * 脱离网络进行测试：
 *
 * - **跳数上限。** 重定向链是有界的；没有上限，恶意服务器
 * 可以一次一跳地把拉取永远拖住。
 * - **协议规则。** 只允许 `http:` 和 `https:`。跟随重定向到
 * `file:`、`data:` 或 `ftp:` 会把订阅链接变成任意的
 * 本地文件读取或协议访问 —— 守卫只针对 http 目标做判断。
 * - **循环检测。** 回到已经访问过的 URL 的链就是循环；
 * 在这里停下比耗尽跳数预算更省、也更清晰。
 * - **降级。** https → http 会悄悄剥掉用户依赖的传输层保护，
 * 所以会被拒绝，而不是跟随。
 */

/** 重定向链被拒绝前的最大跳数。 */
export const MAX_REDIRECT_HOPS = 5;

/** 订阅重定向可以指向的协议。 */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 决定如何处理一次重定向。
 *
 * @param {URL} current   刚刚以重定向作答的 URL。
 * @param {string | undefined} location  原始 `Location` 响应头。
 * @param {Set<string>} visited  已拉取过的规范化 URL（会被修改）。
 * @param {number} hop    目前已跟随的重定向数。
 * @returns {{ action: 'follow', url: URL } | { action: 'stop', reason: string }}
 * `stop` 表示“把当前响应原样返回给调用方”；reason 只用于
 * 诊断，永远不会原样呈现给用户。
 */
export function resolveRedirect(current, location, visited, hop) {
  if (typeof location !== 'string' || location.trim() === '') {
    return { action: 'stop', reason: 'missing-location' };
  }
  if (hop >= MAX_REDIRECT_HOPS) {
    return { action: 'stop', reason: 'too-many-hops' };
  }
  let next;
  try {
    next = new URL(location, current);
  } catch {
    return { action: 'stop', reason: 'invalid-location' };
  }
  if (!ALLOWED_PROTOCOLS.has(next.protocol)) {
    return { action: 'stop', reason: `protocol-not-allowed:${next.protocol}` };
  }
  // 降级到明文会丢掉用户原本拥有的保护。
  if (current.protocol === 'https:' && next.protocol === 'http:') {
    return { action: 'stop', reason: 'downgrade-refused' };
  }
  // 片段（fragment）永远不会到达服务器，因此它不能让同一个 URL 变成两个
  // “不同”的循环检测键。
  const key = normalizeForVisit(next);
  if (visited.has(key)) return { action: 'stop', reason: 'redirect-loop' };
  visited.add(key);
  return { action: 'follow', url: next };
}

/**
 * 用于循环检测的比较键。
 *
 * 把主机名小写、去掉默认端口、清除片段 —— 这三处
 * 差异不改变服务器收到的请求，却会让一个
 * 循环藏在表面的变化后面。
 *
 * @param {URL} url
 * @returns {string}
 */
export function normalizeForVisit(url) {
  const copy = new URL(url.href);
  copy.hash = '';
  copy.hostname = copy.hostname.toLowerCase();
  const isDefaultPort =
    (copy.protocol === 'http:' && copy.port === '80') ||
    (copy.protocol === 'https:' && copy.port === '443');
  if (isDefaultPort) copy.port = '';
  return copy.href;
}
