// 自动连接的行为测试：每个用例在独立 worker 线程里把插件真正跑起来，
// 通过 HTTP API 驱动，断言可观察的状态与磁盘内容。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { boot, demoNode } from './helpers/tunnel-harness.js';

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
  //
  // 占住队列的方式必须是可控的：以前用不可路由公网地址等真实网络超时，
  // 对端一旦秒回 RST 用例就红。现在用假内核把配置自检拖慢 900ms。
  const t = await boot({ autoConnect: false, fakeCore: true, slowCheckMs: 900 });
  try {
    const first = t.call({ action: 'connect' });
    await t.wait(150);

    const queued = t.call({ action: 'connect' });
    await t.wait(120);

    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.state.phase, 'idle');
    assert.equal(disc.state.connected, false);

    const firstResult = await first;
    assert.equal(firstResult.ok, false, '被断开的第一次连接必须结束');
    assert.match(firstResult.error?.message ?? '', /取消/, '第一次连接应被取消');
    assert.equal(firstResult.error?.code, 'tunnel-cancelled', '取消必须带独立错误码，供前端区分故障');

    const queuedResult = await queued;
    assert.equal(queuedResult.ok, false);
    assert.match(
      queuedResult.error?.message ?? '',
      /取消/,
      '用户点过断开，排队中的连接必须以「已取消」结束',
    );
    assert.equal(queuedResult.error?.code, 'tunnel-cancelled', '排队连接被取消也必须带独立错误码');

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
  // 用假内核的慢自检占住 taskQueue（不依赖真实网络）。
  const t = await boot({ autoConnect: true, fakeCore: true, slowCheckMs: 900 });
  try {
    const first = t.call({ action: 'connect' });
    await t.wait(150);

    const started = Date.now();
    const res = await t.call({ action: 'setAutoConnect', autoConnect: false });
    const elapsed = Date.now() - started;

    assert.equal(res.state.subscription.autoConnect, false);
    assert.equal((await t.disk()).autoConnect, false, '开关必须立即落盘，不能等队列清空');
    assert.ok(elapsed < 500, '切换开关不能被慢任务拖住，实测 ' + elapsed + 'ms');

    // 收尾：断开并等第一次连接退出，避免留下挂着的任务。
    await t.call({ action: 'disconnect' });
    await first;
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
    assert.notEqual(r2.error?.code, 'tunnel-cancelled', '没被取消的失败不能冒充取消');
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

test('开着自动连接且有节点时，启动会真的发起连接', async () => {
  // 上面几条只证明「不该连的时候没连」，还要有一条证明「该连的时候真的连了」。
  // 否则把 scheduleAutoConnect() 整个删掉，测试依然全绿 —— 主功能没有任何
  // 正向断言。内核路径固定不存在，所以「真的发起过」的证据是最后停在
  // error + 一句「内核」错误，而不是一直停在 idle。
  const t = await boot({ autoConnect: true });
  try {
    await t.wait(300);
    const early = await t.state();
    assert.equal(early.phase, 'idle', '延迟期内不该已经开跑');
    assert.equal(early.lastError, null);

    await t.wait(2600);
    const after = await t.state();
    assert.equal(after.connected, false);
    assert.equal(after.phase, 'error', '自动连接必须真的尝试过：内核不存在会留下 error');
    assert.match(after.lastError ?? '', /内核/, '错误应该停在「内核」这一步');
    assert.equal(after.subscription.autoConnect, true, '失败不能关掉开关');
    assert.equal((await t.disk()).autoConnect, true);
  } finally { t.kill(); }
});

test('写盘失败时 setAutoConnect 必须报错，不能谎报已保存', async () => {
  // 这个开关没有「本轮生效」的意义：它唯一的用途就是下次启动被读回来。
  // 写盘失败 = 这次点击什么也没做，如果接口还回 ok:true，用户会看到
  // 「已开启自动连接」，重启后又变回关闭 —— 设置自己丢了，且没有线索。
  const t = await boot({ autoConnect: false });
  try {
    // 把 state.json 换成同名目录：rename 覆盖目录在 Windows/Linux 都会失败，
    // 比 chmod 只读更可移植（Linux 上 rename 不看文件权限）。
    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);

    const res = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(res.ok, false, '写盘失败必须返回错误，不能回 ok:true');
    assert.match(res.error?.message ?? '', /自动连接/, '错误信息要说明是自动连接设置');

    const after = await t.state();
    assert.equal(after.subscription.autoConnect, false, '写不进去就必须回滚内存值，不能显示成已开启');
  } finally {
    await rm(t.stateFile, { recursive: true, force: true }).catch(() => {});
    t.kill();
  }
});

test('切换开关与选节点并发时，两次写入都必须落盘', async () => {
  // 自动连接开关是唯一不走 taskQueue 的状态写入（为了不被慢订阅拖住），
  // 于是它可能和选节点/订阅更新同时写 state.json。
  // 两条 rename 撞在同一个目标上会 EPERM；先取快照的那次后落盘会覆盖新值。
  // 这里同一个 tick 内并发发两个请求，逐个核对：接口不能失败，磁盘必须
  // 和内存一致。
  const second = { name: 'second', type: 'ss', server: '127.0.0.1', port: 8389, cipher: 'aes-128-gcm', password: 'x' };
  const t = await boot({ nodes: [demoNode, second], autoConnect: false });
  try {
    for (let i = 0; i < 40; i += 1) {
      const on = i % 2 === 0;
      const name = on ? 'second' : 'demo';
      const [toggle, select] = await t.callBatch([
        { action: 'setAutoConnect', autoConnect: on },
        { action: 'select', name },
      ]);
      assert.equal(toggle.ok, true, '第 ' + i + ' 轮：切换开关不能失败（' + (toggle.error?.message ?? '') + '）');
      assert.equal(select.ok, true, '第 ' + i + ' 轮：选节点不能失败（' + (select.error?.message ?? '') + '）');

      const mem = await t.state();
      const disk = await t.disk();
      assert.equal(disk.autoConnect, mem.subscription.autoConnect, '第 ' + i + ' 轮：开关在磁盘与内存必须一致');
      assert.equal(disk.selected, mem.selected, '第 ' + i + ' 轮：所选节点在磁盘与内存必须一致');
    }
  } finally { t.kill(); }
});

test('删除订阅不会把自动连接开关一起删掉', async () => {
  // clearSubscription 会重建整个 state 对象，漏一个字段就等于把用户设置静默删掉。
  // 12 项原用例从未调用 clear，也就没人发现 autoConnect 被漏掉。
  const t = await boot({ autoConnect: true });
  try {
    const res = await t.call({ action: 'clear' });
    assert.equal(res.ok, true);
    assert.equal(res.state.subscription.autoConnect, true, '删订阅不等于关掉自动连接');
    assert.equal((await t.disk()).autoConnect, true, '磁盘上也不能丢');
  } finally { t.kill(); }
});

test('智能体工具路径的 connect 同样必须在断开后作废', async () => {
  // dispatch 与 tools.register 的 execute 各写了一遍「入队时取代号」。
  // 行为测试原来只驱动 HTTP API，工具那一份写错了没有任何用例会发现。
  const t = await boot({ autoConnect: false, fakeCore: true, slowCheckMs: 900 });
  try {
    const first = t.call({ action: 'connect' });
    await t.wait(150);

    const queued = t.tool({ action: 'connect' });
    await t.wait(120);

    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.state.phase, 'idle');

    await first;
    let failure = null;
    try {
      await queued;
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, '排队中的工具连接必须结束');
    assert.match(failure.message, /取消/, '工具路径也必须以「已取消」结束，而不是继续去拉内核');
  } finally { t.kill(); }
});

test('写盘成功之前，内存里不能先出现新值', async () => {
  // 「先落盘、成功后再提交内存」这个不变量是所有并发分叉的根：只要内存可能
  // 提前变成新值，另一个并发写入就可能把还没落盘的值拍进快照 —— 写失败回滚
  // 之后磁盘留下 true、内存回到 false，界面报错、重启却自动连接。
  //
  // 这条用例与平台无关（不依赖 rename 失败）：并发读一次状态，看写盘期间
  // 内存里有没有提前出现 true。旧实现（先改内存再写盘）必然读到 true。
  const bulk = Array.from({ length: 300 }, (_, i) => ({
    name: 'bulk' + i,
    type: 'ss',
    server: '127.0.0.1',
    port: 8100 + i,
    cipher: 'aes-128-gcm',
    password: 'x',
  }));
  const t = await boot({ nodes: [demoNode, ...bulk], autoConnect: false });
  try {
    const [, during] = await t.callBatch([
      { action: 'setAutoConnect', autoConnect: true },
      { action: 'state' },
    ]);
    assert.equal(during.state.subscription.autoConnect, false, '写盘还没成功，内存不能先改');

    const after = await t.state();
    assert.equal(after.subscription.autoConnect, true, '写盘成功后必须已经提交到内存');
    assert.equal((await t.disk()).autoConnect, true);
  } finally { t.kill(); }
});

test('同一 tick 连点两下开关时，末次意图必须落盘', async () => {
  // 守护「先落盘、成功后再提交内存」带来的判据陷阱：
  // 写盘期间 state.autoConnect 还是旧值，如果拿它做「值没变就跳过」的判据，
  // 第二下（与旧值相同）会被当成重复而静默丢弃，第一下随后提交 —— 磁盘与
  // 用户最后一次点击相反，重启后会自己连上。
  const t = await boot({ autoConnect: false });
  try {
    for (let i = 0; i < 10; i += 1) {
      await t.call({ action: 'setAutoConnect', autoConnect: false });
      await t.wait(20);
      const [, second] = await t.callBatch([
        { action: 'setAutoConnect', autoConnect: true },
        { action: 'setAutoConnect', autoConnect: false },
      ]);
      assert.equal(second.state.subscription.autoConnect, false, '第 ' + i + ' 轮：第二下回包必须反映关闭');

      await t.wait(40);
      const mem = await t.state();
      const disk = await t.disk();
      assert.equal(mem.subscription.autoConnect, false, '第 ' + i + ' 轮：末次意图是关闭，内存必须是关闭');
      assert.equal(disk.autoConnect, false, '第 ' + i + ' 轮：末次意图是关闭，磁盘必须是关闭');
    }
  } finally { t.kill(); }
});

test('连续快速写盘 30 次，每一次都必须真的落盘', async () => {
  // 守护写盘链的串行与原子性：30 次写盘不能有任意一次失败，也不能有一次
  // 落盘的是上一次的内容（快照必须取在用自己的值那一刻）。
  //
  // 注意这**不是** rename 重试的用例：本机造不出「目标被瞬时占用」，这条
  // 用例里 rename 一次都不会 EPERM。重试分支由 test/atomic-write.test.js
  // 用注入的假 rename 真实覆盖。
  const t = await boot({ autoConnect: false });
  try {
    for (let i = 0; i < 30; i += 1) {
      const want = i % 2 === 0;
      const res = await t.call({ action: 'setAutoConnect', autoConnect: want });
      assert.equal(res.ok, true, '第 ' + i + ' 次写盘不能失败');
      assert.equal((await t.disk()).autoConnect, want, '第 ' + i + ' 次必须真的落盘');
    }
  } finally { t.kill(); }
});

test('同一 tick 内两次写入同一个值时，两次回包都必须是落盘后的值', async () => {
  // 守护 rememberAutoConnect 的早退分支：判据命中「链上已经有一条同值写入」
  // 时不能直接 return —— 那一刻 state.autoConnect 还是提交前的旧值，dispatch
  // 拿它构造回包，第二次回包就会与内存/磁盘相反：界面把复选框改回未勾选，
  // 磁盘却已经勾选，下次启动自己连上。
  for (const [from, to] of [[false, true], [true, false]]) {
    const t = await boot({ autoConnect: from });
    try {
      const [first, second] = await t.callBatch([
        { action: 'setAutoConnect', autoConnect: to },
        { action: 'setAutoConnect', autoConnect: to },
      ]);
      assert.equal(first.state.subscription.autoConnect, to, '第一次回包必须是新值');
      assert.equal(second.state.subscription.autoConnect, to, '第二次被并进同一条写入，回包仍必须是落盘后的值');

      const mem = (await t.state()).subscription.autoConnect;
      const disk = (await t.disk()).autoConnect;
      assert.equal(mem, to, '内存必须与回包一致');
      assert.equal(disk, to, '磁盘必须与回包一致');
    } finally { t.kill(); }
  }
});

test('写盘失败之后，后续写盘仍然能成功', async () => {
  // 守护 saveChain 的错误隔离：链条只承载顺序、不承载错误。
  // 如果写成 saveChain = run（不吞错），一次失败会让之后每一次都失败。
  const t = await boot({ autoConnect: false });
  try {
    const { rm, mkdir } = await import('node:fs/promises');
    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);

    const failed = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(failed.ok, false, '目标不可写时必须报错');

    // 恢复可写，后续写入必须恢复正常
    await rm(t.stateFile, { recursive: true, force: true });
    const ok = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(ok.ok, true, '一次失败之后，后续写盘必须能成功');
    assert.equal((await t.disk()).autoConnect, true);
  } finally {
    const { rm } = await import('node:fs/promises');
    await rm(t.stateFile, { recursive: true, force: true }).catch(() => {});
    t.kill();
  }
});

test('写盘失败后重试同一个值，不能被当成重复跳过', async () => {
  // 守护失败路径的待提交值清理：写盘失败时若不清理 pendingAutoConnectValue，
  // 下一次同值点击会被误判为「已经是这个值」而直接返回，用户以为点了没反应。
  const t = await boot({ autoConnect: false });
  try {
    const { rm, mkdir } = await import('node:fs/promises');
    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);

    const first = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(first.ok, false, '第一次必须失败');

    await rm(t.stateFile, { recursive: true, force: true });
    const second = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(second.ok, true, '恢复可写后，重试同一个值必须真的写盘');
    assert.equal((await t.disk()).autoConnect, true);
  } finally {
    const { rm } = await import('node:fs/promises');
    await rm(t.stateFile, { recursive: true, force: true }).catch(() => {});
    t.kill();
  }
});

test('一次写盘失败不能让它后面的每一次都失败', async () => {
  // 守护 saveState 的链条错误隔离：链条只承载顺序、不承载错误。
  // 若写成 saveChain = run（不吞错），一次失败会让之后排队的每一次写盘
  // 都直接失败 —— 用户从一次瞬时占用里就再也存不进任何设置。
  //
  // 这里走 select（它会 state.selected = name 然后 saveState()），
  // 与 setAutoConnect 的 rememberAutoConnect 是两条不同的写入路径。
  const second = { name: 'second', type: 'ss', server: '127.0.0.1', port: 8389, cipher: 'aes-128-gcm', password: 'x' };
  const t = await boot({ nodes: [demoNode, second], autoConnect: false });
  try {
    const { rm, mkdir } = await import('node:fs/promises');
    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);

    const failed = await t.call({ action: 'select', name: 'second' });
    assert.equal(failed.ok, false, '目标不可写时选节点必须报错');

    // 恢复可写：后续的写盘必须恢复正常，而不是被前一次失败永久带崩
    await rm(t.stateFile, { recursive: true, force: true });
    const ok = await t.call({ action: 'select', name: 'second' });
    assert.equal(ok.ok, true, '一次失败之后，后续写盘必须能成功');
    assert.equal((await t.disk()).selected, 'second', '后续写入必须真的落盘');
  } finally {
    const { rm } = await import('node:fs/promises');
    await rm(t.stateFile, { recursive: true, force: true }).catch(() => {});
    t.kill();
  }
});

// ---- state.json 读不出来时的写盘保护 ----
//
// ready 会把 loadState 的失败也吃掉（catch 里只记 lastError），失败同样「结束」。
// 这时 state 是 apply() 重置后的空对象：任何一次写盘都会把磁盘上还能救回来的
// nodes / subscriptionUrl / selected 一起抹掉，接口却回 ok:true。
// 判断依据不是「ready 结束了」，而是 stateLoaded —— 只有真的读过磁盘才允许写。

const BROKEN_STATE = '{ this is not json';

async function bootWithBrokenState() {
  const t = await boot({ nodes: [demoNode], autoConnect: false });
  await writeFile(t.stateFile, BROKEN_STATE);
  await t.reapply();
  await t.wait(400);
  return t;
}

test('state.json 读不出来时，自动连接开关必须拒绝写盘，磁盘原样保留', async () => {
  const t = await bootWithBrokenState();
  try {
    const failure = await t.state();
    assert.equal(failure.phase, 'error', '前提：读取失败必须被标记出来');

    const res = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(res.ok, false, '读不出磁盘时必须报错，不能回 ok:true');
    assert.match(res.error?.message ?? '', /本地状态读取失败/, '错误要说清是读取失败');
    // 真正的破坏是「用空状态覆盖」：文件内容必须一个字节都没动。
    assert.equal(await readFile(t.stateFile, 'utf8'), BROKEN_STATE, '磁盘上的原文件必须原样保留');
  } finally { t.kill(); }
});

test('state.json 读不出来时，删除订阅仍能恢复（不能被锁死）', async () => {
  const t = await bootWithBrokenState();
  try {
    const res = await t.call({ action: 'clear' });
    assert.equal(res.ok, true, '删除订阅是用户明确的重置意图，必须放行');
    const disk = await t.disk();
    assert.deepEqual(disk.nodes, [], '清空后的磁盘必须是合法 state.json');
    assert.equal(res.state.phase, 'idle', '自救成功后不该继续显示读取失败');

    // 自救必须真的救活：如果只是「这一次放行」而 stateLoaded 仍是 false，
    // 用户清理完磁盘再点开关还是被拒绝，等于没救。
    const toggle = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(toggle.ok, true, '恢复之后设置必须能正常保存');
    assert.equal((await t.disk()).autoConnect, true, '恢复之后的写盘必须真的落盘');
  } finally { t.kill(); }
});

test('state.json 读不出来时，重新导入仍能恢复（不能被锁死）', async () => {
  const t = await bootWithBrokenState();
  try {
    const res = await t.call({
      action: 'import',
      content: [
        'proxies:',
        '  - name: imported',
        '    type: ss',
        '    server: 1.2.3.4',
        '    port: 8388',
        '    cipher: aes-128-gcm',
        '    password: x',
        '',
      ].join('\n'),
    });
    assert.equal(res.ok, true, '导入带来的是一份完整的订阅，必须放行');
    const disk = await t.disk();
    assert.equal(disk.nodes.length, 1, '导入后的节点必须真的落盘');
    assert.equal(disk.selected, 'imported');
    assert.equal(res.state.phase, 'idle', '自救成功后不该继续显示读取失败');

    // 同上：导入之后必须能继续改设置，而不是继续被锁住。
    const toggle = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(toggle.ok, true, '恢复之后设置必须能正常保存');
    assert.equal((await t.disk()).autoConnect, true, '恢复之后的写盘必须真的落盘');
  } finally { t.kill(); }
});

test('读盘失败时 setAutoConnect(false) 也必须报错，不能回 ok:true（D2）', async () => {
  // 同值早退原本排在 stateLoaded 守卫之前：state 停在默认 false，于是
  // setAutoConnect(false) 直接回 ok:true，而磁盘一个字节没动 —— 同一个 API
  // 对 true / false 给出两种口径。
  const t = await bootWithBrokenState();
  try {
    const failure = await t.state();
    assert.equal(failure.phase, 'error', '前提：读取失败必须被标记出来');

    const res = await t.call({ action: 'setAutoConnect', autoConnect: false });
    assert.equal(res.ok, false, '读盘失败时任何一次写入都必须报错');
    assert.match(res.error?.message ?? '', /本地状态读取失败/);
    assert.equal(await readFile(t.stateFile, 'utf8'), BROKEN_STATE, '磁盘上的原文件必须原样保留');
  } finally { t.kill(); }
});

const BROKEN_STATE_N3 = '{ this is not json';

test('读盘失败态下 import 写盘失败：lastError 保留且内存回滚（N3）', async () => {
  const t = await boot({ autoConnect: false, nodes: [demoNode] });
  try {
    await writeFile(t.stateFile, BROKEN_STATE_N3);
    await t.reapply();
    const failedLoad = await waitUntil(t, async () => (await t.state()).phase === 'error');
    assert.equal(failedLoad, true);
    const before = await t.state();
    assert.match(before.lastError ?? '', /读取本地状态失败/);
    assert.equal(before.nodes.length, 0);

    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);
    const failed = await t.call({ action: 'import', content: 'proxies:\n  - name: imported\n    type: ss\n    server: 1.2.3.4\n    port: 8388\n    cipher: aes-128-gcm\n    password: x\n' });
    assert.equal(failed.ok, false, '写盘失败必须报错');
    const after = await t.state();
    assert.equal(after.phase, 'error');
    assert.match(after.lastError ?? '', /读取本地状态失败/, '失败时不能丢掉读盘失败的真实原因');
    assert.equal(after.nodes.length, 0, '失败的导入不能把新节点写进内存');

    await rm(t.stateFile, { recursive: true, force: true });
    const rescued = await t.call({ action: 'import', content: 'proxies:\n  - name: imported\n    type: ss\n    server: 1.2.3.4\n    port: 8388\n    cipher: aes-128-gcm\n    password: x\n' });
    assert.equal(rescued.ok, true, JSON.stringify(rescued));
    const saved = await t.state();
    assert.equal(saved.phase, 'idle');
    assert.equal(saved.lastError, null);
    assert.equal(saved.nodes[0]?.name, 'imported');
  } finally { t.kill(); }
});

test('读盘失败态下 clear 写盘失败：lastError 保留且内存回滚（N3）', async () => {
  const t = await boot({ autoConnect: false, nodes: [] });
  try {
    await writeFile(t.stateFile, BROKEN_STATE_N3);
    await t.reapply();
    const failedLoad = await waitUntil(t, async () => (await t.state()).phase === 'error');
    assert.equal(failedLoad, true);
    const before = await t.state();
    assert.match(before.lastError ?? '', /读取本地状态失败/);
    assert.equal(before.nodes.length, 0, '读盘失败后初始 state 为空');

    await rm(t.stateFile, { force: true });
    await mkdir(t.stateFile);
    const failed = await t.call({ action: 'clear' });
    assert.equal(failed.ok, false, '写盘失败必须报错');
    const after = await t.state();
    assert.equal(after.phase, 'error');
    assert.match(after.lastError ?? '', /读取本地状态失败/, 'clear 写盘失败不能丢掉 lastError');

    await rm(t.stateFile, { recursive: true, force: true });
    const rescued = await t.call({ action: 'clear' });
    assert.equal(rescued.ok, true, JSON.stringify(rescued));
    const saved = await t.state();
    assert.equal(saved.phase, 'idle');
    assert.equal(saved.lastError, null);
    assert.equal(saved.nodes.length, 0);
  } finally { t.kill(); }
});

test('带 UTF-8 BOM 的 state.json 必须正常读取，不能按损坏处理（D4）', async () => {
  // Windows 编辑器很容易写出带 BOM 的 UTF-8；JSON.parse 不认 BOM，以前会走
  // 「读失败 → 用空状态覆盖磁盘」的自救路径，把 ipv6 / directHosts 等设置清空。
  const seed = JSON.stringify({
    version: 1,
    subscriptionUrl: '',
    nodes: [demoNode],
    selected: 'demo',
    updatedAt: null,
    format: 'yaml',
    warnings: [],
    userinfo: null,
    hosts: {},
    allowInsecure: true,
    ipv6: true,
    directHosts: ['example.com'],
    autoConnect: false,
  }, null, 2);
  const t = await boot({ rawState: `\uFEFF${seed}` });
  try {
    const state = await t.state();
    assert.equal(state.phase, 'idle', 'BOM 不是损坏，不能进入 error');
    assert.equal(state.subscription.ipv6, true, 'BOM 不能让 ipv6 设置丢失');
    assert.equal(state.nodes.length, 1);
    assert.equal(state.selected, 'demo');
    assert.deepEqual(state.directHosts, ['example.com'], 'BOM 不能让直连名单丢失');
    const diskRaw = await readFile(t.stateFile, 'utf8');
    assert.equal(diskRaw.charCodeAt(0), 0xFEFF, '磁盘原文件应保持原样（带 BOM）');
    assert.match(diskRaw, /"ipv6": true/, '磁盘内容也应保持原样');
  } finally { t.kill(); }
});

test('state.json 损坏时先备份原文件，再报错（D4：可恢复证据）', async () => {
  const t = await boot({ nodes: [demoNode], autoConnect: false });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    await t.reapply();
    await t.wait(400);

    const files = await readdir(t.dir);
    const backup = files.find((name) => name.startsWith('state.json.broken-'));
    assert.ok(backup, '损坏的 state.json 必须先备份，不能只剩一句报错');
    assert.equal(await readFile(`${t.dir}/${backup}`, 'utf8'), BROKEN_STATE, '备份内容必须与原文件一致');
    const state = await t.state();
    assert.equal(state.phase, 'error');
    assert.match(state.lastError ?? '', /备份/, '错误信息要告诉用户备份文件名');
  } finally { t.kill(); }
});



test('已连接时不允许改「允许不安全节点」/直连名单（A1）', async () => {
  // 这两个开关会改变 activeNodes()/config.yaml，但已连接的内核不会重建。
  // 以前不拦：关掉 allowInsecure 会把 state.selected 改成另一个节点，内核仍在
  // 跑旧节点，exitIp 还是旧结论 —— 状态页与智能体都报出错误事实。
  const bad = { name: 'bad-node', type: 'ss', server: '127.0.0.1', port: 8389, cipher: 'aes-128-gcm', password: 'x', insecure: true };
  const t = await boot({
    nodes: [demoNode, bad],
    fakeCore: true,
    egress: 'ok',
    mutateState: (seed) => { seed.allowInsecure = true; seed.selected = 'bad-node'; },
  });
  try {
    const conn = await t.call({ action: 'connect' });
    assert.equal(conn.ok, true, JSON.stringify(conn));
    await t.wait(600);
    const before = await t.state();
    assert.equal(before.selected, 'bad-node');
    assert.equal(before.connected, true);
    assert.equal(before.exitIp, '198.51.100.9');
    const statsBefore = await t.coreStats();

    const allow = await t.call({ action: 'setAllowInsecure', allowInsecure: false });
    assert.equal(allow.ok, false, '已连接时必须拒绝');
    assert.match(allow.error?.message ?? '', /断开/);
    const direct = await t.call({ action: 'setDirectHosts', directHosts: ['example.com'] });
    assert.equal(direct.ok, false, '已连接时必须拒绝');
    assert.match(direct.error?.message ?? '', /断开/);

    const after = await t.state();
    assert.equal(after.selected, 'bad-node', 'selected 不能被改');
    assert.equal(after.subscription.allowInsecure, true);
    assert.deepEqual(after.directHosts, []);
    assert.equal(after.exitIp, '198.51.100.9', '出口 IP 不能留下错配结论');
    assert.deepEqual(await t.coreStats(), statsBefore, '内核不能重建/终止');

    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.ok, true);
    const allowAfter = await t.call({ action: 'setAllowInsecure', allowInsecure: false });
    assert.equal(allowAfter.ok, true, '断开后应允许修改');
    assert.equal((await t.state()).selected, 'demo', '关闭后应回退到可用节点');
  } finally { t.kill(); }
});

test('state.json 读不出来时，setIpv6/setDirectHosts 必须拒绝写盘，磁盘逐字节不变（P1-1）', async () => {
  // saveState() 里的 stateLoaded 守卫是「读盘失败 → 用空状态覆盖磁盘」的最后
  // 一道防线；此前只有 setAutoConnect 自己那份同名守卫有用例，走 saveState()
  // 的其它入口零覆盖。删掉 index.js 的守卫后，setIpv6 会把 nodes 写成 [] 并回
  // ok:true —— 本用例就是守护这条链的（P1-1）。
  //
  // 注意：坏状态下 state.nodes 为空，select 会先报「节点不存在」，触达不到
  // saveState()，所以不把 select 算作这条守卫的覆盖入口。
  const t = await bootWithBrokenState();
  try {
    const failure = await t.state();
    assert.equal(failure.phase, 'error', '前提：读取失败必须被标记出来');
    const diskBefore = await readFile(t.stateFile, 'utf8');

    const calls = [
      { action: 'setIpv6', ipv6: true },
      { action: 'setDirectHosts', directHosts: ['example.com'] },
      { action: 'setAllowInsecure', allowInsecure: true },
    ];
    for (const call of calls) {
      const res = await t.call(call);
      assert.equal(res.ok, false, call.action + ' 读盘失败时必须报错，不能回 ok:true');
      assert.match(res.error?.message ?? '', /本地状态读取失败/, call.action + ' 的错误要说清是读取失败');
      assert.equal(await readFile(t.stateFile, 'utf8'), diskBefore, call.action + ' 不能动磁盘');
    }
  } finally { t.kill(); }
});

test('热重载会终止旧内核，而不是留下孤儿进程（B2）', async () => {
  const t = await boot({ fakeCore: true, egress: 'ok' });
  try {
    await t.call({ action: 'connect' });
    await t.wait(800);
    const before = await t.coreStats();
    assert.equal(before.spawns, 1, '前提：只有一个内核');
    assert.equal(before.terminations, 0);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '前提：连接后存在 config.yaml');

    await t.reapply();
    await t.wait(500);
    const after = await t.coreStats();
    assert.ok(after.terminations >= 1, '重载必须终止旧内核，不能留下孤儿进程');

    assert.equal(existsSync(`${t.dir}/config.yaml`), false, '重载后含凭据的 config.yaml 必须清掉（A5）');

    const state = await t.state();
    assert.equal(state.connected, false);
    assert.equal(state.phase, 'idle');
  } finally { t.kill(); }
});

test('重载落在连接中：旧流程不能把新实例标成 connected（B3）', async () => {
  const t = await boot({ fakeCore: true, slowCheckMs: 900 });
  try {
    const pending = t.call({ action: 'connect' });
    await t.wait(150);
    await t.reapply();

    const result = await pending;
    assert.equal(result.ok, false, '旧实例的连接必须被作废');
    assert.match(result.error?.message ?? '', /重新加载|作废/);

    const state = await t.state();
    assert.equal(state.connected, false, '不能出现 connected=true 但端口全 null 的僵尸状态');
    assert.equal(state.port, null);
    assert.notEqual(state.phase, 'connected');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, '旧流程应在拉起内核前就被截断');
  } finally { t.kill(); }
});

test('replace 写盘期间重载：旧写盘不能把新实例的 stateLoaded 翻真（P2）', async () => {
  // stateWriteDelayMs 把 state.json 临时文件的写拉开 800ms：import 的 replace
  // 写盘还在飞时 reapply()，新实例 loadState 读到仍是坏的 state.json（失败，
  // stateLoaded=false）。旧写盘完成后若不复核 epoch，会把 stateLoaded 置真，
  // 后续任意增量写盘就会用新实例的空状态覆盖磁盘。
  const t = await boot({ nodes: [demoNode], stateWriteDelayMs: 800 });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    const importPromise = t.call({
      action: 'import',
      content: [
        'proxies:',
        '  - name: imported',
        '    type: ss',
        '    server: 1.2.3.4',
        '    port: 8388',
        '    cipher: aes-128-gcm',
        '    password: x',
        '',
      ].join('\n'),
    });

    await t.wait(200); // replace 写盘仍在延迟
    await t.reapply(); // 新实例 loadState 失败
    await t.wait(700); // 旧写盘恢复并落定

    const failure = await t.state();
    assert.equal(failure.phase, 'error', '前提：新实例读盘失败');
    const imported = await importPromise;
    assert.equal(imported.ok, false, '旧实例的写盘必须报「已作废」');
    assert.match(imported.error?.message ?? '', /重新加载/);

    const toggle = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(toggle.ok, false, 'stateLoaded 不能被陈旧 replace 写盘翻真');
    assert.match(toggle.error?.message ?? '', /本地状态读取失败/);

    const diskRaw = await readFile(t.stateFile, 'utf8');
    assert.equal(diskRaw, BROKEN_STATE, '旧写盘在 rename 前被拦下，磁盘必须保持原样');
  } finally { t.kill(); }
});


test('写盘期间重载：旧实例不能在 rename 前落盘（Q3）', async () => {
  // 初始 autoConnect=false，慢写 1500ms 时点「开启」并在 200ms 时 reapply。
  // 旧实例的写盘即使已经写到临时文件，也必须在 rename 前发现 epoch 变化并放弃，
  // 磁盘保持 false；否则调用方报「已作废」、重启却自动连接。
  const t = await boot({ autoConnect: false, stateWriteDelayMs: 1500 });
  try {
    const pending = t.call({ action: 'setAutoConnect', autoConnect: true });
    await t.wait(200);
    await t.reapply();
    const res = await pending;
    assert.equal(res.ok, false, '旧实例的写入必须报作废');
    assert.match(res.error?.message ?? '', /重新加载|作废/);
    await t.wait(1600);

    const disk = JSON.parse(await readFile(t.stateFile, 'utf8'));
    assert.equal(disk.autoConnect, false, '旧实例不能在重载后把 autoConnect=true 落盘');
    const memory = await t.state();
    assert.equal(memory.subscription.autoConnect, false);
  } finally { t.kill(); }
});

test('重载会重置 saveChain：新实例的第一次写盘不能被旧慢写盘阻塞（Q4）', async () => {
  // 第 1 次写盘慢 1500ms，第 2 次不延迟：若 apply() 不重置 saveChain，新实例
  // 的第一次写盘会排在旧链尾，等旧写盘作废后才开始。
  const t = await boot({ nodes: [demoNode], autoConnect: false, stateWriteDelays: [1500, 0] });
  try {
    const oldWrite = t.call({ action: 'setAutoConnect', autoConnect: true });
    await t.wait(200);
    await t.reapply();

    const started = Date.now();
    const fresh = await t.call({ action: 'setAutoConnect', autoConnect: true });
    const elapsed = Date.now() - started;
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.ok(elapsed < 900, `新实例第一次写盘不能排在旧 saveChain 后等待（实际 ${elapsed}ms）`);

    const old = await oldWrite;
    assert.equal(old.ok, false, '旧实例的写入必须报作废');
    assert.match(old.error?.message ?? '', /重新加载|作废/);
    assert.equal((await t.disk()).autoConnect, true, '新实例的写入必须落盘');
  } finally { t.kill(); }
});

test('写盘返回后复查：旧 replace 写盘不能把新实例的 stateLoaded 翻真（A7）', async () => {
  // stateRenameDelayMs 拖在 Q3 通过之后、真正 rename 之前：重载落在窗口里时
  // 新实例读到的仍是损坏文件，旧写盘随后返回，必须在 saveState 的写盘后复查
  // 处被拦住，不能把新实例的 stateLoaded 置真。
  const t = await boot({ nodes: [demoNode], stateRenameDelayMs: 800 });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    const importPromise = t.call({
      action: 'import',
      content: [
        'proxies:',
        '  - name: imported',
        '    type: ss',
        '    server: 1.2.3.4',
        '    port: 8388',
        '    cipher: aes-128-gcm',
        '    password: x',
        '',
      ].join('\n'),
    });

    await t.wait(200);
    await t.reapply();
    await t.wait(900);

    const imported = await importPromise;
    assert.equal(imported.ok, false, '旧 replace 写盘必须报作废');
    assert.match(imported.error?.message ?? '', /重新加载|作废/);
    const failure = await t.state();
    assert.equal(failure.phase, 'error', '前提：新实例读盘失败');
    const toggle = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(toggle.ok, false, 'stateLoaded 不能被陈旧 replace 写盘翻真');
    assert.match(toggle.error?.message ?? '', /本地状态读取失败/);
  } finally { t.kill(); }
});

test('重载落在内核已 spawn 之后：旧流程必须清理自己拉起的句柄（B3b）', async () => {
  // coreApiDelayMs 把连接停在 spawn 之后、waitForCore 期间；重载后实例代号
  // 变化，旧流程随后抛错时必须走 stale 收尾，等待并终止自己捕获的旧句柄。
  const t = await boot({ fakeCore: true, coreApiDelayMs: 800, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' });
    let stats = await t.coreStats();
    for (let i = 0; i < 100 && stats.spawns === 0; i += 1) {
      await t.wait(20);
      stats = await t.coreStats();
    }
    assert.equal(stats.spawns, 1, '前提：内核已经 spawn');
    await t.reapply();
    await t.crashCore();

    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error?.message ?? '', /重新加载|作废/);
    await t.wait(150);
    const after = await t.coreStats();
    assert.equal(after.spawns, 1, '旧流程不能再拉第二个内核');
    assert.ok(after.waits >= 1, 'stale 收尾必须等待它自己拉起的旧内核退出（B3b）');
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.notEqual(state.phase, 'connected');
  } finally { t.kill(); }
});

test('teardown 期间用户断开：旧 connect 必须放弃，不能再拉起内核（C7）', async () => {
  // 入口预置一个 800ms 的遗留 proxyDispose：connectInternal 会进入 await
  // teardownRuntime()。这期间用户 disconnect 递增取消代号，teardown 返回后
  // 的 C7 复查必须取消连接，不能继续拉起内核。
  const t = await boot({ fakeCore: true, egress: 'ok', leftoverProxyDisposeDelayMs: 800 });
  try {
    const pending = t.call({ action: 'connect' });
    await t.wait(150);
    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.ok, true);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'tunnel-cancelled');
    assert.match(result.error?.message ?? '', /连接已取消/);
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.equal(state.phase, 'idle');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, 'teardown 期间被取消的连接不能继续拉起内核');
  } finally { t.kill(); }
});

test('排队中的旧 connect 在重载后不能借新实例代号继续跑（P2）', async () => {
  // 第一条 connect 在慢自检，第二条排在旧 taskQueue 上；重载后新队列的
  // connect 立即开始。旧 connect 若在函数体内取新 stateEpoch 就会与新连接并发，
  // 拉起两个内核并让新连接超时。
  const t = await boot({ fakeCore: true, slowCheckMs: 1500, egress: 'ok' });
  try {
    const queued = t.callBatch([{ action: 'connect' }, { action: 'connect' }]);
    await t.wait(150);
    await t.reapply();
    const fresh = await t.call({ action: 'connect' });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    const old = await queued;
    for (const result of old) {
      assert.equal(result.ok, false, '旧队列里的 connect 必须作废');
      assert.match(result.error?.message ?? '', /重新加载|作废/);
    }
    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 1, '旧队列的 connect 不能与新实例的连接并发拉起第二个内核');
  } finally { t.kill(); }
});

test('排队中的旧 connect 在重载后必须作废，不能偷偷连上新实例（P2）', async () => {
  const t = await boot({ fakeCore: true, slowCheckMs: 1500, egress: 'ok' });
  try {
    const queued = t.callBatch([{ action: 'connect' }, { action: 'connect' }]);
    await t.wait(150);
    await t.reapply();
    const results = await queued;
    for (const result of results) {
      assert.equal(result.ok, false, '旧队列里的 connect 必须作废');
      assert.match(result.error?.message ?? '', /重新加载|作废/);
    }
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.notEqual(state.phase, 'connected');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, '旧连接不能在新实例上偷偷拉起内核');
  } finally { t.kill(); }
});

async function waitUntil(t, check, tries = 200, ms = 20) {
  for (let i = 0; i < tries; i += 1) {
    if (await check()) return true;
    await t.wait(ms);
  }
  return false;
}

test('工具通道 connect 在连接中重载后必须作废，不能把新实例连上（ISSUE-01）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, slowCheckMs: 600, egress: 'ok' });
  try {
    const pending = t.tool({ action: 'connect' });
    await t.wait(150);
    await t.reapply();
    let failure = null;
    try {
      await pending;
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, '旧实例的工具连接必须失败（修复前会回 ok:true）');
    assert.equal(failure.message, '插件已重新加载，本次连接已作废', '不能重复拼接作废前缀（M23）');
    await t.wait(150);
    const state = await t.state();
    assert.equal(state.connected, false, '旧工具任务不能把新实例标成已连接');
    assert.notEqual(state.phase, 'connected');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, '旧工具连接越过重载后不能在新实例上拉起内核');
  } finally { t.kill(); }
});

test('工具通道 connect 在排队期间重载后必须作废（ISSUE-01）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, slowCheckMs: 600, egress: 'ok' });
  try {
    const first = t.call({ action: 'connect' });
    await t.wait(100);
    const queued = t.tool({ action: 'connect' });
    await t.wait(80);
    await t.reapply();
    const firstResult = await first;
    assert.equal(firstResult.ok, false, '旧 HTTP 连接也必须作废');
    let failure = null;
    try {
      await queued;
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, '排队中的旧工具连接必须作废');
    assert.match(failure.message, /插件已重新加载/);
    const state = await t.state();
    assert.equal(state.connected, false);
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, '旧工具队列任务不能在重载后偷偷连上新实例');
  } finally { t.kill(); }
});

test('工具通道 connect 在内核已 spawn 后重载必须清理自己拉起的句柄（ISSUE-01）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, coreApiDelayMs: 500, egress: 'ok' });
  try {
    const pending = t.tool({ action: 'connect' });
    const spawned = await waitUntil(t, async () => (await t.coreStats()).spawns === 1);
    assert.equal(spawned, true, '前提：工具连接已经拉起假内核');
    await t.reapply();
    await t.crashCore(0);
    let failure = null;
    try {
      await pending;
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, 'spawn 后重载的旧工具连接必须作废');
    assert.match(failure.message, /插件已重新加载/);
    await t.wait(80);
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 1, '旧工具流程不能再拉第二个内核');
    assert.ok(stats.waits >= 1, 'stale 收尾必须等待并清理自己拉起的旧句柄');
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.notEqual(state.phase, 'connected');
  } finally { t.kill(); }
});

test('工具通道 connect 的失败文案必须保留真实原因（ISSUE-01）', async () => {
  const t = await boot({ nodes: [], autoConnect: false, fakeCore: true });
  try {
    let failure = null;
    try {
      await t.tool({ action: 'connect' });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, '没有订阅时工具连接必须失败');
    assert.equal(failure.message, '请先在设置中填写订阅链接', '不能被改写成「插件已重新加载」（ISSUE-01）');
    assert.doesNotMatch(failure.message, /重新加载|作废/);
    const state = await t.state();
    assert.equal(state.phase, 'error', '失败后不能卡在 preparing');
    assert.equal(state.lastError, '请先在设置中填写订阅链接', '真实原因必须落到 lastError');
    assert.equal(state.connected, false);
  } finally { t.kill(); }
});

test('工具通道 connect 取消必须保留 tunnel-cancelled 错误码（ISSUE-01）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, slowCheckMs: 600 });
  try {
    const pending = t.tool({ action: 'connect' });
    await t.wait(150);
    const disc = await t.call({ action: 'disconnect' });
    assert.equal(disc.ok, true);
    let failure = null;
    try {
      await pending;
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, '取消后工具连接必须结束');
    assert.equal(failure.code, 'tunnel-cancelled', '前端依赖这个错误码避免弹红条（ISSUE-01）');
    assert.equal(failure.message, '连接已取消');
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.equal(state.phase, 'idle');
  } finally { t.kill(); }
});

test('延迟 rename 期间重载：旧 state 写盘必须回滚，磁盘与内存一致（ISSUE-02）', async () => {
  const t = await boot({ autoConnect: false, stateRenameDelayMs: 600 });
  try {
    const pending = t.call({ action: 'setAutoConnect', autoConnect: true });
    await t.wait(150);
    await t.reapply();
    const res = await pending;
    assert.equal(res.ok, false, '旧实例的写盘必须报作废');
    assert.match(res.error?.message ?? '', /重新加载|作废/);
    const memory = await t.state();
    const disk = await t.disk();
    assert.equal(memory.subscription.autoConnect, false, '新实例内存应保持磁盘原值');
    assert.equal(disk.autoConnect, false, '在途 rename 的旧值必须被回滚，不能留在磁盘');

    // 新实例在提交屏障释放后仍能正常写盘（stateLoaded 没被旧流程翻坏）。
    const fresh = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.equal((await t.disk()).autoConnect, true);
    assert.equal((await t.state()).subscription.autoConnect, true);
  } finally { t.kill(); }
});

test('写 config 后、spawn 前重载：含凭据的 config.yaml 必须被清理（ISSUE-03）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, slowCheckMs: 600 });
  try {
    const pending = t.call({ action: 'connect' });
    const seen = await waitUntil(t, () => existsSync(`${t.dir}/config.yaml`));
    assert.equal(seen, true, '前提：config.yaml 已在自检窗口写入');
    const statsBefore = await t.coreStats();
    assert.equal(statsBefore.spawns, 0, '前提：此时尚未 spawn 内核');
    await t.reapply();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error?.message ?? '', /重新加载|作废/);
    await t.wait(80);
    assert.equal(existsSync(`${t.dir}/config.yaml`), false, '旧实例留下的含凭据配置必须被清掉（ISSUE-03）');
    const state = await t.state();
    assert.equal(state.phase, 'idle');
    assert.equal(state.connected, false);
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0);
  } finally { t.kill(); }
});

test('延迟 removeConfig 期间重载并立即连接：新实例的 config.yaml 不能被旧清理删除（ISSUE-04）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, removeConfigDelayMs: 500, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '前提：连接后存在 config.yaml');
    await t.reapply();
    const fresh = await t.call({ action: 'connect' });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    await t.wait(700);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '旧实例后台延迟的删除不能删掉新实例的 config（ISSUE-04）');
    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
  } finally { t.kill(); }
});

test('重载落在 teardownRuntime 期间：新实例 phase 不能被污染成 preparing（ISSUE-05）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, leftoverProxyDisposeDelayMs: 500, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' });
    await t.wait(120);
    await t.reapply();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error?.message ?? '', /重新加载|作废/);
    await t.wait(80);
    const state = await t.state();
    assert.equal(state.phase, 'idle', '旧流程不能在 teardown 返回后把新实例 phase 写成 preparing');
    assert.equal(state.connected, false);
    assert.equal(state.lastError, null);
    const probe = await t.runtimeProbe();
    assert.equal(probe.hasProxyDispose, false);
    assert.equal(probe.hasCoreHandle, false);
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 0, '被重载作废的连接不能拉起内核');
  } finally { t.kill(); }
});

test('重载落在 installProxy 期间：旧 dispose 不能写回新 runtime，且必须被清理（ISSUE-05）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, proxyInstallDelayMs: 500, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' });
    const installStarted = await waitUntil(t, async () => (await t.runtimeProbe()).proxyInstalls >= 1);
    assert.equal(installStarted, true, '前提：连接已进入 installProxy 的 await');
    await t.reapply();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error?.message ?? '', /重新加载|作废/);
    await t.wait(80);
    const state = await t.state();
    assert.equal(state.connected, false);
    assert.equal(state.phase, 'idle');
    const probe = await t.runtimeProbe();
    assert.equal(probe.hasProxyDispose, false, '旧 dispose 不能写回新实例 runtime（ISSUE-05）');
    assert.equal(probe.hasCoreHandle, false);
    assert.ok(probe.proxyDisposes >= 1, '旧流程必须 dispose 自己安装的代理（M06/M07）');
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 1, '重载后不能有旧流程再拉起第二个内核');
  } finally { t.kill(); }
});

test('重载必须主动清理旧代理 dispose 并中止旧内核 signal（M13/M14）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const beforeProbe = await t.runtimeProbe();
    const beforeStats = await t.coreStats();
    assert.equal(beforeProbe.hasProxyDispose, true, '前提：连接后 runtime 持有 proxyDispose');
    assert.equal(beforeStats.spawns, 1);
    await t.reapply();
    await t.wait(100);
    const afterProbe = await t.runtimeProbe();
    const afterStats = await t.coreStats();
    assert.ok(afterProbe.proxyDisposes > beforeProbe.proxyDisposes, 'apply 重入必须调用旧 proxyDispose（M13）');
    assert.ok(afterStats.aborts >= 1, 'apply 重入必须 abort 旧内核 signal（M14）');
    assert.equal(afterProbe.hasProxyDispose, false);
  } finally { t.kill(); }
});

test('旧内核在重载后退出：不能误伤新实例的连接（M09 generation 必须单调）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, egress: 'ok' });
  try {
    const first = await t.call({ action: 'connect' });
    assert.equal(first.ok, true, JSON.stringify(first));
    await waitUntil(t, async () => (await t.state()).egress.status === 'ok');
    await t.reapply();
    const second = await t.call({ action: 'connect' });
    assert.equal(second.ok, true, JSON.stringify(second));
    const stats = await t.coreStats();
    assert.equal(stats.spawns, 2, '前提：重载后新实例又拉起了一个内核');
    await t.crashCore(0); // 旧内核此时才退出
    await t.wait(250);
    const state = await t.state();
    assert.equal(state.connected, true, '旧内核的退出回调不能把新连接打回未连接（M09）');
    assert.equal(state.phase, 'connected');
    assert.equal(state.lastError, null);
    assert.equal(existsSync(`${t.dir}/config.yaml`), true, '旧内核退出清理不能删掉新实例的 config');
  } finally { t.kill(); }
});

test('连接中内核退出：必须报错、保持未连接且不残留代理/配置（N1）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, proxyInstallDelayMs: 1200, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' });
    const started = await waitUntil(t, async () => (await t.runtimeProbe()).proxyInstalls >= 1);
    assert.equal(started, true, '前提：连接已进入 installProxy 的 await');
    const crashed = await t.crashCore(0);
    assert.equal(crashed.ok, true, '前提：内核已退出');
    const res = await pending;
    assert.equal(res.ok, false, '连接中内核退出必须让本次连接失败');
    assert.match(res.error?.message ?? '', /mihomo 已退出/, '错误必须说明内核已退出');
    await t.wait(150);
    const state = await t.state();
    assert.equal(state.connected, false, '内核已退出不能留下 connected=true 的假在线状态');
    assert.equal(state.phase, 'error', '必须进入 error 态而不是 connected');
    assert.equal(state.port, null);
    assert.match(state.lastError ?? '', /mihomo 已退出/, 'lastError 必须保留内核退出原因');
    const probe = await t.runtimeProbe();
    assert.equal(probe.hasCoreHandle, false);
    assert.equal(probe.hasProxyDispose, false, '旧连接不能把已作废的代理句柄写回新 runtime');
    assert.equal(probe.proxyDisposes, 1, '旧连接必须在 stale 清理中 dispose 自己安装的代理');
    assert.equal(existsSync(`${t.dir}/config.yaml`), false, '内核退出后含凭据的 config 必须清理');
  } finally { t.kill(); }
});

test('连接中内核退出后再次 connect 必须能恢复（N1 重试）', async () => {
  const t = await boot({ autoConnect: false, fakeCore: true, proxyInstallDelayMs: 1200, egress: 'ok' });
  try {
    const pending = t.call({ action: 'connect' });
    const started = await waitUntil(t, async () => (await t.runtimeProbe()).proxyInstalls >= 1);
    assert.equal(started, true);
    await t.crashCore(0);
    const failed = await pending;
    assert.equal(failed.ok, false);

    const retry = await t.call({ action: 'connect' });
    assert.equal(retry.ok, true, '内核退出后重试必须重新启动内核：' + (retry.error?.message ?? ''));
    const state = await t.state();
    assert.equal(state.connected, true);
    assert.equal(state.phase, 'connected');
    assert.notEqual(state.port, null, '重试成功后端口不能为 null');
    assert.equal((await t.coreStats()).spawns, 2, '重试必须拉起新内核而不是被假在线短路');
  } finally { t.kill(); }
});
