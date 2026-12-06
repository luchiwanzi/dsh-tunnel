/**
 * 连接流程里会重复出现的提示。
 *
 * 这些文案带节点名和数量（"有 3 个 IPv6 字面量节点…"、"2 个节点的 VLESS 加密
 * 参数内核不接受…"），同一类问题在不同轮次会生成不同的字符串。用精确匹配去重
 * 清不掉上一轮，提示会一路累积、问题修好后也不消失，最后把 8 条槽位占满。
 *
 * 所以按"模式"清理：每次连接先把上一轮的同族提示全部摘掉，本轮有问题再重新
 * 追加。策略放在这里是为了能脱离 DSH host context 做单测。
 */

export const CONNECT_WARNING_PATTERNS = [
  /^有 \d+ 个 IPv6 字面量节点，但未启用 IPv6/,
  /^\d+ 个节点的 VLESS 加密参数内核不接受/,
  // 缺 GeoSite/GeoIP 时每次连接都会追加一条，库恢复后也不该继续挂着。
  /^分流规则数据库不可用/,
];

/**
 * Remove every warning produced by a previous connect attempt.
 *
 * @param {unknown} warnings
 * @returns {string[]}
 */
export function clearConnectWarnings(warnings) {
  if (!Array.isArray(warnings)) return [];
  return warnings.filter(
    (warning) => typeof warning === 'string' && !CONNECT_WARNING_PATTERNS.some((pattern) => pattern.test(warning)),
  );
}

/**
 * Add one warning at the head, keeping the list bounded.
 *
 * @param {string[]} warnings
 * @param {string} note
 * @param {number} [limit]
 * @returns {string[]}
 */
export function addConnectWarning(warnings, note, limit = 8) {
  const list = Array.isArray(warnings) ? warnings : [];
  return [note, ...list].slice(0, limit);
}
