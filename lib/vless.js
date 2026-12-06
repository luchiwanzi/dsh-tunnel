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
 *   - 长度 < 20 的段是 padding：内核把它们用 "." 拼起来交给 `ParsePadding`，
 *     要求每段形如 `a-b-c`（三段整数），首段 `a>=100 && b>=35 && c>=35`，
 *     偶数段累加的 max(b,c) 不超过 65553。不是 base64，也不"只是拼接"——格式
 *     不对同样会让整份配置被拒。
 *   - 其余段按 base64url 解码，字节数必须恰好是 32（X25519）或 1184
 *     （ML-KEM-768 客户端密钥）
 *
 * 校验通过时返回**去掉首尾空白后**的原值：padding 段和多密钥链在协议里都有
 * 含义，改写它们等于改变线上行为。唯一允许的改写是剥掉首尾空白——内核不 trim，
 * 尾部带空格的分段（`...<key>. `）会被它当作非法 padding 拒绝，而这类空格几乎
 * 总是订阅导出时的意外，剥掉即可用。校验失败返回 undefined，由调用方丢弃该
 * 参数并给出提示。
 *
 * 这里只校验"形状"：1184 字节的 ML-KEM 公钥内容非法（如随机字节）仍能被
 * 内核解析后的多项式编码检查拒绝，那种错误由连接前的 `-t` 自检兜住，不在
 * 本文件里猜测性校验（12 位值检查容易误杀合法密钥）。
 */

const MODES = new Set(['native', 'xorpub', 'random']);
const RTTS = new Set(['0rtt', '1rtt']);
const KEY_BYTES = new Set([32, 1184]);
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const INTEGER = /^[+-]?\d+$/;

/**
 * 按内核的 RawURLEncoding 规则解码，返回字节数；不是合法编码时返回 -1。
 *
 * 不做"解码再编码"比对：Go 的 RawURLEncoding 不校验尾部多余比特，回编码会让
 * 内核接受的值被误杀。字符集与长度（mod 4 == 1 无法解码）已经决定了字节数。
 */
function decodedLength(segment) {
  if (!BASE64URL.test(segment)) return -1;
  if (segment.length % 4 === 1) return -1;
  return Buffer.from(segment, 'base64url').length;
}

/** Go `strconv.Atoi` 的语义：只接受可选的 +/- 加十进制数字。 */
function atoi(text) {
  return INTEGER.test(text) ? Number(text) : null;
}

/**
 * 对齐内核 `ParsePadding`（transport/vless/encryption/common.go）。
 *
 * @param {string} padding 已用 "." 连接好的 padding 串
 * @returns {boolean}
 */
function paddingIsValid(padding) {
  if (padding === '') return true;
  let maxLength = 0;
  const groups = padding.split('.');
  for (let index = 0; index < groups.length; index += 1) {
    const parts = groups[index].split('-');
    if (parts.length < 3 || parts[0] === '' || parts[1] === '' || parts[2] === '') return false;
    const length = atoi(parts[0]);
    const min = atoi(parts[1]);
    const max = atoi(parts[2]);
    if (length === null || min === null || max === null) return false;
    // 首段同时是"触发概率、最小长度、最大长度"，内核要求三者都够大。
    if (index === 0 && (length < 100 || min < 35 || max < 35)) return false;
    // 偶数段进 paddingLens，只有它们的长度计入总量上限。
    if (index % 2 === 0) maxLength += Math.max(min, max);
  }
  return maxLength <= 18 + 65535;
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
  // 配置里留下一个空字段；大小写变体（NONE / None）归一化成小写，否则会走到
  // "无法识别"分支、给用户一个误导性提示。
  if (raw === '' || raw.toLowerCase() === 'none') return 'none';

  const parts = raw.split('.');
  if (parts.length < 4 || parts[0] !== 'mlkem768x25519plus') return undefined;
  if (!MODES.has(parts[1]) || !RTTS.has(parts[2])) return undefined;

  const paddings = [];
  let keys = 0;
  for (const segment of parts.slice(3)) {
    if (segment.length < 20) {
      // 空段也收集：内核 join 之后仍可能是合法的空 padding（例如尾部一个 "."）。
      paddings.push(segment);
      continue;
    }
    if (!KEY_BYTES.has(decodedLength(segment))) return undefined;
    keys += 1;
  }

  if (!paddingIsValid(paddings.join('.'))) return undefined;
  // 没有密钥段时内核会报 "empty nfsPKeysBytes"，同样会拖垮整份配置。
  return keys === 0 ? undefined : raw;
}
