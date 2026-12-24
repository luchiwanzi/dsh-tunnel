/**
 * 订阅 URL 的 IP / 主机名安全检查（SSRF 防护）。
 *
 * 这里拦截的网段与生成的 mihomo 配置里的 DIRECT 规则保持一致，
 * 确保订阅 URL 永远不会指向本机、私有网络、
 * 链路本地地址或云元数据端点。主机名会在 DNS
 * 解析之后再次检查，以抵抗重绑定攻击。
 */

/**
 * 被拦截的 IPv4 网段，CIDR 形式。
 *
 * 这里只放 IPv4：{@link isBlockedIpv4} 会把它们与解析后的 32 位
 * 整数匹配，如果把 IPv6 条目放在这里永远不会被读取 —— IPv6 规则在
 * {@link isBlockedIpv6} 里以位测试的形式表达，因为那些规则
 * 写成位测试比写成字符串前缀匹配更易读、也更不容易写错。
 * 把两族地址分开放在两个列表里，正是为了防止其中一个
 * 悄悄变成不起作用的配置。
 */
export const BLOCKED_CIDRS = [
  '127.0.0.0/8', // 回环
  '0.0.0.0/8', // 本网络（"this network"）
  '10.0.0.0/8', // 私有
  '172.16.0.0/12', // 私有
  '192.168.0.0/16', // 私有
  '169.254.0.0/16', // 链路本地 / 云元数据
  '100.64.0.0/10', // 运营商级 NAT
  '192.0.0.0/24', // IETF 协议分配
  '192.0.2.0/24', // TEST-NET-1 文档段
  '192.88.99.0/24', // 6to4 中继（已废弃）
  '198.18.0.0/15', // 基准测试段：Clash/TUN 虚拟网卡常用，真实可路由
  '198.51.100.0/24', // TEST-NET-2 文档段
  '203.0.113.0/24', // TEST-NET-3 文档段
  '224.0.0.0/4', // 组播
  '240.0.0.0/4', // 保留 + 广播
];

/**
 * 被拦截的 IPv6 网段，CIDR 形式，写在这里供读者查阅。
 *
 * {@link isBlockedIpv6} 用位测试实现这些规则，并不会读取这个
 * 列表，所以**这个数组只是描述性的，不会被实际使用**。它仍被导出，
 * 是因为这些规则应该有一个地方能让审查者一眼看全；有测试
 * 把两种表示固定在一起互相校验，确保描述不会
 * 偏离实现。
 */
export const BLOCKED_CIDRS_V6 = [
  '::/128', // 未指定地址（连接它会落到本机）
  '::1/128', // 回环
  'fc00::/7', // 唯一本地地址 ULA
  'fe80::/10', // 链路本地
  '::ffff:0:0/96', // IPv4-mapped，按内嵌的 IPv4 判断
  'ff00::/8', // 组播
  '100::/64', // 仅丢弃地址块（discard-only）
  '2001:db8::/32', // 文档段
  '64:ff9b:1::/48', // 本地 NAT64（RFC 8215）
  '2001::/32', // Teredo 隧道地址
  'fec0::/10', // 已废弃的 site-local
];

// 禁止直接访问的特殊主机名（如云元数据域名）。
export const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'metadata.google.internal']);

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** 严格解析点分十进制 IPv4，非法返回 null。 */
export function parseIpv4(value) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  return m ? ipv4ToInt(value) : null;
}

function ipv6ToBytes(ip) {
  // 归一化点分十进制 IPv4-mapped 形式（如 ::ffff:127.0.0.1），
  // 否则 parseHextets 会因含 '.' 的段返回 null，导致内部地址被放行。
  const mapped = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip.toLowerCase());
  const normalized = mapped !== null
    ? `${mapped[1]}${ipv4ToHextets(mapped[2])}`
    : ip.toLowerCase();
  if (normalized.includes('::')) {
    const [head, tail] = normalized.split('::');
    const headParts = head === '' ? [] : head.split(':').filter(Boolean);
    const tailParts = tail === '' ? [] : tail.split(':').filter(Boolean);
    const zeroCount = 8 - headParts.length - tailParts.length;
    if (zeroCount < 0) return null;
    const parts = [...headParts, ...Array(zeroCount).fill('0'), ...tailParts];
    if (parts.length !== 8) return null;
    return parseHextets(parts);
  }
  const parts = normalized.split(':');
  if (parts.length !== 8) return null;
  return parseHextets(parts);
}

/** 把点分十进制 IPv4 转成两个 hextet（用于 IPv4-mapped 归一化）。 */
function ipv4ToHextets(ip) {
  const int = ipv4ToInt(ip);
  if (int === null) return '';
  const high = (int >>> 16).toString(16);
  const low = (int & 0xffff).toString(16);
  return `${high}:${low}`;
}

// 把 8 个 16 位 hextet 严格解析为数值；任一非法段都返回 null，避免静默丢弃。
function parseHextets(parts) {
  const bytes = new Array(8);
  for (let index = 0; index < 8; index += 1) {
    const segment = parts[index];
    // 严格校验：仅接受 1-4 位十六进制，避免 parseInt 对 "12g"、"1.5" 等部分匹配。
    if (!/^[0-9a-f]{1,4}$/.test(segment)) return null;
    bytes[index] = parseInt(segment, 16);
  }
  return bytes;
}

function cidrContainsIpv4(cidr, ipInt) {
  const [base, prefix] = cidr.split('/');
  const baseInt = ipv4ToInt(base);
  if (baseInt === null || ipInt === null) return false;
  const bits = Number(prefix);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isBlockedIpv4(ip) {
  const int = parseIpv4(ip);
  if (int === null) return false;
  return BLOCKED_CIDRS.some((cidr) => cidr.includes('.') && cidrContainsIpv4(cidr, int));
}

function isBlockedIpv6(ip) {
  const bytes = ipv6ToBytes(ip);
  if (bytes === null || bytes.length !== 8) return false;
  // ::（未指定地址 / ::/128）：全零。不是回环字面量，但连接它等于连本机 ——
  // 在 Linux 上 `connect` 到 :: 会落到回环接口，所以它是一条通往内网的路，
  // 必须和 ::1 同等对待。Windows 上该连接会失败，但不能依赖运行平台。
  if (bytes.every((v) => v === 0)) return true;
  // ::1（回环）
  if (bytes.every((v, i) => (i < 7 ? v === 0 : v === 1))) return true;
  // ::ffff:0:0/96（IPv4-mapped）：后 32 位是 IPv4，交给 IPv4 判断。
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0 && bytes[4] === 0 && bytes[5] === 0xffff) {
    const ipv4 = `${bytes[6] >> 8}.${bytes[6] & 0xff}.${bytes[7] >> 8}.${bytes[7] & 0xff}`;
    return isBlockedIpv4(ipv4);
  }
  // fc00::/7（私有 ULA）：首 hextet 高 7 位为 1111110
  if ((bytes[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10（链路本地）：首 hextet 高 10 位为 1111111010
  if ((bytes[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 组播
  if ((bytes[0] & 0xff00) === 0xff00) return true;
  // 100::/64 discard-only 前缀
  if (bytes[0] === 0x0100 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0) return true;
  // 2001:db8::/32 文档段
  if (bytes[0] === 0x2001 && bytes[1] === 0x0db8) return true;
  // 64:ff9b:1::/48 本地 NAT64：与标准 64:ff9b::/96 同理，后 32 位就是 IPv4，
  // 只是前缀更长（RFC 8215）。只认 /96 会把这条真实通路漏掉。
  // 注：toIpv4 是 embeddedIpv4 内部的局部箭头函数，这里按上面 IPv4-mapped
  // 分支的同一写法内联，避免为一行判定改动无关代码。
  if (bytes[0] === 0x0064 && bytes[1] === 0xff9b && bytes[2] === 0x0001) {
    return isBlockedIpv4(`${bytes[6] >> 8}.${bytes[6] & 0xff}.${bytes[7] >> 8}.${bytes[7] & 0xff}`);
  }
  // 2001::/32 Teredo：末 32 位是客户端 IPv4 的按位取反
  if (bytes[0] === 0x2001 && bytes[1] === 0x0000) {
    const inverted = [(~bytes[6] >> 8) & 0xff, ~bytes[6] & 0xff, (~bytes[7] >> 8) & 0xff, ~bytes[7] & 0xff];
    return isBlockedIpv4(inverted.join('.'));
  }
  // fec0::/10 已废弃的 site-local：现代路由不通，但旧设备仍可能解析
  if ((bytes[0] & 0xffc0) === 0xfec0) return true;
  // 以下三类是「IPv4 地址内嵌在 IPv6 里」的其余写法。它们和 IPv4-mapped 一样
  // 承载一个 IPv4 目标，因此必须按内嵌的 IPv4 判定 —— 否则 ::7f00:1 这类
  // 指向回环的地址会被放行。前两类只有在部署了相应路由时才是通路
  // （NAT64 网关、6to4 中继），但判定不能依赖运行平台的网络配置。
  const embedded = embeddedIpv4(bytes);
  if (embedded !== null) return isBlockedIpv4(embedded);
  return false;
}

/**
 * IPv6 形式中内嵌的 IPv4 地址；不内嵌 IPv4 时返回 `null`。
 *
 * 覆盖的形式及其识别前缀：
 *
 * - `::ffff:0:0/96` —— IPv4-mapped（已由调用方处理）。
 * - `::/96` —— IPv4-compatible，已废弃但仍可解析：`::7f00:1`。
 * - `::ffff:0:0:0/96` —— IPv4 转换形式（IPv4-translated）：`::ffff:0:127.0.0.1`。
 * - `64:ff9b::/96` —— NAT64 知名前缀：`64:ff9b::7f00:1`。
 * - `2002::/16` —— 6to4：IPv4 地址位于第 1-2 个 hextet：`2002:7f00:1::`。
 *
 * 只返回内嵌的 IPv4；它是否**被拦截**由调用方
 * 决定，因此包裹公网 IPv4 的 NAT64 地址仍然可用。
 *
 * @param {number[]} bytes 八个 16 位分组（hextet）。
 * @returns {string | null}
 */
function embeddedIpv4(bytes) {
  const toIpv4 = (high, low) => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  const zeroUntil = (limit) => bytes.slice(0, limit).every((v) => v === 0);

  // ::/96（IPv4-compatible）：前 6 个 hextet 全零。`::` 与 `::1` 已在上面
  // 拦截，这里剩下的必然内嵌一个非零 IPv4。
  if (zeroUntil(6)) return toIpv4(bytes[6], bytes[7]);

  // ::ffff:0:0:0/96（IPv4 转换形式）：::ffff:0:<ipv4>
  if (zeroUntil(4) && bytes[4] === 0xffff && bytes[5] === 0) {
    return toIpv4(bytes[6], bytes[7]);
  }

  // 64:ff9b::/96（NAT64）：前 6 个 hextet 固定为 0064:ff9b:0000:0000:0000:0000
  if (bytes[0] === 0x0064 && bytes[1] === 0xff9b && bytes.slice(2, 6).every((v) => v === 0)) {
    return toIpv4(bytes[6], bytes[7]);
  }

  // 2002::/16（6to4）：IPv4 在 hextet 1-2
  if (bytes[0] === 0x2002) return toIpv4(bytes[1], bytes[2]);

  return null;
}

/** 判断一个 IP 字面量（IPv4 或 IPv6）是否指向被禁止的内部地址。 */
export function isBlockedIp(ip) {
  if (ip.includes(':')) return isBlockedIpv6(ip);
  return isBlockedIpv4(ip);
}

/** 判断主机名是否为禁止直接访问的特殊域名。 */
export function isBlockedHostname(host) {
  return BLOCKED_HOSTS.has(host);
}
