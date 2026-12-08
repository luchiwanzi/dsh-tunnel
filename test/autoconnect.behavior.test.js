// 自动连接的行为测试：每个用例在独立子进程里把插件真正跑起来，
// 通过 HTTP API 驱动，断言可观察的状态与磁盘内容。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers/tunnel-harness.js';

test('旧版 state.json 没有 autoConnect 字段时按关闭处理', async () => {
  const t = await boot({
    autoConnect: undefined,
    mutateState: (seed) => { delete seed.autoConnect; },
  });
  try {
    const s = await t.state();
    assert.equal(s.subscription.autoConnect, false, 'undefined 不能被当成开启');
  } finally { t.kill(); }
});

test('setAutoConnect 会落盘，并能被重新读回', async () => {
  const t = await boot({ autoConnect: false });
  try {
    const on = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(on.state.subscription.autoConnect, true, '内存里应变为 true');
    assert.equal((await t.disk()).autoConnect, true, '磁盘上应变为 true');

    const off = await t.call({ action: 'setAutoConnect', autoConnect: false });
    assert.equal(off.state.subscription.autoConnect, false);
    assert.equal((await t.disk()).autoConnect, false);
  } finally { t.kill(); }
});

test('setAutoConnect 只接受明确的 true', async () => {
  const t = await boot({ autoConnect: false });
  try {
    const r = await t.call({ action: 'setAutoConnect', autoConnect: 'yes' });
    assert.equal(r.state.subscription.autoConnect, false, '非布尔 true 不能被当成开启');
    assert.equal((await t.disk()).autoConnect, false);
  } finally { t.kill(); }
});

test('连接失败不会把 autoConnect 打开或关掉', async () => {
  const t = await boot({ autoConnect: true });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, false, '内核路径不存在，连接必然失败');
    assert.equal((await t.disk()).autoConnect, true, '失败不能改写开关');
    assert.equal((await t.state()).subscription.autoConnect, true);
  } finally { t.kill(); }
});

test('主动断开不会把 autoConnect 关掉', async () => {
  const t = await boot({ autoConnect: true });
  try {
    await t.call({ action: 'disconnect' });
    assert.equal((await t.disk()).autoConnect, true, '断开不等于「以后都别连」');
  } finally { t.kill(); }
});

test('开着自动连接但没有节点时，启动不发起连接', async () => {
  const t = await boot({ nodes: [], autoConnect: true });
  try {
    await t.wait(2200);  // 超过启动延迟
    const s = await t.state();
    assert.equal(s.connected, false);
    assert.equal(s.phase, 'idle', '没有可用节点时应停在 idle');
    assert.equal(s.lastError, null, '不该弹出需要订阅的报错');
  } finally { t.kill(); }
});

test('关着自动连接且有节点时，启动不发起连接', async () => {
  const t = await boot({ autoConnect: false });
  try {
    await t.wait(2200);
    const s = await t.state();
    assert.equal(s.connected, false);
    assert.equal(s.phase, 'idle');
  } finally { t.kill(); }
});

test('断开之后，排队中的连接必须作废（不能偷偷连上）', async () => {
  // 被审查指出的 P1：队列被占住时用户点断开，队列一空排队的 connect
  // 会把 cancelRequested 重置并一路连下去。
  const t = await boot({ autoConnect: false });
  try {
    // 占住队列。
    //
    // 不能用 127.0.0.1 的本地服务：SSRF 防护会在入队前就同步拒绝内部地址，
    // 订阅请求立刻返回，队列根本没被占住 —— 测的就不是竞态了。
    // 用不可路由的公网地址，请求会挂到超时，队列才真正被占住。
    const slow = t.call({ action: 'subscribe', url: 'http://8.8.8.8:9/sub' });
    await t.wait(150);

    const queued = t.call({ action: 'connect' });
    await t.wait(120);

    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.state.phase, 'idle');
    assert.equal(disc.state.connected, false);

    // 等订阅超时、队列空出来，排队任务真正执行完毕
    await Promise.race([slow, t.wait(25000)]);
    const queuedResult = await Promise.race([
      queued,
      t.wait(15000).then(() => ({ timedOut: true })),
    ]);
    assert.equal(queuedResult.timedOut, undefined, '排队中的连接必须自己结束');

    // 核心断言：以「已取消」结束，而不是继续走到内核缺失那一步。
    assert.equal(queuedResult.ok, false);
    assert.match(
      queuedResult.error?.message ?? '',
      /取消/,
      '用户点过断开，排队中的连接必须以「已取消」结束',
    );

    const after = await t.state();
    assert.equal(after.connected, false, '用户点了断开，最终就不能是已连接');
    assert.equal(after.phase, 'idle', '应停在 idle');
  } finally { t.kill(); }
});

test('没有断开时，连接照常执行到内核那一步（不能误伤正常路径）', async () => {
  const t = await boot({ autoConnect: false });
  try {
    const res = await t.call({ action: 'connect' });
    assert.equal(res.ok, false);
    assert.doesNotMatch(res.error?.message ?? '', /取消/, '没人点断开，不该报取消');
    assert.match(res.error?.message ?? '', /内核/, '应当走到内核那一步才失败');
  } finally { t.kill(); }
});

test('队列被占住时，切换开关依然立即落盘（不能排队）', async () => {
  // 审查实机证据 A：慢订阅占住队列时勾一下开关，1 秒后磁盘仍是旧值。
  // 开关只是偏好写入，不碰运行时，排队只会让它拖在别人后面。
  const t = await boot({ autoConnect: true });
  try {
    // 不可路由地址占住队列（127.0.0.1 会被 SSRF 提前拒绝，占不住）
    const slow = t.call({ action: 'subscribe', url: 'http://8.8.8.8:9/sub' });
    await t.wait(150);

    const started = Date.now();
    const res = await t.call({ action: 'setAutoConnect', autoConnect: false });
    const elapsed = Date.now() - started;

    assert.equal(res.state.subscription.autoConnect, false);
    assert.equal((await t.disk()).autoConnect, false, '开关必须立即落盘，不能等队列清空');
    assert.ok(elapsed < 500, '切换开关不能被慢任务拖住，实测 ' + elapsed + 'ms');

    await Promise.race([slow, t.wait(25000)]);
  } finally { t.kill(); }
});

test('连接失败之后，排队中的连接不能被误判为「已取消」', async () => {
  // 审查实机证据 B：内核路径写错 → 第一次失败 → 第二次直接回「连接已取消」。
  // 根因是失败清理也走 teardownRuntime，而代号当时在那里递增。
  const t = await boot({ autoConnect: false });
  try {
    // 连点两次「连接」，必须在同一 tick 内发出。
    //
    // 分别 await 两次是测不出来的：第一条消息处理完时，微任务队列已经排空、
    // 第一次连接也已失败收尾，第二次拿到的就是新代号，永远不会撞上。
    const [r1, r2] = await t.callBatch([{ action: 'connect' }, { action: 'connect' }]);

    assert.equal(r1.ok, false, '内核不存在，第一次必然失败');
    assert.equal(r2.ok, false, '第二次同样失败');
    assert.doesNotMatch(
      r2.error?.message ?? '',
      /取消/,
      '用户没点断开，第二次连接必须真的去试，而不是报「已取消」',
    );
    assert.match(r2.error?.message ?? '', /内核/, '应当走到内核那一步才失败');
  } finally { t.kill(); }
});

test('启动延迟内点断开，自动连接不能再发起', async () => {
  // 审查实机证据 C：autoConnect=true 启动 → 300ms 断开 → 4 秒后自己连上了。
  // 根因是代号写进了定时器回调里，读到的已经是递增后的新值。
  const t = await boot({ autoConnect: true });
  try {
    await t.wait(300);   // 仍在 AUTO_CONNECT_DELAY_MS(1200) 之内
    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.state.phase, 'idle');

    await t.wait(4000);  // 远超过自动连接延迟
    const after = await t.state();
    assert.equal(after.phase, 'idle', '用户已经断开，自动连接不能再发起');
    assert.equal(after.connected, false);
    assert.equal(after.lastError, null, '不该留下任何连接错误的痕迹');
  } finally { t.kill(); }
});
