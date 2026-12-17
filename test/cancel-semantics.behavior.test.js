// R-02 / R-07 / R-08 行为回归：重载 stale、卸载 cancelled、同实例断开取消。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`等待${label}超时`);
}

async function connected(t) {
  const result = await t.call({ action: 'connect' }, 15_000);
  assert.equal(result.ok, true, JSON.stringify(result));
  await waitUntil(async () => (await t.state()).egress?.status === 'ok', '后台出口探测完成');
}

const toolResult = (t, args) => t.tool(args).then(
  (res) => ({ ok: true, res }),
  (error) => ({ ok: false, error: { message: String(error?.message ?? error), code: error?.code } }),
);

test('R-02：HTTP disconnect 跨重载必须返回 stale，不能返回新实例状态', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', proxyDisposeDelayMs: 1_000 });
  try {
    await connected(t);
    const pending = t.call({ action: 'disconnect' }, 15_000);
    await sleep(120);
    await t.reapply();
    const res = await pending;
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error?.message ?? '', /插件已重新加载，本次操作已作废/);
    assert.notEqual(res.error?.code, 'tunnel-cancelled', '重载 stale 不能被误归为卸载取消');
    assert.equal(res.state, undefined, '旧 disconnect 不能返回新实例 publicState');
  } finally { t.kill(); }
});

test('R-02：工具 disconnect 跨重载必须失败，不能返回新实例状态文案', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', proxyDisposeDelayMs: 1_000 });
  try {
    await connected(t);
    const pending = toolResult(t, { action: 'disconnect' });
    await sleep(120);
    await t.reapply();
    const res = await pending;
    assert.equal(res.ok, false, '工具旧条目必须拒绝');
    assert.match(res.error?.message ?? '', /插件已重新加载，本次操作已作废/);
  } finally { t.kill(); }
});

for (const mode of ['reload', 'shutdown']) {
  for (const channel of ['http', 'tool']) {
    test(`R-02：${channel} test 在途${mode === 'reload' ? '重载' : '卸载'}必须${mode === 'reload' ? 'stale' : 'cancelled'}且不返回旧 IP`, async () => {
      const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 800 });
      try {
        await connected(t);
        const pending = channel === 'http'
          ? t.call({ action: 'test' }, 15_000)
          : toolResult(t, { action: 'test' });
        await sleep(120);
        if (mode === 'reload') await t.reapply();
        else await t.shutdown(8_000);
        const res = await pending;
        if (channel === 'http') {
          assert.equal(res.ok, false, JSON.stringify(res));
          if (mode === 'reload') assert.match(res.error?.message ?? '', /插件已重新加载/);
          else assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
          assert.equal(res.ip, undefined, '不能返回旧出口 IP');
          assert.equal(res.state, undefined, '不能返回新实例/卸载中间态');
        } else {
          assert.equal(res.ok, false, '工具旧条目必须拒绝');
          if (mode === 'reload') assert.match(res.error?.message ?? '', /插件已重新加载/);
          else assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
          assert.doesNotMatch(res.error?.message ?? '', /出口 IP/);
        }
      } finally { t.kill(); }
    });
  }
}

for (const mode of ['reload', 'shutdown']) {
  test(`R-02：HTTP latency 在途${mode === 'reload' ? '重载' : '卸载'}必须失败且不返回旧节点延迟`, async () => {
    const nodes = Array.from({ length: 4 }, (_, index) => ({ ...demoNode, name: `lat-${index}` }));
    const t = await boot({ fakeCore: true, egress: 'ok', nodes, nodeDelayMs: 400 });
    try {
      await connected(t);
      const pending = t.call({ action: 'latency' }, 15_000);
      await sleep(80);
      if (mode === 'reload') await t.reapply();
      else await t.shutdown(8_000);
      const res = await pending;
      assert.equal(res.ok, false, JSON.stringify(res));
      if (mode === 'reload') assert.match(res.error?.message ?? '', /插件已重新加载/);
      else assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
      assert.equal(res.results, undefined, '不能返回混入新实例状态的旧延迟表');
      assert.equal(res.state, undefined);
    } finally { t.kill(); }
  });
}

test('R-07：失败连接 teardown 等待期间用户断开，最终必须保持 idle/lastError=null', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', selectFail: true, coreWaitForExitMs: 1_500 });
  try {
    const connecting = t.call({ action: 'connect' }, 15_000);
    await waitUntil(async () => (await t.coreStats()).selects >= 1, '假内核返回 502');
    await sleep(120);
    const disc = await t.call({ action: 'disconnect' }, 15_000);
    assert.equal(disc.ok, true, JSON.stringify(disc));
    assert.equal(disc.state?.phase, 'idle');
    assert.equal(disc.state?.lastError, null);
    const failed = await connecting;
    assert.equal(failed.ok, false, '连接本身仍是失败/取消，不能变成成功');
    await sleep(100);
    const final = await t.state();
    assert.equal(final.phase, 'idle', '旧 catch 不能在用户断开后写回 error');
    assert.equal(final.connected, false);
    assert.equal(final.lastError, null);
  } finally { t.kill(); }
});

test('R-07：没有用户断开时真实连接失败仍必须保留 error/lastError', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', selectFail: true, coreWaitForExitMs: 300 });
  try {
    const failed = await t.call({ action: 'connect' }, 15_000);
    assert.equal(failed.ok, false, JSON.stringify(failed));
    const final = await t.state();
    assert.equal(final.phase, 'error', '真正失败不能被 R-07 修复误清');
    assert.match(final.lastError ?? '', /mihomo API 502/);
  } finally { t.kill(); }
});

for (const channel of ['http', 'tool']) {
  test(`R-08：同实例用户断开时在途 ${channel} test 必须取消，不能返回旧 IP`, async () => {
    const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 800 });
    try {
      await connected(t);
      const pending = channel === 'http'
        ? t.call({ action: 'test' }, 15_000)
        : toolResult(t, { action: 'test' });
      await sleep(120);
      const disc = await t.call({ action: 'disconnect' }, 15_000);
      assert.equal(disc.ok, true, JSON.stringify(disc));
      const res = await pending;
      if (channel === 'http') {
        assert.equal(res.ok, false, JSON.stringify(res));
        assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
        assert.equal(res.ip, undefined);
        assert.equal(res.state, undefined);
      } else {
        assert.equal(res.ok, false, '工具旧条目不能成功');
        assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
      }
      const final = await t.state();
      assert.equal(final.phase, 'idle');
      assert.equal(final.exitIp, null);
      assert.equal(final.egress.status, 'unknown');
    } finally { t.kill(); }
  });
}

test('R-08：同实例用户断开时在途 latency 必须取消，不能返回旧节点结果', async () => {
  const nodes = Array.from({ length: 4 }, (_, index) => ({ ...demoNode, name: `lat-${index}` }));
  const t = await boot({ fakeCore: true, egress: 'ok', nodes, nodeDelayMs: 400 });
  try {
    await connected(t);
    const pending = t.call({ action: 'latency' }, 15_000);
    await sleep(80);
    const disc = await t.call({ action: 'disconnect' }, 15_000);
    assert.equal(disc.ok, true, JSON.stringify(disc));
    const res = await pending;
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    assert.equal(res.results, undefined);
    assert.equal((await t.state()).phase, 'idle');
  } finally { t.kill(); }
});

test('R-08：手动 test 失败诊断期间用户断开也必须按取消结束，不能写回失败结论', async () => {
  const t = await boot({ fakeCore: true, egress: 'fail', nodeDelayMs: 400 });
  try {
    const connect = await t.call({ action: 'connect' }, 15_000);
    assert.equal(connect.ok, true, JSON.stringify(connect));
    await waitUntil(async () => (await t.state()).egress?.status === 'failed', '后台出口失败诊断完成');
    const pending = t.call({ action: 'test' }, 15_000);
    await sleep(100);
    const disc = await t.call({ action: 'disconnect' }, 15_000);
    assert.equal(disc.ok, true, JSON.stringify(disc));
    const res = await pending;
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    const final = await t.state();
    assert.equal(final.egress.status, 'unknown', '断开后的失败诊断不能写回 egress');
  } finally { t.kill(); }
});

test('R-04：外部分支拷贝进行中取消，不把 geodata 复制进内核目录且不残留 .tmp', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', externalGeodata: true });
  try {
    // externalGeodata 模式：外部目录有 1.1MB 的 GeoSite/GeoIP，DATA_DIR 为空。
    // 第一个外部 geodata 的 copyFile 后 chmod 被延迟 800ms，在窗口内断开。
    const connecting = t.call({ action: 'connect' }, 15_000);
    await sleep(250);
    const disconnected = await t.call({ action: 'disconnect' }, 8_000);
    assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    const res = await connecting;
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    const dataNames = await readdir(t.dir).catch(() => []);
    assert.equal(dataNames.includes('GeoSite.dat'), false, '取消后不能把 GeoSite.dat 留在内核目录');
    assert.equal(dataNames.some((name) => name.endsWith('.tmp')), false, '取消后不能残留 geodata 临时文件');
    assert.equal((await t.state()).connected, false);
  } finally { t.kill(); }
});

for (const mode of ['reload', 'shutdown']) {
  test(`R-11：独立 subscribe 正文卡住时${mode === 'reload' ? '重载' : '卸载'}必须快速作废，不能等 30s`, async () => {
    const raw = JSON.stringify({
      version: 1,
      subscriptionUrl: 'http://93.184.216.34/sub',
      nodes: [], selected: '', updatedAt: null, format: 'yaml', warnings: [],
      userinfo: null, hosts: {}, allowInsecure: false, ipv6: false, directHosts: [], autoConnect: false,
    });
    const t = await boot({ fakeCore: true, subscriptionStall: true, rawState: raw });
    try {
      const pending = t.call({ action: 'subscribe', url: 'http://93.184.216.34/sub' }, 8_000);
      await waitUntil(async () => (await t.runtimeProbe()).subscriptionStallRequests >= 1, '独立订阅进入正文读取');
      const started = Date.now();
      if (mode === 'reload') await t.reapply();
      else await t.shutdown(8_000);
      const res = await pending;
      assert.equal(res.ok, false, JSON.stringify(res));
      if (mode === 'reload') {
        assert.match(res.error?.message ?? '', /插件已重新加载，本次操作已作废/);
        assert.notEqual(res.error?.code, 'tunnel-cancelled', '重载 stale 不能被误归为卸载取消');
      } else {
        assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
      }
      assert.ok(Date.now() - started < 3_000, '独立订阅取消必须在短时间内返回，不能等 30s 读取超时');
      const disk = await t.disk();
      assert.deepEqual(disk.nodes, [], '卡住的订阅读取不能写入节点');
    } finally { t.kill(); }
  });
}
