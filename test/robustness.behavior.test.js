// #16 后端健壮性行为测试：分流回退可见性（A2）、写盘失败回滚（A3/A4）、
// 工具文案（A6）、出口探测中的状态行（C6）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForState(t, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await t.state();
    if (predicate(last)) return last;
    await sleep(50);
  }
  throw new Error('等待状态超时：' + JSON.stringify(last));
}

const IMPORT_YAML = [
  'proxies:',
  '  - name: imported',
  '    type: ss',
  '    server: 1.2.3.4',
  '    port: 8388',
  '    cipher: aes-128-gcm',
  '    password: x',
  '',
].join('\n');

async function makeStateUnwritable(t) {
  await rm(t.stateFile, { force: true });
  await mkdir(t.stateFile);
}
async function restoreStateWritable(t) {
  await rm(t.stateFile, { recursive: true, force: true });
}

test('缺分流数据库时连接成功，但智能体状态行必须说明已回退（A2）', async () => {
  const t = await boot({ fakeCore: true, missingGeodata: true, egress: 'ok' });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const state = await waitForState(t, (x) => x.connected === true && x.egress?.status === 'ok');
    assert.match(state.lastError ?? '', /分流未生效/, '后端要留下回退结论');
    assert.ok(
      state.subscription.warnings.some((item) => item.includes('分流规则数据库不可用')),
      '状态页 warnings 要能定位',
    );
    const tool = await t.tool({ action: 'status' });
    assert.equal(tool.ok, true);
    assert.match(tool.message, /分流未生效|回退/, '智能体唯一状态入口必须能看到分流回退');
  } finally { t.kill(); }
});

test('import 写盘失败时内存必须回滚，且之后不能悄悄落盘（A3）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'import', content: IMPORT_YAML });
    assert.equal(failed.ok, false, '写不进磁盘必须报失败');

    const memory = await t.state();
    assert.equal(memory.nodes.length, 1, '失败的导入不能把旧订阅从内存删掉');
    assert.equal(memory.nodes[0].name, 'demo');
    assert.equal(memory.selected, 'demo');

    await restoreStateWritable(t);
    const ok = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(ok.ok, true);
    const disk = await t.disk();
    assert.deepEqual(disk.nodes.map((node) => node.name), ['demo'], '失败的那次导入不能被后续写盘带进磁盘');
  } finally { t.kill(); }
});

test('clear 写盘失败时内存必须回滚（A3）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'clear' });
    assert.equal(failed.ok, false);
    const memory = await t.state();
    assert.equal(memory.nodes.length, 1, '失败的 clear 不能把内存清空');
    assert.equal(memory.nodes[0].name, 'demo');

    await restoreStateWritable(t);
    await t.call({ action: 'setAutoConnect', autoConnect: true });
    const disk = await t.disk();
    assert.deepEqual(disk.nodes.map((node) => node.name), ['demo'], '失败的 clear 不能被后续写盘落盘');
  } finally { t.kill(); }
});

test('提示文案写盘失败不能中止连接（A4）', async () => {
  const t = await boot({ fakeCore: true, missingGeodata: true, egress: 'ok' });
  try {
    // 需要写 warnings 的时候让 state.json 恰好不可写。
    await makeStateUnwritable(t);
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true, '提示写盘失败不能让整次连接失败：' + (res.error?.message ?? ''));
    assert.match(res.state.lastError ?? '', /分流未生效/, '内存里的提示仍然有效');
    await waitForState(t, (x) => x.connected === true);

    await restoreStateWritable(t);
    const save = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(save.ok, true, '恢复可写后写盘必须正常');
  } finally { t.kill(); }
});

test('工具非法 action 的提示必须包含 import（A6）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    let error = null;
    try {
      await t.tool({ action: 'nope' });
    } catch (reason) {
      error = reason;
    }
    assert.ok(error !== null, '非法 action 必须失败');
    assert.match(error.message, /import/, '文案要与工具实际支持的动作集一致');
    const imported = await t.tool({ action: 'import', content: IMPORT_YAML });
    assert.equal(imported.ok, true, 'import 本来就是支持的动作');
  } finally { t.kill(); }
});

test('出口探测期间智能体状态行必须说明正在检测（C6）', async () => {
  const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 800 });
  try {
    await t.call({ action: 'connect' });
    const during = await t.tool({ action: 'status' });
    assert.match(during.message, /正在检测出口/, '探测期间不能只说「已连接」');
    await waitForState(t, (x) => x.egress?.status === 'ok');
    const after = await t.tool({ action: 'status' });
    assert.match(after.message, /出口 IP/, '探测完成后状态行要带出口 IP');
  } finally { t.kill(); }
});


test('读盘失败的真实原因不能被连接错误覆盖（Q5）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await writeFile(t.stateFile, '{ this is not json');
    await t.reapply();
    await t.wait(400);
    const before = await t.state();
    assert.equal(before.phase, 'error');
    assert.match(before.lastError ?? '', /读取本地状态失败/);

    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, false);
    assert.match(res.error?.message ?? '', /本地状态读取失败/, '不能覆盖成「请先填写订阅链接」');
    const after = await t.state();
    assert.match(after.lastError ?? '', /读取本地状态失败/, 'lastError 不能被连接错误覆盖');
  } finally { t.kill(); }
});
