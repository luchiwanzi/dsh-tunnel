// 复核修订版 PR15-01～06 的行为测试：跨热重载的旧队列任务、代理 env 归属、
// 同实例 disconnect→connect、旧自检/下载取消、插件独占 DATA_DIR 的 config 清理与其余 await 窗口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secondNode = {
  name: 'second', type: 'ss', server: '127.0.0.1', port: 8389,
  cipher: 'aes-128-gcm', password: 'x',
};
const v6Node = {
  name: 'v6-node', type: 'ss', server: '2001:db8::1', port: 8388,
  cipher: 'aes-128-gcm', password: 'x',
};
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
const IPV6_WARNING = '有 1 个 IPv6 字面量节点，但未启用 IPv6，这些节点可能连不上（设置页可开启）';

async function waitUntil(check, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(20);
  }
  throw new Error('等待超时：' + label);
}

test('旧队列中的 state 写操作跨重载必须作废，不能污染新实例（PR15-01）', async () => {
  const cases = [
    {
      name: 'setIpv6',
      call: { action: 'setIpv6', ipv6: true },
      verify: (state, disk) => {
        assert.equal(state.subscription.ipv6, false, '旧 setIpv6 不能翻转新实例内存');
        assert.equal(disk.ipv6, false, '旧 setIpv6 不能写进磁盘');
      },
    },
    {
      name: 'setDirectHosts',
      call: { action: 'setDirectHosts', directHosts: ['example.com'] },
      verify: (state, disk) => {
        assert.deepEqual(state.directHosts, [], '旧 setDirectHosts 不能改新实例内存');
        assert.deepEqual(disk.directHosts, [], '旧 setDirectHosts 不能写进磁盘');
      },
    },
    {
      name: 'setAllowInsecure',
      call: { action: 'setAllowInsecure', allowInsecure: true },
      verify: (state, disk) => {
        assert.equal(state.subscription.allowInsecure, false, '旧 setAllowInsecure 不能改新实例内存');
        assert.equal(disk.allowInsecure, false, '旧 setAllowInsecure 不能写进磁盘');
      },
    },
    {
      name: 'select',
      call: { action: 'select', name: 'second' },
      verify: (state, disk) => {
        assert.equal(state.selected, 'demo', '旧 select 不能改新实例选中节点');
        assert.equal(disk.selected, 'demo', '旧 select 不能改磁盘选中节点');
      },
    },
    {
      name: 'import',
      call: { action: 'import', content: IMPORT_YAML },
      verify: (state, disk) => {
        assert.deepEqual(state.nodes.map((n) => n.name), ['demo', 'second'], '旧 import 不能替换新实例节点');
        assert.deepEqual(disk.nodes.map((n) => n.name), ['demo', 'second'], '旧 import 不能写进磁盘');
      },
    },
    {
      name: 'subscribe',
      call: { action: 'subscribe', url: 'https://example.test/sub' },
      verify: (state, disk) => {
        assert.equal(state.subscription.url, '', '旧 subscribe 不能改新实例订阅链接');
        assert.deepEqual(state.nodes.map((n) => n.name), ['demo', 'second'], '旧 subscribe 不能替换新实例节点');
        assert.equal(disk.subscriptionUrl, '', '旧 subscribe 不能写进磁盘');
      },
    },
    {
      name: 'clear',
      call: { action: 'clear' },
      verify: (state, disk) => {
        assert.deepEqual(state.nodes.map((n) => n.name), ['demo', 'second'], '旧 clear 不能清空新实例节点');
        assert.deepEqual(disk.nodes.map((n) => n.name), ['demo', 'second'], '旧 clear 不能清空磁盘');
      },
    },
  ];

  for (const c of cases) {
    const t = await boot({ fakeCore: true, slowCheckMs: 600, nodes: [demoNode, secondNode] });
    try {
      const first = t.call({ action: 'connect' });
      await sleep(100);
      const pending = t.call(c.call);
      await sleep(80);
      await t.reapply();
      const res = await pending;
      assert.equal(res.ok, false, `${c.name}：旧队列任务必须作废`);
      assert.match(res.error?.message ?? '', /重新加载|作废/, c.name);
      const state = await t.state();
      const disk = await t.disk();
      c.verify(state, disk);
      await first;
    } finally { t.kill(); }
  }
});

test('旧队列的工具通道写操作跨重载必须作废（PR15-01）', async () => {
  const cases = [
    { tool: { action: 'import', content: IMPORT_YAML } },
    { tool: { action: 'select', node: 'second' } },
    { tool: { action: 'subscribe', url: 'https://example.test/sub' } },
  ];
  for (const c of cases) {
    const t = await boot({ fakeCore: true, slowCheckMs: 600, nodes: [demoNode, secondNode] });
    try {
      const first = t.call({ action: 'connect' });
      await sleep(100);
      const pending = t.tool(c.tool);
      await sleep(80);
      await t.reapply();
      let failure = null;
      try {
        await pending;
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, `${c.tool.action}：旧队列工具任务必须作废`);
      assert.match(failure.message, /重新加载|作废/);
      const state = await t.state();
      assert.deepEqual(state.nodes.map((n) => n.name), ['demo', 'second'], `${c.tool.action}：不能改新实例节点`);
      assert.equal(state.selected, 'demo', `${c.tool.action}：不能改新实例选中节点`);
      await first;
    } finally { t.kill(); }
  }
});

test('旧队列 clear 跨重载后不能删掉新连接的 config（PR15-01/05）', async () => {
  const t = await boot({ fakeCore: true, slowCheckMs: 700, egress: 'ok' });
  try {
    const oldConnect = t.call({ action: 'connect' });
    await sleep(100);
    const oldClear = t.call({ action: 'clear' });
    await sleep(80);
    await t.reapply();
    const fresh = await t.call({ action: 'connect' });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    const clearRes = await oldClear;
    assert.equal(clearRes.ok, false, '旧 clear 必须作废');
    assert.match(clearRes.error?.message ?? '', /重新加载|作废/);
    await sleep(250);
    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    assert.deepEqual(state.nodes.map((n) => n.name), ['demo'], '新实例节点不能被旧 clear 清空');
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '新连接的 config.yaml 不能被旧 clear 删掉');
    await oldConnect;
  } finally { t.kill(); }
});

test('apply 重载后旧代理 dispose 不能清掉新连接的 http_proxy（PR15-02 A）', async () => {
  const t = await boot({ fakeCore: true, proxyDisposeDelayMs: 400, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const port1 = (await t.state()).port;
    assert.equal((await t.runtimeProbe()).httpProxy, `http://127.0.0.1:${port1}`);

    await t.reapply();
    const second = await t.call({ action: 'connect' });
    assert.equal(second.ok, true, JSON.stringify(second));
    const port2 = (await t.state()).port;
    assert.notEqual(port2, port1);
    await sleep(500);

    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    assert.equal(state.port, port2);
    const probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, `http://127.0.0.1:${port2}`, '旧 dispose 不能把新连接 env 恢复成 unset');
    assert.equal(probe.httpsProxy, `http://127.0.0.1:${port2}`);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true);
  } finally { t.kill(); }
});

test('disconnect→connect：旧 teardown 不能删新 config、盖 phase 或清掉新 env（PR15-02 A2/PR15-03）', async () => {
  const t = await boot({ fakeCore: true, proxyDisposeDelayMs: 400, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const port1 = (await t.state()).port;

    const disc = t.call({ action: 'disconnect' });
    await sleep(30);
    const second = t.call({ action: 'connect' });
    const discRes = await disc;
    assert.equal(discRes.ok, true);
    const secondRes = await second;
    assert.equal(secondRes.ok, true, JSON.stringify(secondRes));

    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    assert.notEqual(state.port, port1);
    const port2 = state.port;
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '旧 teardown 不能删新连接的 config.yaml');

    await sleep(450);
    const final = await t.state();
    assert.equal(final.connected, true);
    assert.equal(final.phase, 'connected', 'disconnect 的迟到收尾不能把新连接的 phase 改回 idle');
    assert.equal(final.port, port2);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true);
    const probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, `http://127.0.0.1:${port2}`, '旧 dispose 不能清掉新连接的 env');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 2);
  } finally { t.kill(); }
});

test('重载落在 installProxy 期间：新连接等待旧 install+dispose，最终 env 属于新端口（PR15-02 B）', async () => {
  const t = await boot({ fakeCore: true, proxyInstallDelayMs: 500, proxyDisposeDelayMs: 500, egress: 'ok' });
  try {
    const oldConnect = t.call({ action: 'connect' });
    await waitUntil(async () => (await t.runtimeProbe()).proxyInstalls >= 1, 8000, 'installProxy 开始');
    await sleep(50);
    await t.reapply();
    const fresh = await t.call({ action: 'connect' });
    const oldRes = await oldConnect;
    assert.equal(oldRes.ok, false, '旧连接必须作废');
    assert.match(oldRes.error?.message ?? '', /重新加载|作废/);
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    const port2 = (await t.state()).port;
    await sleep(1200);

    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    assert.equal(state.port, port2);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true);
    const probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, `http://127.0.0.1:${port2}`, '旧 install 的 dispose 不能清掉新连接 env');
    assert.equal(probe.httpsProxy, `http://127.0.0.1:${port2}`);
  } finally { t.kill(); }
});

test('重载必须中止旧自检，旧失败结论不能污染新实例（PR15-04）', async () => {
  const t = await boot({
    fakeCore: true,
    slowCheckMs: 1200,
    checkFailure: true,
    nodes: [demoNode, secondNode],
    mutateState: (seed) => {
      seed.subscriptionUrl = 'https://example.test/sub';
      seed.nodes = [demoNode, secondNode];
      seed.selected = 'demo';
    },
  });
  try {
    const pending = t.call({ action: 'connect' });
    await waitUntil(() => existsSync(`${t.dir}/config.yaml`), 8000, 'config.yaml 写入（进入自检）');
    const t0 = Date.now();
    await t.reapply();
    const res = await pending;
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.match(res.error?.message ?? '', /重新加载|作废/);
    assert.ok(elapsed < 800, `旧自检应被 connectAbort 中止后尽快结束（实际 ${elapsed}ms）`);
    await sleep(80);
    const state = await t.state();
    assert.deepEqual(state.nodes.map((n) => n.name), ['demo', 'second'], '旧自检不能移除新实例节点');
    assert.equal(
      state.subscription.warnings.some((item) => String(item).includes('已自动移除')),
      false,
      '旧自检 warnings 不能进入新实例',
    );
    const disk = await t.disk();
    assert.deepEqual(disk.nodes.map((n) => n.name), ['demo', 'second'], '旧自检不能改写磁盘节点');
  } finally { t.kill(); }
});

test('插件独占 DATA_DIR：无主遗留 config.yaml 在 clear / disconnect / apply 重载都必须清理（PR15-05 方案A）', async () => {
  const configFile = (t) => `${t.dir}/config.yaml`;

  const t1 = await boot({ nodes: [demoNode] });
  try {
    await writeFile(configFile(t1), 'secret: x\nproxies: []\n');
    const res = await t1.call({ action: 'clear' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(existsSync(configFile(t1)), false, 'clear 必须清掉无主遗留 config');
  } finally { t1.kill(); }

  const t2 = await boot({ nodes: [demoNode] });
  try {
    await writeFile(configFile(t2), 'secret: x\nproxies: []\n');
    const res = await t2.call({ action: 'disconnect' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(existsSync(configFile(t2)), false, 'disconnect 必须清掉无主遗留 config');
  } finally { t2.kill(); }

  const t3 = await boot({ nodes: [demoNode] });
  try {
    await writeFile(configFile(t3), 'secret: x\nproxies: []\n');
    await t3.reapply();
    await sleep(300);
    assert.equal(
      existsSync(configFile(t3)),
      false,
      '方案 A：DATA_DIR 归插件独占，启动/重载必须清掉无主遗留的 config.yaml',
    );
  } finally { t3.kill(); }

  const t4 = await boot({ nodes: [] });
  try {
    await writeFile(configFile(t4), 'secret: x\nproxies: []\n');
    const res = await t4.call({ action: 'connect' });
    assert.equal(res.ok, false, '没有订阅时连接失败');
    assert.equal(existsSync(configFile(t4)), false, '失败连接同样不能把无主遗留 config 留在插件 DATA_DIR');
  } finally { t4.kill(); }
});

test('重载落在 selectOnCore 的 await：旧流程必须立即作废（PR15-06）', async () => {
  const t = await boot({ fakeCore: true, selectDelayMs: 1200, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' });
    await waitUntil(async () => (await t.coreStats()).selects >= 1, 8000, '进入 selectOnCore');
    const t0 = Date.now();
    await t.reapply();
    const res = await pending;
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.match(res.error?.message ?? '', /重新加载|作废/);
    assert.ok(elapsed < 600, `selectOnCore 应随 connectAbort 中止（实际 ${elapsed}ms）`);
    await sleep(100);
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.equal(state.phase, 'idle');
    const probe = await t.runtimeProbe();
    assert.equal(probe.proxyInstalls, 0, '重载后旧流程不能继续安装代理');
  } finally { t.kill(); }
});

test('重载落在 allocatePorts 的 await：旧流程不能清理/改写新实例 warnings（PR15-06）', async () => {
  const t = await boot({ fakeCore: true, allocatePortsDelayMs: 1000, nodes: [v6Node] });
  try {
    const pending = t.call({ action: 'connect' });
    await waitUntil(async () => (await t.runtimeProbe()).allocateStarts >= 1, 8000, '进入 allocatePorts');
    const nextSeed = {
      version: 1, subscriptionUrl: '', nodes: [demoNode], selected: 'demo', updatedAt: null,
      format: 'yaml', warnings: ['keep-me', IPV6_WARNING], userinfo: null, hosts: {},
      allowInsecure: false, ipv6: false, directHosts: [], autoConnect: false,
    };
    await writeFile(t.stateFile, JSON.stringify(nextSeed, null, 2));
    await t.reapply();
    const res = await pending;
    assert.equal(res.ok, false);
    assert.match(res.error?.message ?? '', /重新加载|作废/);
    await sleep(100);
    const state = await t.state();
    assert.deepEqual(state.nodes.map((n) => n.name), ['demo']);
    assert.ok(state.subscription.warnings.includes(IPV6_WARNING), '旧流程不能在 allocatePorts 后清掉新实例 warnings');
    const disk = JSON.parse(await readFile(t.stateFile, 'utf8'));
    assert.ok(disk.warnings.includes(IPV6_WARNING), '旧流程不能把清理后的 warnings 写进磁盘');
  } finally { t.kill(); }
});

test('重载落在 ensureCore 下载：旧下载必须随 connectAbort 中止，不能等超时（PR15-04/06）', async () => {
  const t = await boot({ fakeCore: true, coreDownloadHangMs: 3000 });
  try {
    const pending = t.call({ action: 'connect' });
    await waitUntil(async () => (await t.runtimeProbe()).coreDownloadStarts >= 1, 8000, '进入 ensureCore 下载');
    const t0 = Date.now();
    await t.reapply();
    const res = await pending;
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.match(res.error?.message ?? '', /重新加载|作废/);
    assert.ok(elapsed < 700, `旧内核下载应在重载后立即中止而不是等 stub 超时（实际 ${elapsed}ms）`);
    await sleep(100);
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.equal(state.phase, 'idle');
    const probe = await t.runtimeProbe();
    assert.ok(probe.coreDownloadAborts >= 1, 'fetch 必须收到 abort signal');
  } finally { t.kill(); }
});


test('R-03 M13：重载落在 selectOnCore 的 await 后，旧流程不得改写新实例 selected/内存/磁盘', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', nodes: [demoNode, secondNode] });
  try {
    const connected = await t.call({ action: 'connect' }, 15_000);
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal((await t.state()).selected, 'demo');
    const before = await t.coreStats();
    await t.armSelectReload();
    const pending = t.call({ action: 'select', name: 'second' }, 15_000);
    const res = await pending;
    assert.equal(res.ok, false, '旧 select 必须失败');
    assert.match(res.error?.message ?? '', /插件已重新加载，本次操作已作废/);
    assert.notEqual(res.error?.code, 'tunnel-cancelled', '重载 stale 不能被误归为卸载取消');
    await sleep(100);
    const state = await t.state();
    assert.equal(state.selected, 'demo', '新实例内存 selected 必须保持旧值');
    const disk = await t.disk();
    assert.equal(disk.selected, 'demo', '磁盘 selected 必须保持旧值');
    assert.ok((await t.coreStats()).selects >= before.selects + 1, '旧实例确实调用了 selectOnCore 才被 stale 守卫拦下');
  } finally { t.kill(); }
});
