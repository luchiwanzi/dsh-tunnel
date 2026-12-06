/**
 * VLESS Encryption（Xray 25.9+）的形状校验。
 *
 * 内核解析 `proxies` 时会先校验这个值，任何它不接受的值都会让整份配置加载
 * 失败（一个坏节点 = 所有节点一起失效）。所以这里不能"猜"形状：判定必须与
 * mihomo 的 `NewClient` 完全一致（transport/vless/encryption/factory.go，
 * v1.19.33）：
 *
 *   mlkem768x25519plus.<mode>.<rtt>.<segment>...
 *
 *   - mode：native | xorpub | random
 *   - rtt：0rtt | 1rtt（`600s` 是服务端 decryption 的票据时长写法，客户端
 *     `NewClient` 会直接拒绝，不能放行）
 *   - 后续每段：长度 < 20 视为 padding，原样保留；否则按 base64url 解码，
 *     字节数必须恰好是 32（X25519）或 1184（ML-KEM-768 客户端密钥）
 *
 * 校验通过时**原样返回**：padding 段和多密钥链在协议里都有含义，改写它们等于
 * 改变线上行为。校验失败返回 undefined，由调用方丢弃该参数并给出提示。
 */

const MODES = new Set(['native', 'xorpub', 'random']);
const RTTS = new Set(['0rtt', '1rtt']);
const KEY_BYTES = new Set([32, 1184]);
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * 按内核的 RawURLEncoding 规则解码，返回字节数；不是合法编码时返回 -1。
 *
 * `Buffer.from(x, 'base64url')` 对非法字符是宽容的，所以解码后要回编码比对；
 * RawURLEncoding 也不接受 `=`，且长度 mod 4 == 1 无法解码。
 */
function decodedLength(segment) {
  if (!BASE64URL.test(segment)) return -1;
  if (segment.length % 4 === 1) return -1;
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) return -1;
  return bytes.length;
}

/**
 * Keep a vless `encryption` value only when the core will accept it.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function sanitizeVlessEncryption(value) {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  // 内核把 "" 与 "none" 都当作"不加密"（NewClient 直接返回 nil,nil），这是合法
  // 写法，不能当成"形状不对"记进 droppedEncryption。空串归一化成 none，避免在
  // 配置里留下一个空字段。
  if (raw === '' || raw === 'none') return 'none';

  const parts = raw.split('.');
  if (parts.length < 4 || parts[0] !== 'mlkem768x25519plus') return undefined;
  if (!MODES.has(parts[1]) || !RTTS.has(parts[2])) return undefined;

  let keys = 0;
  for (const segment of parts.slice(3)) {
    if (segment === '') return undefined;
    if (segment.length < 20) {
      // padding 段：内核不解码、只拼接进 padding 串，保留原文即可。
      if (!BASE64URL.test(segment)) return undefined;
      continue;
    }
    if (!KEY_BYTES.has(decodedLength(segment))) return undefined;
    keys += 1;
  }

  // 没有密钥段时内核会报 "empty nfsPKeysBytes"，同样会拖垮整份配置。
  return keys === 0 ? undefined : raw;
}
