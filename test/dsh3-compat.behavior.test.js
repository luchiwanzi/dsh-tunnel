// DSH 0.3 兼容 + 自动连接关闭竞态的守护用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, demoNode } from './helpers/tunnel-harness.js';

test('DSH 0.3 的 connection.admit + Peer 路径可用，不再返回 403', async () => {
  // DSH 0.3 移除了 ctx.connection.requestRejection。插件旧实现无条件调用它，
  // TypeError 被 catch 固定成 403 —— 设置页所有请求都显示空白 HTTP 403。
  const t = await boot({ connectionApi: 'dsh3', nodes: [demoNode] });
  try {
    const res = await t.call({ action: 'state' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.state.phase, 'idle');
    assert.equal(res.state.connected, false);
  } finally { t.kill(); }
});

test('关闭自动连接后，慢写窗口内定时器不能按旧值拉起内核（P1）', async () => {
  // rememberAutoConnect 先落盘、成功后才提交内存；写盘期间 state.autoConnect
  // 仍是 true。定时器若只看内存，就会在 1.2s 到点把内核拉起来，而磁盘已经是
  // false。这里把写盘拖到 1.5s，覆盖整个定时器窗口。
  const t = await boot({ autoConnect: true, fakeCore: true, egress: 'ok', stateWriteDelayMs: 1500 });
  try {
    const pending = t.call({ action: 'setAutoConnect', autoConnect: false });
    await t.wait(1800);
    const res = await pending;
    assert.equal(res.ok, true, JSON.stringify(res));
    const state = await t.state();
    assert.equal(state.subscription.autoConnect, false);
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, '用户已关闭自动连接，不能再拉起内核');
  } finally { t.kill(); }
});


test('DSH 0.3 没有 Peer 的旧调用形态也必须走 admit 兜底', async () => {
  // 不是所有 carrier 都会把 Peer 作为第三个参数传进来。此时不能退回
  // requestRejection（0.3 已删除），必须用 connection.admit(req)。
  const t = await boot({ connectionApi: 'dsh3-nopeer', nodes: [demoNode] });
  try {
    const res = await t.call({ action: 'state' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.state.phase, 'idle');
  } finally { t.kill(); }
});


test('admit 返回 Promise 时也必须按准入结果处理（Q6）', async () => {
  const t = await boot({ connectionApi: 'dsh3-async' });
  try {
    const res = await t.call({ action: 'state' });
    assert.equal(res.ok, true, JSON.stringify(res));
  } finally { t.kill(); }
});

test('admit 返回对象 rejection 时必须归一化成数字状态码（Q6）', async () => {
  const t = await boot({ connectionApi: 'dsh3-object' });
  try {
    const res = await t.call({ action: 'state' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403, '对象 rejection 不能原样赋给 statusCode');
  } finally { t.kill(); }
});

test('admit 返回非法 rejection 值时按 403 处理（Q6）', async () => {
  const t = await boot({ connectionApi: 'dsh3-badvalue' });
  try {
    const res = await t.call({ action: 'state' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
  } finally { t.kill(); }
});


test('非 owner Peer（LiveShare 读者）必须被拒绝（403）', async () => {
  const t = await boot({ connectionApi: 'dsh3', connectionPeerKind: 'viewer' });
  try {
    const res = await t.call({ action: 'state' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403, 'viewer 不能读隧道状态');
  } finally { t.kill(); }
});
