// 直连名单添加结果必须由宿主判定：前端不能用“清洗前后长度”反推结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const add = (t, current, entry) =>
  t.call({ action: 'setDirectHosts', directHosts: [...current, entry], entry });

test('脏旧名单清洗后新增成功必须返回 added，且落盘为新名单', async () => {
  for (const dirty of [['bad host', 'a.com'], ['a.com', 'a.com'], ['a.com', '', 'a.com']]) {
    const t = await boot({ nodes: [demoNode], mutateState: (seed) => { seed.directHosts = [...dirty]; } });
    try {
      const current = (await t.state()).directHosts;
      const res = await add(t, current, 'b.com');
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(res.directResult, { ok: true, reason: 'added' }, JSON.stringify(res));
      assert.deepEqual(res.state.directHosts, ['a.com', 'b.com']);
      assert.deepEqual((await t.disk()).directHosts, ['a.com', 'b.com']);
    } finally { t.kill(); }
  }
});

test('旧名单 199 条合法 + 1 条非法时，新增第 200 条合法条目应成功', async () => {
  const valid = Array.from({ length: 199 }, (_, i) => `h${i}.example`);
  const t = await boot({
    nodes: [demoNode],
    mutateState: (seed) => { seed.directHosts = [...valid, 'bad host']; },
  });
  try {
    const current = (await t.state()).directHosts;
    const res = await add(t, current, 'new.example');
    assert.equal(res.ok, true);
    assert.deepEqual(res.directResult, { ok: true, reason: 'added' });
    assert.equal(res.state.directHosts.length, 200);
    assert.equal(res.state.directHosts.at(-1), 'new.example');
    assert.equal((await t.disk()).directHosts.at(-1), 'new.example');
  } finally { t.kill(); }
});

test('满 200 条时按 重复 > 非法 > 已满 判定，不保存失败输入', async () => {
  const full = Array.from({ length: 200 }, (_, i) => `h${i}.example`);
  const t = await boot({ nodes: [demoNode], mutateState: (seed) => { seed.directHosts = [...full]; } });
  try {
    const current = (await t.state()).directHosts;
    let res = await add(t, current, 'h0.example');
    assert.deepEqual(res.directResult, { ok: false, reason: 'duplicate' });

    res = await add(t, current, 'bad host');
    assert.deepEqual(res.directResult, { ok: false, reason: 'invalid' }, '非法输入优先于已满');
    assert.deepEqual(res.state.directHosts, full);

    res = await add(t, current, 'new.example');
    assert.deepEqual(res.directResult, { ok: false, reason: 'limit' });
    assert.deepEqual((await t.disk()).directHosts, full);
  } finally { t.kill(); }
});

test('前导点规范化与重复判定由宿主统一处理', async () => {
  const t = await boot({ nodes: [demoNode], mutateState: (seed) => { seed.directHosts = ['example.com']; } });
  try {
    const current = (await t.state()).directHosts;
    let res = await add(t, current, '.example.com');
    assert.deepEqual(res.directResult, { ok: false, reason: 'duplicate' });
    res = await add(t, current, '.new.example');
    assert.deepEqual(res.directResult, { ok: true, reason: 'added' });
    assert.deepEqual(res.state.directHosts, ['example.com', 'new.example']);
  } finally { t.kill(); }
});

test('脏旧名单中重复输入旧非法原串时按 invalid，而不是 duplicate', async () => {
  const t = await boot({ nodes: [demoNode], mutateState: (seed) => { seed.directHosts = ['bad host', 'a.com']; } });
  try {
    const current = (await t.state()).directHosts;
    const res = await add(t, current, 'bad host');
    assert.deepEqual(res.directResult, { ok: false, reason: 'invalid' });
    assert.deepEqual(res.state.directHosts, ['a.com']);
  } finally { t.kill(); }
});

test('不带 entry 的旧客户端请求保持原响应结构', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    const res = await t.call({ action: 'setDirectHosts', directHosts: ['a.com'] });
    assert.equal(res.ok, true);
    assert.equal('directResult' in res, false);
    assert.deepEqual(res.state.directHosts, ['a.com']);
  } finally { t.kill(); }
});

test('directResult 的 added 必须与实际要落盘的名单一致', async () => {
  const t = await boot({ nodes: [demoNode], mutateState: (seed) => { seed.directHosts = ['a.com']; } });
  try {
    // 异常客户端：entry 声称要添加 b.com，但提交的完整名单里并没有它。
    const res = await t.call({ action: 'setDirectHosts', directHosts: ['a.com'], entry: 'b.com' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.directResult, { ok: false, reason: 'invalid' }, '未进入最终名单不能返回 added');
    assert.deepEqual(res.state.directHosts, ['a.com']);
    assert.deepEqual((await t.disk()).directHosts, ['a.com']);
  } finally { t.kill(); }
});
