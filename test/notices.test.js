// 连接提示的清理策略：这些文案带节点名/数量，精确匹配清不掉上一轮，
// 会在反复重连时累积，问题修好后也不消失。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addConnectWarning, clearConnectWarnings } from '../lib/notices.js';

const encrypted = (n) => `${n} 个节点的 VLESS 加密参数内核不接受，已忽略（这些节点可能连不上）：n${n}`;
const ipv6 = (n) => `有 ${n} 个 IPv6 字面量节点，但未启用 IPv6，这些节点可能连不上（设置页可开启）`;

test('clearConnectWarnings：多轮累积的同族提示一次清空', () => {
  const warnings = [encrypted(4), encrypted(3), ipv6(2), '订阅已更新'];
  assert.deepEqual(clearConnectWarnings(warnings), ['订阅已更新']);
});

test('clearConnectWarnings：问题修好后提示不会残留', () => {
  let warnings = [encrypted(1)];
  warnings = clearConnectWarnings(warnings);
  assert.deepEqual(warnings, []);
});

test('连续两轮连接只留下最新一条', () => {
  let warnings = [];
  warnings = addConnectWarning(clearConnectWarnings(warnings), encrypted(1));
  warnings = addConnectWarning(clearConnectWarnings(warnings), encrypted(2));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2 个节点/);
});

test('addConnectWarning：新提示在头部，并保持条数上限', () => {
  assert.deepEqual(addConnectWarning(['b', 'c', 'd'], 'a', 3), ['a', 'b', 'c']);
  assert.equal(addConnectWarning([], 'a', 8).length, 1);
});

test('clearConnectWarnings：非法输入返回空数组', () => {
  assert.deepEqual(clearConnectWarnings(null), []);
  assert.deepEqual(clearConnectWarnings('x'), []);
});

test('clearConnectWarnings：分流数据库提示按轮清理', () => {
  // 缺 GeoSite/GeoIP 时每次连接都会追加一条；库恢复后旧提示不能继续挂着。
  const note = '分流规则数据库不可用（GeoSite.dat），本次连接已回退为全局代理：所有流量仍走所选节点，国内站点不会直连。';
  assert.deepEqual(clearConnectWarnings([note, note, '订阅已更新']), ['订阅已更新']);
});
