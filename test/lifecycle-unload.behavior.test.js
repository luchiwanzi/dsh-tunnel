// 卸载/宿主 dispose 生命周期行为测试（U2/U3/U7/U10/U11）。
// 这些窗口都需要可控延迟，不能用固定短 sleep 碰运气；超时阈值按生产常量 5s 留足余量。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const IMPORT_YAML = [
  'proxies:',
  '  - name: after-unload',
  '    type: ss',
  '    server: 1.2.3.4',
  '    port: 8388',
  '    cipher: aes-128-gcm',
  '    password: x',
  '',
].join('\n');
const secondNode = { ...demoNode, name: 'second' };

async function waitUntil(check, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(20);
  }
  throw new Error(`等待${label}超时`);
}

test('卸载清理：宿主代理 dispose 永不落定，connect 等遗留清理也必须超时后恢复（U2）', async () => {
  const t = await boot({ fakeCore: true, leftoverProxyDisposeDelayMs: 30_000, egress: 'ok' });
  try {
    await t.reapply();
    await sleep(20);
    const res = await t.call({ action: 'connect' }, 15_000);
    assert.equal(res.ok, true, JSON.stringify(res));
    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    const probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, `http://127.0.0.1:${state.port}`, '恢复后必须建立新代理 env');
    assert.equal(probe.disposed, false);
  } finally { t.kill(); }
});

test('卸载清理：已连接时 dispose 挂起，shutdown 有界返回，env 恢复且 config 删除（U2/U3）', async () => {
  const t = await boot({ fakeCore: true, proxyDisposeDelayMs: 30_000, egress: 'ok' });
  try {
    const before = await t.runtimeProbe();
    const connected = await t.call({ action: 'connect' });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    const port = (await t.state()).port;
    assert.equal((await t.runtimeProbe()).httpProxy, `http://127.0.0.1:${port}`);
    assert.equal(existsSync(path.join(t.dir, 'config.yaml')), true);

    const shutdown = await t.shutdown(15_000);
    assert.equal(shutdown.ok, true);
    const probe = await t.runtimeProbe();
    assert.equal(probe.disposed, true);
    assert.equal(probe.connected, false);
    assert.equal(probe.phase, 'idle', '卸载后不能残留 connected/stopping phase');
    assert.equal(probe.lastError, null);
    assert.equal(probe.httpProxy, before.httpProxy, 'dispose 超时后 env 必须兜底恢复');
    assert.equal(probe.httpsProxy, before.httpsProxy);
    assert.equal(probe.hasProxyDispose, false);
    assert.equal(existsSync(path.join(t.dir, 'config.yaml')), false, '超时放行后仍必须删 config');
  } finally { t.kill(); }
});

test('卸载清理：dispose 超时后迟到恢复不能覆盖新连接 env（U2/PR15-02）', async () => {
  const t = await boot({ fakeCore: true, proxyDisposeDelayMs: 7_000, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const port1 = (await t.state()).port;

    const disconnected = await t.call({ action: 'disconnect' }, 15_000);
    assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    assert.equal((await t.state()).phase, 'idle');

    const second = await t.call({ action: 'connect' }, 6_000);
    assert.equal(second.ok, true, JSON.stringify(second));
    const state = await t.state();
    const port2 = state.port;
    assert.notEqual(port2, port1);

    await waitUntil(async () => (await t.runtimeProbe()).proxyDisposeCompletions >= 1, '旧 dispose 迟到完成', 10_000);
    await sleep(50);
    const probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, `http://127.0.0.1:${port2}`, '迟到的旧 dispose 不能把新连接 env 恢复成旧值');
    assert.equal(probe.httpsProxy, `http://127.0.0.1:${port2}`);
    assert.equal((await t.state()).connected, true);
  } finally { t.kill(); }
});

test('已连接卸载：phase/connected/lastError 必须自洽回到 idle（U3）', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    const connected = await t.call({ action: 'connect' });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    const shutdown = await t.shutdown(3_000);
    assert.equal(shutdown.ok, true);
    const probe = await t.runtimeProbe();
    assert.equal(probe.phase, 'idle');
    assert.equal(probe.connected, false);
    assert.equal(probe.lastError, null);
    assert.equal(probe.disposed, true);
  } finally { t.kill(); }
});

test('卸载落在 waitForPendingCleanup 窗口：旧 connect 不得开始下载或写 error（U10 W1）', async () => {
  const t = await boot({ fakeCore: true, coreDownloadHangMs: 2_000, leftoverProxyDisposeDelayMs: 400, egress: 'ok' });
  try {
    await t.reapply();
    await sleep(20);
    const pending = t.call({ action: 'connect' }, 6_000);
    await sleep(80);
    const shutdown = await t.shutdown(2_500);
    assert.equal(shutdown.ok, true);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    assert.match(res.error?.message ?? '', /插件已卸载/);
    await sleep(100);
    const probe = await t.runtimeProbe();
    assert.equal(probe.disposed, true);
    assert.equal(probe.phase, 'idle');
    assert.equal(probe.lastError, null);
    assert.equal(probe.coreDownloadStarts, 0, '卸载后不得启动内核下载');
    assert.equal(probe.fetchCalls, 0);
    assert.equal((await t.coreStats()).spawns, 0);
  } finally { t.kill(); }
});

test('卸载落在 teardownRuntime 窗口：旧 connect 不得开始下载或写 error（U10 W2）', async () => {
  const t = await boot({ fakeCore: true, coreDownloadHangMs: 2_000, leftoverProxyDisposeDelayMs: 600, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' }, 6_000);
    await sleep(150);
    const shutdown = await t.shutdown(2_500);
    assert.equal(shutdown.ok, true);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    assert.match(res.error?.message ?? '', /插件已卸载/);
    await sleep(100);
    const probe = await t.runtimeProbe();
    assert.equal(probe.disposed, true);
    assert.equal(probe.phase, 'idle');
    assert.equal(probe.lastError, null);
    assert.equal(probe.coreDownloadStarts, 0, '卸载后不得启动内核下载');
    assert.equal(probe.fetchCalls, 0);
    assert.equal((await t.coreStats()).spawns, 0);
  } finally { t.kill(); }
});

test('卸载后排队中的 import 必须取消，不能改内存或磁盘（U11）', async () => {
  const t = await boot({ fakeCore: true, slowCheckMs: 800, egress: 'ok' });
  try {
    const connecting = t.call({ action: 'connect' }, 5_000);
    await sleep(150);
    const importing = t.call({ action: 'import', content: IMPORT_YAML }, 5_000);
    await sleep(80);
    const shutdown = await t.shutdown(2_500);
    assert.equal(shutdown.ok, true);
    const [connected, imported] = await Promise.all([connecting, importing]);
    assert.equal(connected.ok, false);
    assert.equal(connected.error?.code, 'tunnel-cancelled');
    assert.equal(imported.ok, false);
    assert.equal(imported.error?.code, 'tunnel-cancelled', JSON.stringify(imported));
    assert.match(imported.error?.message ?? '', /插件已卸载/);
    const disk = await t.disk();
    assert.deepEqual(disk.nodes.map((node) => node.name), ['demo']);
    assert.equal((await t.runtimeProbe()).disposed, true);
  } finally { t.kill(); }
});

test('卸载后旧 handler 的写操作与只读 state 都必须取消（U11）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    const shutdown = await t.shutdown(2_500);
    assert.equal(shutdown.ok, true);
    const imported = await t.call({ action: 'import', content: IMPORT_YAML }, 3_000);
    assert.equal(imported.ok, false);
    assert.equal(imported.error?.code, 'tunnel-cancelled');
    assert.match(imported.error?.message ?? '', /插件已卸载/);
    const read = await t.call({ action: 'state' }, 3_000);
    assert.equal(read.ok, false, '卸载后旧 handler 的只读请求也返回取消');
    assert.equal(read.error?.code, 'tunnel-cancelled');
    assert.deepEqual((await t.disk()).nodes.map((node) => node.name), ['demo']);

    await t.reapply();
    const state = await t.state();
    assert.deepEqual(state.nodes.map((node) => node.name), ['demo'], '旧 import 不能写进重新加载后的实例');
  } finally { t.kill(); }
});

test('卸载落在 in-flight select：请求取消且磁盘选中节点不变（U11）', async () => {
  const t = await boot({ fakeCore: true, selectDelayMs: 900, nodes: [demoNode, secondNode], egress: 'ok' });
  try {
    const connected = await t.call({ action: 'connect' }, 5_000);
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal((await t.state()).selected, 'demo');

    const selecting = t.call({ action: 'select', name: 'second' }, 5_000);
    await waitUntil(async () => (await t.coreStats()).selects >= 2, '进入 in-flight selectOnCore');
    const shutdown = await t.shutdown(2_500);
    assert.equal(shutdown.ok, true);
    const res = await selecting;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    assert.equal((await t.disk()).selected, 'demo', '在途 select 不能在卸载后落盘');
    assert.equal((await t.runtimeProbe()).disposed, true);
  } finally { t.kill(); }
});

test('卸载落在 in-flight setIpv6 写盘：盘面保持旧值并返回取消（U11）', async () => {
  const t = await boot({ nodes: [demoNode], stateWriteDelayMs: 1_200 });
  try {
    const pending = t.call({ action: 'setIpv6', ipv6: true }, 6_000);
    // 候选状态在写盘成功前不发布到公共 state；等测试注入的写盘开始探针，
    // 而不是等内存里的 ipv6 变化（那会变成“写成功后”才返回）。
    await waitUntil(async () => (await t.runtimeProbe()).stateWrites >= 1, 'in-flight setIpv6 进入写盘');
    assert.equal((await t.state()).subscription.ipv6, false, '写盘成功前不能把候选 ipv6 发布到内存');
    const shutdown = await t.shutdown(2_500);
    assert.equal(shutdown.ok, true);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
    const disk = await t.disk();
    assert.equal(disk.ipv6, false, '卸载时 in-flight setIpv6 的写盘必须被阻止');
    assert.equal((await t.runtimeProbe()).disposed, true);
  } finally { t.kill(); }
});

test('旧连接 cleanup 晚于新 install：旧 dispose 不得清掉新连接 env（U7/F1）', async () => {
  const t = await boot({
    fakeCore: true,
    proxyInstallDelayMs: 100,
    coreWaitForExitMs: 1_900,
    egress: 'ok',
  });
  try {
    const before = await t.runtimeProbe();
    const oldConnect = t.call({ action: 'connect' }, 8_000);
    let oldSettled = false;
    const oldResult = oldConnect.then((result) => {
      oldSettled = true;
      return result;
    });
    await waitUntil(async () => (await t.runtimeProbe()).proxyInstalls >= 1, '旧连接的 install 开始');
    await t.crashCore(0);
    // 等 failFromCoreExit 的清理落定、旧连接进入 cleanupStaleConnect 的 waitForExit。
    // 同实例的 connect 会被 taskQueue 串行挡住；必须热重载重置队列后才能让新
    // install 越过旧 cleanup，真正命中代理归属守卫（U7）。
    await waitUntil(async () => {
      const probe = await t.runtimeProbe();
      const stats = await t.coreStats();
      return stats.waits >= 1 && probe.hasCoreHandle === false && probe.phase === 'error';
    }, '旧连接进入 waitForExit 且 failFromCoreExit 已落定');
    await t.reapply();

    const freshConnect = t.call({ action: 'connect' }, 8_000);
    const fresh = await freshConnect;
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.equal(oldSettled, false, '新连接必须先于旧 cleanup 完成，才算命中归属守卫竞态窗口');
    const failed = await oldResult;
    assert.equal(failed.ok, false, '旧连接必须因内核退出而失败');
    assert.match(failed.error?.message ?? '', /mihomo 已退出/);

    const state = await t.state();
    assert.equal(state.connected, true);
    const expectedEnv = `http://127.0.0.1:${state.port}`;
    let probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, expectedEnv, '旧 dispose 不得把新连接 env 恢复回旧值');
    assert.equal(probe.httpsProxy, expectedEnv);
    assert.equal(probe.httpProxyUpper, expectedEnv, '真实宿主可能同时改写大写 HTTP_PROXY，必须一并核对');
    assert.equal(probe.httpsProxyUpper, expectedEnv, '真实宿主可能同时改写大写 HTTPS_PROXY，必须一并核对');
    assert.ok(probe.proxyDisposes >= 1, '旧 cleanup 的代理 dispose 必须真正执行，不能因归属不匹配被跳过（F1）');
    assert.ok(probe.proxyDisposeCompletions >= 1, '旧代理 dispose 必须完成');

    // F1 漏检点延伸：重连后必须再断开，验证 env 回到连接前值而不是旧端口。
    const disconnected = await t.call({ action: 'disconnect' }, 6_000);
    assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    const afterDisconnect = await t.state();
    assert.equal(afterDisconnect.connected, false);
    assert.equal(afterDisconnect.phase, 'idle');
    probe = await t.runtimeProbe();
    assert.equal(probe.httpProxy, before.httpProxy, '断开后 http_proxy 必须回到连接前值，不能指向已关闭的旧端口');
    assert.equal(probe.httpsProxy, before.httpsProxy, '断开后 https_proxy 必须回到连接前值');
    assert.equal(probe.httpProxyUpper, before.httpProxyUpper, '断开后 HTTP_PROXY 必须回到连接前值');
    assert.equal(probe.httpsProxyUpper, before.httpsProxyUpper, '断开后 HTTPS_PROXY 必须回到连接前值');
    assert.equal(existsSync(path.join(t.dir, 'config.yaml')), false, '断开后 config.yaml 必须删除');
  } finally { t.kill(); }
});

test('F4 迟到的旧实例 disposer 不能 teardown 新实例', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal((await t.runtimeProbe()).disposed, false);

    // 宿主热重载：同一模块上 apply 新实例；旧实例的 effect scope 尚未回收。
    await t.reapply();
    await t.wait(100);
    let probe = await t.runtimeProbe();
    assert.equal(probe.applyInstances, 2);
    assert.equal(probe.disposed, false);
    assert.equal((await t.state()).connected, false, '新实例从 idle 开始');

    // 旧实例的 disposer 迟到：只调用第 0 次 apply 收集到的 disposers。
    const late = await t.shutdown(3_000, 0);
    assert.equal(late.ok, true, JSON.stringify(late));
    await t.wait(100);
    probe = await t.runtimeProbe();
    assert.equal(probe.disposed, false, '迟到的旧 disposer 不能把新实例标记为已卸载');
    const alive = await t.call({ action: 'state' }, 3_000);
    assert.equal(alive.ok, true, '新实例的 state 请求必须继续可用');
    assert.equal(alive.state.connected, false);
    assert.equal(alive.state.phase, 'idle');
    const connectAgain = await t.call({ action: 'connect' }, 5_000);
    assert.equal(connectAgain.ok, true, JSON.stringify(connectAgain));

    // 新实例自己的 disposer 仍必须能正常卸载（不能把正常卸载也挡掉）。
    const current = await t.shutdown(3_000, 1);
    assert.equal(current.ok, true, JSON.stringify(current));
    probe = await t.runtimeProbe();
    assert.equal(probe.disposed, true);
    assert.equal(probe.connected, false);
    assert.equal(probe.phase, 'idle');
    const rejected = await t.call({ action: 'state' }, 3_000);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error?.code, 'tunnel-cancelled');
  } finally { t.kill(); }
});

test('F4 宿主先回收旧实例再 apply：新实例仍能正常卸载与使用', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const oldShutdown = await t.shutdown(3_000, 0);
    assert.equal(oldShutdown.ok, true, JSON.stringify(oldShutdown));
    assert.equal((await t.runtimeProbe()).disposed, true);

    await t.reapply();
    await t.wait(100);
    assert.equal((await t.runtimeProbe()).disposed, false);
    const connected = await t.call({ action: 'connect' }, 5_000);
    assert.equal(connected.ok, true, JSON.stringify(connected));
    const current = await t.shutdown(3_000, 1);
    assert.equal(current.ok, true, JSON.stringify(current));
    assert.equal((await t.runtimeProbe()).disposed, true);
  } finally { t.kill(); }
});

test('R-05：installProxy 返回后第二微任务卸载，局部代理句柄必须恰好释放一次并恢复 env', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok', shutdownOnProxyInstall: true });
  try {
    const before = await t.runtimeProbe();
    const result = await t.call({ action: 'connect' }, 8_000);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'tunnel-cancelled', JSON.stringify(result));
    await t.wait(80);
    const probe = await t.runtimeProbe();
    assert.equal(probe.proxyInstalls, 1, '必须确实安装了代理才能命中窗口');
    assert.equal(probe.proxyDisposes, 1, '局部代理句柄必须被释放且只释放一次');
    assert.equal(probe.proxyDisposeCompletions, 1);
    assert.equal(probe.hasProxyDispose, false);
    assert.equal(probe.httpProxy, before.httpProxy, '卸载后 http_proxy 必须回到安装前基线');
    assert.equal(probe.httpsProxy, before.httpsProxy, '卸载后 https_proxy 必须回到安装前基线');
    assert.equal(probe.disposed, true);
    assert.equal(probe.phase, 'idle');
  } finally { t.kill(); }
});
