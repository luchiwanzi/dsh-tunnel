/**
 * 仅支持 IPv6 的代理服务器的节点地址解析。
 *
 * 生成的 mihomo 配置固定了 `ipv6: false`，这会让内核
 * 拒绝解析只发布 AAAA 记录的代理服务器，并以
 * "dns resolve failed: couldn't find ip" 失败。裸 URI 订阅没有
 * 办法表达 host 覆盖，所以一个只能通过 IPv6 到达的服务器
 * 永远连不上。
 *
 * 这个模块会为每个代理服务器解析一次，并通过生成的 `hosts` 映射
 * 固定 IPv6 结果，内核会在任何 DNS 查询之前优先使用它。
 * 因此内核在普通流量上继续保持 `ipv6: false`，只会对
 * 代理服务器本身拨号到字面量地址。
 *
 * 已经是 IPv6 字面量的服务器不在这里处理 —— 没有
 * 东西需要解析，而且内核也不会对字面量查询 `hosts`。这些
 * 节点需要设置页里的 `ipv6` 开关，那是用户的决定，
 * 因为它同时会为普通流量启用 AAAA。
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isBlockedIp } from './ip.js';

/** 每次连接尝试要解析的服务器数量；订阅可能携带数百个。 */
const MAX_RESOLVED_SERVERS = 40;
/** 并行查询；让连接步骤保持快速，同时不压垮解析器。 */
const LOOKUP_CONCURRENCY = 4;
const LOOKUP_TIMEOUT_MS = 4_000;
/** `describePinned()` 在单条日志里最多打印多少个服务器名称。 */
const MAX_NAMED_IN_NOTE = 8;

function isIpLiteral(value) {
  // 使用平台自带的 IP 分类器，这样 `host:8080` 或
  // `foo:bar`（只是含冒号）不会被误认为 IPv6 而
  // 跳过。只有真正的 IPv4/IPv6 字面量才豁免 DNS 解析。
  // 带方括号的 IPv6（`[::1]`）也是字面量：`isIP` 不接受方括号，所以
  // 先剥掉它们，否则地址会被白白送去 DNS 查询。
  return typeof value === 'string' && isIP(value.replace(/^\[|\]$/g, '')) !== 0;
}

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * 去掉 IPv6 区域标识符，例如 `fe80::1%eth0` -> `fe80::1`。
 *
 * `isBlockedIp()` 会严格解析 hextet，所以区域后缀会让它报告
 * “未被拦截”。先去掉区域才能让链路本地检查继续有效。
 */
function withoutZone(address) {
  const index = address.indexOf('%');
  return index === -1 ? address : address.slice(0, index);
}

/** 真正的 IPv6 字面量返回 true。容忍区域标识符。 */
function isIpv6Address(address) {
  return typeof address === 'string' && isIP(withoutZone(address)) === 6;
}

/** 地址可安全固定时返回 true：真正的 IPv6，且不是回环、私有或链路本地地址。 */
function isPinnable(address) {
  if (!isIpv6Address(address)) return false;
  return !isBlockedIp(withoutZone(address));
}

/** 把解析出的地址字符串整理成可用作 hosts 值的形式。 */
function normalizeAddress(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 默认解析器：返回主机的所有地址，并限制等待时间。 */
async function defaultResolve(host) {
  let timer;
  try {
    return await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 返回 `existingHosts` 的副本，并为每个只解析出 IPv6 的
 * 代理服务器补充一条 IPv6 固定记录。IP 字面量、已经固定
 * 过的服务器，或者发布了任何 IPv4 地址的服务器都保持不变，
 * 让内核继续走正常的解析路径。
 *
 * @param {Array<Record<string, unknown>>} nodes
 * @param {Record<string, string>} existingHosts
 * @param {{resolve?: (host: string) => Promise<Array<{address: string}>|null>}} [options]
 * @returns {Promise<{hosts: Record<string, string>, pinned: Array<{server: string, address: string}>}>}
 */
export async function pinIpv6OnlyServers(nodes, existingHosts = {}, options = {}) {
  const resolve = typeof options.resolve === 'function' ? options.resolve : defaultResolve;
  const hosts = { ...existingHosts };
  const pinned = [];
  const seen = new Set();
  const queue = [];

  for (const node of Array.isArray(nodes) ? nodes : []) {
    const server = typeof node?.server === 'string' ? node.server.trim() : '';
    if (server === '__proto__') continue;
    if (server === '' || isIpLiteral(server)) continue;
    if (hasOwn(hosts, server) || seen.has(server)) continue;
    seen.add(server);
    queue.push(server);
    if (queue.length >= MAX_RESOLVED_SERVERS) break;
  }

  let cursor = 0;
  const workerCount = Math.min(LOOKUP_CONCURRENCY, queue.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < queue.length) {
      const server = queue[cursor];
      cursor += 1;
      const addresses = await resolve(server);
      if (!Array.isArray(addresses) || addresses.length === 0) continue;
      const resolved = addresses
        .map((entry) => normalizeAddress(entry?.address))
        .filter((address) => address !== null);
      // 只有真正的 IPv4 应答才表示内核能自己解析这个服务器。
      // 检查 IPv4 而不是检查“不是 IPv6”，可以避免把无法解析的
      // 应答误判为可用的 IPv4 路由并丢弃整条记录，
      // 那会白白丢掉一个合法的纯 IPv6 服务器。
      if (resolved.some((address) => isIP(withoutZone(address)) === 4)) continue;
      // 绝不固定回指本机或私有网段的地址：
      // 这个应答来自 DNS，而不是来自订阅，所以被投毒的
      // 解析器绝不能把内核引向 ::1。
      const ipv6 = resolved.find((address) => isPinnable(address));
      if (ipv6 === undefined) continue;
      hosts[server] = ipv6;
      pinned.push({ server, address: ipv6 });
    }
  });
  await Promise.all(workers);

  return { hosts, pinned };
}

/** 附加到订阅警告后面的人类可读说明。 */
export function describePinned(pinned) {
  if (!Array.isArray(pinned) || pinned.length === 0) return '';
  const servers = pinned
    .map((entry) => entry?.server)
    .filter((server) => typeof server === 'string' && server !== '');
  const names = servers.slice(0, MAX_NAMED_IN_NOTE).join('、');
  const suffix = servers.length > MAX_NAMED_IN_NOTE
    ? ' 等 ' + servers.length + ' 个节点'
    : '';
  return '已为 ' + pinned.length + ' 个纯 IPv6 节点固定解析地址（' + names + suffix + '）';
}
