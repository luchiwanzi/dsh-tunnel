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

test('admission 的 rejection:undefined 按未拒绝处理，并保留 owner 兜底（ISSUE-06）', async () => {
  const cases = [
    { mode: 'dsh3-undefined', ok: true, why: '字段存在但值为 undefined 不能当 403' },
    { mode: 'dsh3-async-undefined', ok: true, why: 'Promise 形态同样按未拒绝处理' },
    { mode: 'dsh3-undefined-viewer', ok: false, status: 403, why: '无实际拒绝时仍要检查 owner' },
  ];
  for (const c of cases) {
    const t = await boot({ connectionApi: c.mode });
    try {
      const res = await t.call({ action: 'state' });
      assert.equal(res.ok, c.ok, `${c.mode}: ${c.why} :: ${JSON.stringify(res)}`);
      if (!c.ok) assert.equal(res.status, c.status, c.mode + ' 必须给出数字状态码');
    } finally { t.kill(); }
  }
});

test('admission 状态码矩阵：401/403/503 保留，null/非法值归一为 403，缺失走 peer 兜底（ISSUE-06）', async () => {
  const cases = [
    { mode: 'dsh3-401', ok: false, status: 401 },
    { mode: 'dsh3-403', ok: false, status: 403 },
    { mode: 'dsh3-503', ok: false, status: 503 },
    { mode: 'dsh3-null', ok: false, status: 403, why: 'null 不能原样赋给 statusCode' },
    { mode: 'dsh3-object', ok: false, status: 403 },
    { mode: 'dsh3-badvalue', ok: false, status: 403 },
    { mode: 'dsh3-nopeer', ok: true, why: '没有 rejection 字段时走 owner 兜底' },
  ];
  for (const c of cases) {
    const t = await boot({ connectionApi: c.mode });
    try {
      const res = await t.call({ action: 'state' });
      assert.equal(res.ok, c.ok, `${c.mode} :: ${JSON.stringify(res)}`);
      if (!c.ok) assert.equal(res.status, c.status, c.mode + ' 必须给出合法数字状态码' + (c.why ? '：' + c.why : ''));
    } finally { t.kill(); }
  }
});

test('旧宿主 requestRejection：undefined 放行，其余拒绝归一化为合法数字（ISSUE-06 兼容）', async () => {
  const cases = [
    { mode: 'legacy', ok: true },
    { mode: 'legacy-401', ok: false, status: 401 },
    { mode: 'legacy-object', ok: false, status: 403 },
    { mode: 'legacy-null', ok: false, status: 403 },
    { mode: 'legacy-string', ok: false, status: 403 },
  ];
  for (const c of cases) {
    const t = await boot({ connectionApi: c.mode });
    try {
      const res = await t.call({ action: 'state' });
      assert.equal(res.ok, c.ok, `${c.mode} :: ${JSON.stringify(res)}`);
      if (!c.ok) assert.equal(res.status, c.status, c.mode);
    } finally { t.kill(); }
  }
});
