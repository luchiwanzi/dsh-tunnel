/**
 * VLESS Encryption（Xray 25.9+）的值形状。
 *
 * 值本身对插件不透明——只有内核能判断密钥是否真的可用——但内核在解析
 * `proxies` 时会先校验形状，任何不合格的值都会让整份配置加载失败：一个坏
 * 节点等于所有节点一起失效。所以这里只放行形状能被确认的值，其余的在写进
 * 配置之前就丢掉。
 *
 * 已知变体（内核 v1.19.33 实测接受）：
 *   mlkem768x25519plus.native.0rtt.<key>
 *   mlkem768x25519plus.xorpub.1rtt.<key>
 *   mlkem768x25519plus.native.600s.<key>
 */

/** @type {RegExp} */
export const VLESS_ENCRYPTION_RE =
  /^mlkem768x25519plus\.(?:native|xorpub)\.(?:0rtt|1rtt|600s)\.[A-Za-z0-9_-]{20,}$/;

/** True when the value is a shape the core will accept. */
export function isVlessEncryption(value) {
  return typeof value === 'string' && VLESS_ENCRYPTION_RE.test(value);
}

/**
 * Keep a vless `encryption` value only when it is safe to hand to the core.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function sanitizeVlessEncryption(value) {
  return isVlessEncryption(value) ? value : undefined;
}
