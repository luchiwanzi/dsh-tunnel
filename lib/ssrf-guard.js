/**
 * 订阅 URL 的 SSRF 守卫。
 *
 * 这里有两个至关重要的属性，而且彼此独立：
 *
 * 1. **拒绝什么。** 回环、私有、链路本地、保留、云元数据
 * 地址以及少数特殊主机名。IP 字面量直接判断；
 * 主机名会先解析，然后判断**每一个**应答。
 * 2. **连接什么。** 这个模块返回的地址就是调用方
 * 必须拨号的地址。检查完名字再让 `fetch()` 重新解析一次
 * 根本算不上检查：攻击者控制的记录可以在检查时返回
 * 公网地址，片刻之后再返回回环地址。这就是 DNS
 * 重绑定，唯一真正的防御是保留已验证的地址。
 *
 * `lookup` 接缝的存在是为了让测试能驱动这两半 —— 重绑定攻击
 * 正是那种两次查询之间答案发生变化的 lookup。
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isBlockedHostname, isBlockedIp, parseIpv4 } from './ip.js';

/**
 * 解析订阅 URL 的目标，并在它指向内网时拒绝。
 *
 * @param {URL} url
 * @param {{ lookup?: typeof dnsLookup }} [options]
 * `lookup` 默认为 `node:dns/promises`；测试会注入可控的版本。
 * @returns {Promise<{ address: string, family: number, addresses: { address: string, family: number }[] }>}
 * `address`/`family` 是第一个已验证的目标；`addresses` 是完整
 * 的已验证列表，调用方可以回退到另一个地址，而不必重新
 * 解析这个名字。`addresses` 里的每一项都通过了守卫。
 */
export async function assertSafeTarget(url, options = {}) {
  const lookup = options.lookup ?? dnsLookup;
  // URL 里的凭据在这里拒绝，而不是等到拨号时：这是每个订阅 URL
  // 都会经过的第一站，而 Node 的 fetch 会直接拒绝它们，
  // 所以带凭据的链接永远不可能成功。提前说明
  // 总好过一个没有解释的 401。
  if (url.username !== '' || url.password !== '') {
    throw new Error('订阅地址不能内嵌用户名或密码，请改用不带凭据的链接');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '' || isBlockedHostname(host)) {
    throw new Error('订阅地址指向禁止访问的内部地址');
  }
  // IP 字面量不需要解析，实际被拨号的就是
  // 这个字面量本身。
  if (parseIpv4(host) !== null || host.includes(':')) {
    if (isBlockedIp(host)) throw new Error('订阅地址指向禁止访问的内部地址');
    const family = isIP(host) === 6 ? 6 : 4;
    return { address: host, family, addresses: [{ address: host, family }] };
  }
  // 主机名会被解析，并且每个应答都要判断：只要有一个内网应答，
  // 整个名字就被判为不合格，无论解析器以什么顺序返回它们。
  let addresses;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('订阅地址域名无法解析');
  }
  if (addresses.length === 0) throw new Error('订阅地址域名无法解析');
  if (addresses.some((entry) => isBlockedIp(entry.address))) {
    throw new Error('订阅地址解析到禁止访问的内部地址');
  }
  // 这里的每条记录都已经通过守卫，所以调用方可以按顺序尝试它们。
  const validated = addresses.map((entry) => ({ address: entry.address, family: entry.family }));
  const chosen = validated[0];
  return { address: chosen.address, family: chosen.family, addresses: validated };
}
