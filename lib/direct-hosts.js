/**
 * 直连名单条目的校验与 mihomo 规则生成。
 *
 * 设置页保存名单（index.js 的 sanitizeDirectHosts）和生成配置
 * （lib/mihomo.js 的 userDirectRules）必须接受同一批条目：两处各写一份校验，
 * 一边接受、另一边丢弃时，用户会看到「已保存」但内核里没有对应规则。判定和
 * 规则形状只在这里维护。
 */

import { isIP } from 'node:net';

/**
 * 把一条已 trim、去掉前导点的条目转成 mihomo 的 DIRECT 规则。
 *
 * 形状决定规则类型：
 *   example.com     -> DOMAIN-SUFFIX,example.com,DIRECT
 *   10.20.30.0/24   -> IP-CIDR,10.20.30.0/24,DIRECT,no-resolve
 *   192.168.1.5     -> IP-CIDR,192.168.1.5/32,DIRECT,no-resolve
 *
 * 既不是主机名也不是地址时返回 null。地址判断走 node:net 自带的解析器，而不是
 * 字符类：字符类会把 "abc123"、"cafe1" 当成地址并生成内核拒绝的规则，一条坏
 * 规则会让 mihomo 拒绝整份配置。`1.2.3.4/` 这类空前缀也必须拒绝 —— Number('')
 * 是 0，会被当成 /0 规则放行。
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function directRuleFor(value) {
  if (typeof value !== 'string' || value === '') return null;
  if (value.includes('/')) {
    const [base, prefix] = value.split('/');
    // 只接受纯数字：Number('abc') 是 NaN，但 Number('') 是 0，所以只做整数
    // 检查会把 `1.2.3.4/` 当成 /0 规则放行。
    if (!/^\d{1,3}$/.test(prefix)) return null;
    const bits = Number(prefix);
    const version = isIP(base);
    // /0 等于“全部直连”，比错字更危险：它不报错，界面也看不出来。
    if (bits === 0) return null;
    if (version === 4 && bits <= 32) return `IP-CIDR,${base}/${bits},DIRECT,no-resolve`;
    if (version === 6 && bits <= 128) return `IP-CIDR,${base}/${bits},DIRECT,no-resolve`;
    return null;
  }
  const version = isIP(value);
  if (version === 4) return `IP-CIDR,${value}/32,DIRECT,no-resolve`;
  if (version === 6) return `IP-CIDR,${value}/128,DIRECT,no-resolve`;
  // 不是合法地址的点分记号（"999.1.1.1"）同样也不是主机名，不管它看起来多像。
  if (/^[\d.]+$/.test(value)) return null;
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(value)) return `DOMAIN-SUFFIX,${value},DIRECT`;
  return null;
}

/** 当 `value` 是合法的主机名、IP 字面量或 CIDR 网段时返回 true。 */
export function isDirectEntry(value) {
  return directRuleFor(value) !== null;
}
