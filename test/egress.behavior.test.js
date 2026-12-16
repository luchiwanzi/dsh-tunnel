// 连接成功后的出口探测（P2 假连接修复）行为测试。
//
// 背景：内核启动成功 + 代理组就绪 ≠ 流量真的出得去。实测 IPv6 字面量节点 +
// `ipv6:false`：内核正常、代理组正常、所有代理请求 502，而界面显示「已连接」。
// 自动连接场景下用户根本不在设置页，「绿灯但打不开网页」可以挂一整天。
//
// 这些用例需要一个能走到「已连接」分支的假内核（真内核的管道 stdio 在受限
// 沙箱里 EPERM），见 helpers/worker-entry.js 的 fakeCore；出口网络也由测试桩
// 控制，因此不依赖真实外网，结果稳定。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForState(t, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await t.state();
    if (predicate(last)) return last;
    await sleep(50);
  }
  return last;
}

const v6Node = {
  name: 'v6-node',
  type: 'ss',
  server: '2001:db8::1',
  port: 8388,
  cipher: 'aes-128-gcm',
  password: 'x',
};
const secondNode = {
  name: 'second',
  type: 'ss',
  server: '127.0.0.2',
  port: 8388,
  cipher: 'aes-128-gcm',
  password: 'x',
};
// A1：第四轮真实节点测试证明这条警告是准确的，用用例把文案锁住，
// 否则将来改文案/改判定会无声失效。
const IPV6_WARNING = '有 1 个 IPv6 字面量节点，但未启用 IPv6，这些节点可能连不上（设置页可开启）';

test('连接成功后自动检测出口：结果为 ok，记录出口 IP，且一次连接只探测一次', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.state.phase, 'connected');
    const s = await waitForState(t, (x) => x.egress?.status === 'ok');
    assert.equal(s.egress.status, 'ok');
    assert.equal(s.egress.message, null);
    assert.equal(s.exitIp, '198.51.100.9');
    assert.equal(await t.egressCalls(), 1, '每次连接只探测一次，不能变成轮询');
  } finally {
    t.kill();
  }
});

test('已连接但出口不通：连接保持 connected，状态降级为 failed 并带出可操作提示', async () => {
  const t = await boot({ fakeCore: true, egress: 'fail', nodeDelay: false });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true, '内核与代理组就绪，连接本身必须成功');
    assert.equal(res.state.connected, true);
    const s = await waitForState(t, (x) => x.egress?.status === 'failed');
    assert.equal(s.phase, 'connected', '不能把已经建立的连接翻成失败');
    assert.equal(s.connected, true);
    assert.equal(s.lastError, null, 'lastError 只属于 error 阶段，不能被出口失败污染');
    assert.match(s.egress.message, /未通过内核延迟测试/, '节点级延迟测试失败时要说清是节点不可达');
    // A3：message 不再自带「出口检测失败：」前缀，前缀由状态行/界面标题提供；
    // 否则界面会出现「出口检测未通过: 出口检测失败：…」的重复。
    assert.doesNotMatch(s.egress.message, /^出口检测失败：/, 'message 不应重复界面标题的前缀');
    const tool = await t.tool({ action: 'status' });
    assert.equal(tool.ok, true);
    assert.match(tool.message, /出口检测失败/, '智能体读到的状态行也要带出出口失败');
    assert.match(tool.message, /已连接/);
  } finally {
    t.kill();
  }
});

test('IPv6 字面量节点 + 未启用 IPv6：既有警告保留，出口失败提示点名 IPv6', async () => {
  const t = await boot({ fakeCore: true, nodes: [v6Node], egress: 'fail', nodeDelay: false });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const s = await waitForState(t, (x) => x.egress?.status === 'failed');
    assert.ok(s.subscription.warnings.includes(IPV6_WARNING), 'A1：这条警告的文案必须被用例锁定');
    assert.match(s.egress.message, /IPv6/, '出口失败提示要把「IPv6 未启用」当成可执行原因');
    assert.equal(s.exitIp, null);
  } finally {
    t.kill();
  }
});

test('出口探测不阻塞连接返回：探测悬挂时 connect 仍然快速成功', async () => {
  const t = await boot({ fakeCore: true, egress: 'hang' });
  try {
    const started = Date.now();
    const res = await t.call({ action: 'connect' });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, true);
    // 探针若挂在 connect 上要 30s+；这里给 5s 余量覆盖 CI 冷启动的抖动。
    assert.ok(elapsed < 5000, `连接返回不应等待出口探测（实际 ${elapsed}ms）`);
    assert.equal(res.state.egress.status, 'checking', '探测进行中要能通过状态观察到');
    await t.call({ action: 'disconnect' });
    const s = await t.state();
    assert.equal(s.connected, false);
    assert.equal(s.egress.status, 'unknown', '断开后不能残留上一轮的探测状态');
  } finally {
    t.kill();
  }
});

test('探测期间断开：迟到的成功结果不能把已断开的连接标成出口正常', async () => {
  const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 1200 });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true);
    assert.equal(res.state.egress.status, 'checking');
    await t.call({ action: 'disconnect' });
    await t.wait(1600);
    const s = await t.state();
    assert.equal(s.connected, false);
    assert.equal(s.egress.status, 'unknown', '迟到结果必须被 generation/epoch 作废');
    assert.equal(s.exitIp, null);
  } finally {
    t.kill();
  }
});

test('断开后重新连接会重新探测：上一轮的失败不能延续到新连接', async () => {
  const t = await boot({ fakeCore: true, egress: 'fail', nodeDelay: false });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.egress?.status === 'failed');
    const failedCalls = await t.egressCalls();
    assert.ok(failedCalls >= 1, '失败的探测也真的请求过出口服务');
    await t.call({ action: 'disconnect' });
    assert.equal((await t.state()).egress.status, 'unknown');

    await t.setEgressMode('ok');
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true);
    const s = await waitForState(t, (x) => x.egress?.status === 'ok');
    assert.equal(s.egress.status, 'ok');
    assert.equal(s.egress.message, null);
    assert.equal(s.exitIp, '198.51.100.9');
    const calls = await t.egressCalls();
    assert.ok(calls > failedCalls, `第二次连接必须重新探测（${failedCalls} → ${calls}）`);
  } finally {
    t.kill();
  }
});

test('切换节点后重新探测：旧节点的出口 IP 与成功结论必须作废', async () => {
  const t = await boot({ fakeCore: true, nodes: [demoNode, secondNode], egress: 'ok' });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.egress?.status === 'ok');
    assert.equal(await t.egressCalls(), 1);

    await t.setEgressMode('fail');
    const before = await t.egressCalls();
    const res = await t.call({ action: 'select', name: 'second' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const s = await waitForState(t, (x) => x.egress?.status === 'failed');
    assert.equal(s.selected, 'second');
    assert.equal(s.exitIp, null, '换节点后旧出口 IP 必须清掉');
    const after = await t.egressCalls();
    assert.ok(after > before, `换节点必须重新探测（${before} → ${after}）`);
  } finally {
    t.kill();
  }
});

test('手动「测试出口」与后台探测共用同一份 egress 状态', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.egress?.status === 'ok');

    await t.setEgressMode('fail');
    const failed = await t.call({ action: 'test' });
    assert.equal(failed.ok, false);
    assert.match(failed.error.message, /出口测试失败/);
    assert.equal((await t.state()).egress.status, 'failed');
    assert.equal((await t.state()).exitIp, null, '手动测试失败必须清掉旧出口 IP（C2）');

    await t.setEgressMode('ok');
    const ok = await t.call({ action: 'test' });
    assert.equal(ok.ok, true);
    assert.equal(ok.state.egress.status, 'ok');
    assert.equal(ok.state.exitIp, '198.51.100.9');
  } finally {
    t.kill();
  }
});

test('自动连接场景同样会标记出口失败（用户不在设置页也留得下证据）', async () => {
  const t = await boot({ fakeCore: true, autoConnect: true, egress: 'fail', nodeDelay: false });
  try {
    const s = await waitForState(t, (x) => x.connected === true && x.egress?.status === 'failed', 15000);
    assert.equal(s.connected, true, '自动连接必须真的连上');
    assert.equal(s.phase, 'connected');
    assert.equal(s.egress.status, 'failed');
    assert.match(s.egress.message, /未通过内核延迟测试/);
  } finally {
    t.kill();
  }
});

test('节点延迟正常但出口检测失败：提示说明可能是检测服务被拦，且不再让用户做同一个测试', async () => {
  const t = await boot({ fakeCore: true, egress: 'fail', nodeDelay: true });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, true);
    const s = await waitForState(t, (x) => x.egress?.status === 'failed');
    assert.equal(s.phase, 'connected', '误报不能把连接判成失败');
    assert.equal(s.connected, true);
    assert.match(s.egress.message, /检测服务/, '节点延迟正常时要指向检测服务/网络拦截');
    assert.doesNotMatch(s.egress.message, /可点「测试出口」复核/, '不能建议用户做同一条必然失败的测试');
    assert.match(s.egress.message, /忽略本提示/, '要让用户知道可以忽略这条提示');
  } finally {
    t.kill();
  }
});

test('连接根本没建立时不发起出口探测', async () => {
  const t = await boot({ fakeCore: false });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, false);
    const s = await t.state();
    assert.equal(s.connected, false);
    assert.equal(s.egress.status, 'unknown');
    assert.equal(s.exitIp, null);
    assert.equal(await t.egressCalls(), 0);
  } finally {
    t.kill();
  }
});

test('出口检测结果只存在于运行时，不写进 state.json', async () => {
  const t = await boot({ fakeCore: true, egress: 'fail', nodeDelay: false });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.egress?.status === 'failed');
    const disk = await t.disk();
    assert.equal(disk.egress, undefined, '对「此刻网络」的观察不是用户设置，不能落盘');
    assert.equal(disk.lastError, undefined, 'lastError 本来就不落盘');
  } finally {
    t.kill();
  }
});

test('出口检测：HTTP 5xx 与「三个服务依次回落」两条分支都要走到', async () => {
  // C1：假网络以前只有 ok/fail/hang，runEgressCheck 的 !response.ok 与多服务
  // 回落分支从未执行。http-502：三个服务全 502；fallback：第一个 502、第二个成功。
  const allFiveHundred = await boot({ fakeCore: true, egress: 'http-502' });
  try {
    await allFiveHundred.call({ action: 'connect' });
    const failed = await waitForState(allFiveHundred, (x) => x.egress?.status === 'failed');
    assert.match(failed.egress.message, /HTTP 502/);
    assert.equal(await allFiveHundred.egressCalls(), 3, '三个服务都必须尝试过');
  } finally {
    allFiveHundred.kill();
  }

  const fallback = await boot({ fakeCore: true, egress: 'fallback' });
  try {
    await fallback.call({ action: 'connect' });
    const ok = await waitForState(fallback, (x) => x.egress?.status === 'ok');
    assert.equal(ok.egress.status, 'ok');
    assert.equal(await fallback.egressCalls(), 2, '第一个服务失败后必须回落到第二个');
  } finally {
    fallback.kill();
  }
});

test('手动测试失败不能覆盖后台探测给出的可执行诊断（A5）', async () => {
  const t = await boot({ fakeCore: true, egress: 'fail', nodeDelay: true });
  try {
    await t.call({ action: 'connect' });
    const background = await waitForState(t, (x) => x.egress?.status === 'failed');
    assert.match(background.egress.message, /检测服务/, '前提：后台探测给出的是检测服务分支');

    const manual = await t.call({ action: 'test' });
    assert.equal(manual.ok, false);
    const after = (await t.state()).egress;
    assert.equal(after.status, 'failed');
    assert.match(after.message, /检测服务/, '手动失败也应复用 describeEgressFailure');
    assert.notEqual(
      after.message,
      'fetch failed: connect ECONNREFUSED 203.0.113.1:443',
      '不能被裸 fetch 错误覆盖（必须保留可执行诊断）',
    );
  } finally {
    t.kill();
  }
});

test('内核退出：phase=error、connected=false、端口与出口结论全部清空（C2）', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.egress?.status === 'ok');
    assert.equal((await t.state()).connected, true);

    await t.crashCore();
    const crashed = await waitForState(t, (x) => x.phase === 'error');
    assert.equal(crashed.connected, false);
    assert.match(crashed.lastError ?? '', /mihomo 已退出/);
    assert.equal(crashed.port, null);
    assert.equal(crashed.coreVersion, null);
    assert.equal(crashed.egress.status, 'unknown');
    assert.equal(crashed.exitIp, null);
  } finally {
    t.kill();
  }
});

test('热重载后旧实例迟到的出口结论不能污染新连接（B1：代号不能归零）', async () => {
  // 旧探测在重载前已经发出（slow-ok，700ms 后成功）。重载后新连接探测失败；
  // 若 apply() 把 generation/egressEpoch 归零，新连接会重新撞成同一组代号，
  // 旧实例迟到的 ok 就会被当成当前连接的结论（假 ok + 错出口 IP）。
  const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 700 });
  try {
    await t.call({ action: 'connect' });
    await t.wait(100);
    await t.reapply();
    await t.setEgressMode('fail');
    const second = await t.call({ action: 'connect' });
    assert.equal(second.ok, true, JSON.stringify(second));
    await waitForState(t, (x) => x.egress?.status === 'failed');

    // 旧探测在此后约 700ms 落定；等它过去。
    await t.wait(1200);
    const after = await t.state();
    assert.equal(after.egress.status, 'failed', '旧实例迟到的 ok 不能覆盖新连接');
    assert.equal(after.exitIp, null, '旧实例的出口 IP 不能写到新连接上');
  } finally {
    t.kill();
  }
});

test('选节点写盘失败时，旧节点的出口结论也必须先作废（D3）', async () => {
  const secondNode = {
    name: 'second',
    type: 'ss',
    server: '127.0.0.1',
    port: 8389,
    cipher: 'aes-128-gcm',
    password: 'x',
  };
  const t = await boot({ fakeCore: true, nodes: [demoNode, secondNode], egress: 'ok' });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.egress?.status === 'ok');
    assert.equal((await t.state()).exitIp, '198.51.100.9');
    await t.setEgressMode('fail');

    // 让 saveState 失败：把 state.json 换成同名目录。
    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);
    const res = await t.call({ action: 'select', name: 'second' });
    assert.equal(res.ok, false, '写盘失败必须如实报错');

    const justSelected = await t.state();
    assert.equal(justSelected.selected, 'second', '内核已经切到新节点');
    assert.equal(justSelected.exitIp, null, '旧节点的出口 IP 必须在写盘之前就作废');
    assert.notEqual(justSelected.egress.status, 'ok', '旧节点的 ok 结论不能留着');
    const failed = await waitForState(t, (x) => x.egress?.status === 'failed');
    assert.equal(failed.egress.status, 'failed', '重探测必须照常发生');
  } finally {
    t.kill();
  }
});


test('手动测试失败后，迟到的后台成功不能把结论翻回 ok（C3）', async () => {
  // testEgress 进入时必须递增 egressEpoch：否则它失败后，连接时启动、仍挂着的
  // 后台探测晚一点成功，会把 egress 从 failed 翻回 ok（变异删掉 ++ 可复现）。
  const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 900 });
  try {
    await t.call({ action: 'connect' });
    await t.wait(80); // 后台探测仍在飞
    await t.setEgressMode('fail');
    const failed = await t.call({ action: 'test' });
    assert.equal(failed.ok, false);
    assert.equal((await t.state()).egress.status, 'failed');

    await t.wait(1200); // 旧的后台 slow-ok 此时落定
    const after = await t.state();
    assert.equal(after.egress.status, 'failed', '迟到的后台 ok 不能覆盖手动测试结论');
    assert.equal(after.exitIp, null);
  } finally { t.kill(); }
});

test('内核退出清理与新连接竞态：旧清理不能删新 config 或清空新状态（P3-1）', async () => {
  // failFromCoreExit 在 await proxyDispose()/removeConfig() 期间会让出事件循环。
  // 用可注入的 dispose 延迟把这段拉长：内核崩溃后立刻断开+重连，旧的退出清理
  // 恢复时若没有 token 复核，会把新连接刚写好的 config.yaml 删掉，甚至把新状态
  // 写成 error。两个守卫（1712/1714）此前都没有用例。
  const t = await boot({ fakeCore: true, egress: 'ok', proxyDisposeDelayMs: 1200 });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    await waitForState(t, (x) => x.connected === true && x.egress?.status === 'ok');

    await t.crashCore(); // failFromCoreExit 进入，卡在 1200ms 的 proxyDispose 上
    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.ok, true);
    const again = await t.call({ action: 'connect' });
    assert.equal(again.ok, true, JSON.stringify(again));
    const connected = await waitForState(t, (x) => x.connected === true && x.egress?.status === 'ok');
    assert.ok(connected.port !== null);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '新连接已经写好 config.yaml');

    await t.wait(1600); // 旧的 failFromCoreExit 此时恢复
    const after = await t.state();
    assert.equal(after.connected, true, '旧清理不能把新连接清掉');
    assert.equal(after.phase, 'connected', '旧清理不能把新连接写成 error');
    assert.ok(after.port !== null, '旧清理不能把新连接的端口置空');
    assert.equal(after.lastError, null, '旧清理不能把新连接写成失败');
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '旧清理不能删掉新连接的 config.yaml');
  } finally { t.kill(); }
});


test('内核退出清理与新连接接管：旧清理不能把阶段写成 error（P3-1 第二守卫）', async () => {
  // 把 removeConfig() 拉长到 800ms：failFromCoreExit 在 1714 的 token 检查之后
  // 进入 removeConfig，期间用户点断开（generation 变化）。第二个 token 守卫若
  // 不存在，旧清理会在恢复后把新状态写成 error。用轮询捕捉这段瞬时错误。
  const t = await boot({ fakeCore: true, egress: 'ok', removeConfigDelayMs: 800 });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.connected === true && x.egress?.status === 'ok');

    await t.crashCore();
    await t.wait(100); // 旧清理应已进入 removeConfig 延迟窗口

    let discDone = false;
    const disc = t.call({ action: 'disconnect' }).finally(() => { discDone = true; });
    let sawError = false;
    while (!discDone) {
      const state = await t.state();
      if (state.phase === 'error' || /mihomo 已退出/.test(state.lastError ?? '')) sawError = true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await disc;
    const final = await t.state();
    assert.equal(sawError, false, '接管之后旧清理不能把阶段写成 error');
    assert.equal(final.phase, 'idle');
    assert.equal(final.lastError, null);
  } finally { t.kill(); }
});

test('手动测试进行中被断开：成功结论不能写进新状态（Q2）', async () => {
  // testEgress 的 current 守卫在 ok 分支是单点（failed 分支还有第二次 epoch
  // 复查）。慢探测期间断开会让 resetEgress() 递增 epoch；若 current 恒真，
  // 断开后仍会把 exitIp/egress=ok 写回，界面出现「未连接但出口正常」。
  const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 600 });
  try {
    await t.call({ action: 'connect' });
    await waitForState(t, (x) => x.connected === true && x.egress?.status === 'ok');
    assert.equal((await t.state()).exitIp, '198.51.100.9');

    const pending = t.call({ action: 'test' });
    await t.wait(100); // 探测仍在飞
    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.ok, true);
    await pending; // 探测返回；此时 current 必须为 false
    await t.wait(100);

    const after = await t.state();
    assert.equal(after.connected, false);
    assert.equal(after.exitIp, null, '断开后不能残留上一轮出口 IP');
    assert.notEqual(after.egress.status, 'ok', '断开后不能把出口结论写回 ok');
  } finally { t.kill(); }
});

test('热重载后手动出口测试的代号不能归零：旧成功结论不能覆盖新连接（M08）', async () => {
  // 后台探测同时有 generation 守卫；手动 testEgress 只看 egressEpoch。若 apply()
  // 把 egressEpoch 归零：旧实例启动后 connect+手动探测的 epoch=2；重载归零后
  // 新实例 connect+一次手动探测又会推到 epoch=2，旧的成功结论就在新连接
  // 已经出口失败时被当成当前结论翻回 ok。
  const t = await boot({ fakeCore: true, egress: 'slow-ok', egressDelayMs: 600 });
  try {
    await t.call({ action: 'connect' });
    const oldManual = t.call({ action: 'test' });
    await t.wait(100); // 旧手动探测仍在飞
    await t.setEgressMode('fail');
    await t.reapply();
    const second = await t.call({ action: 'connect' });
    assert.equal(second.ok, true, JSON.stringify(second));

    const failed1 = await t.call({ action: 'test' });
    assert.equal(failed1.ok, false, '前提：新连接的出口测试失败');
    await waitForState(t, (x) => x.egress?.status === 'failed');

    await oldManual; // 旧慢探测在此后返回
    await t.wait(100);
    const after = await t.state();
    assert.equal(after.egress.status, 'failed', '旧实例迟到的成功结论不能覆盖新连接的失败（M08）');
    assert.equal(after.exitIp, null, '新连接不能拿到旧实例的出口 IP');
  } finally {
    t.kill();
  }
});
