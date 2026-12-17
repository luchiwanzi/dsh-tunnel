// state.json 持久化竞态行为测试（F2 chmod 窗口、F3 并发 setAutoConnect + 写盘失败）。
// 每次写盘都用可控注入的 rename/chmod 序号或延迟构造时序，不依赖固定短 sleep。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

test('F2 chmod 窗口重载：作废响应、磁盘与新实例内存都必须回滚到旧值', async () => {
  const t = await boot({ nodes: [demoNode], ipv6: false, stateChmodDelays: [500] });
  try {
    const pending = t.call({ action: 'setIpv6', ipv6: true }, 8_000);
    // 等 rename 真正落盘（此时写盘停在 rename 之后的 chmod 500ms 窗口里）。
    await waitUntil(async () => (await t.disk()).ipv6 === true, 'setIpv6 的 rename 落盘');
    await t.reapply();

    const res = await pending;
    assert.equal(res.ok, false, '旧写盘必须报作废');
    assert.match(res.error?.message ?? '', /插件已重新加载，本次状态写入已作废/, '必须沿用既有 stale 错误形态');
    assert.notEqual(res.error?.code, 'tunnel-cancelled', '写盘作废不能被误归为卸载取消');

    const disk = await t.disk();
    assert.equal(disk.ipv6, false, '磁盘必须回滚到写盘前的旧值');
    const state = await t.state();
    assert.equal(state.subscription.ipv6, false, '重载后新实例内存必须与磁盘一致为旧值');
  } finally { t.kill(); }
});

test('F2 previous 为 null（原本没有 state.json）时，回滚语义是文件回到不存在', async () => {
  const t = await boot({ nodes: [demoNode], autoConnect: false, stateChmodDelays: [500] });
  try {
    await rm(t.stateFile, { force: true });
    const pending = t.call({ action: 'setAutoConnect', autoConnect: true }, 8_000);
    await waitUntil(() => existsSync(t.stateFile), 'setAutoConnect 的 rename 落盘');
    await t.reapply();

    const res = await pending;
    assert.equal(res.ok, false, '旧写盘必须报作废');
    assert.match(res.error?.message ?? '', /插件已重新加载，本次状态写入已作废/);
    assert.equal(existsSync(t.stateFile), false, '原本没有 state.json 时不能回滚成字面 null 或留下新值');
    const state = await t.state();
    assert.equal(state.subscription.autoConnect, false, '新实例必须从空状态启动');
  } finally { t.kill(); }
});

// F3：PR15 自身未回填候选状态，本用例在 PR15 上会失败（按 F3-B 合并纪律保留
// 已知缺陷，不能删弱断言）；PR16/PR17 已由候选状态修复，必须通过。
for (const action of ['import', 'clear']) {
  test(`F3 并发 setAutoConnect 与 ${action} 写盘失败：内存/磁盘/开关必须一致`, async () => {
    for (const code of ['ENOSPC', 'EPERM', 'EACCES']) {
      const t = await boot({
        nodes: [demoNode],
        autoConnect: false,
        stateRenameDelays: [500],
        // ENOSPC 不可重试；EPERM/EACCES 会被 renameWithRetry 重试 3 次，必须覆盖全部尝试。
        stateRenameFailures: [{ index: 1, code, count: code === 'ENOSPC' ? 1 : 3 }],
        ...(action === 'clear' ? { removeConfigDelayMs: 100 } : {}),
      });
      try {
        const toggling = t.call({ action: 'setAutoConnect', autoConnect: true }, 8_000);
        await waitUntil(async () => (await t.runtimeProbe()).stateRenames >= 1, '开关写盘进入 rename #1');
        const changed = await t.call(
          action === 'import'
            ? { action: 'import', content: IMPORT_YAML }
            : { action: 'clear' },
          8_000,
        );
        const toggle = await toggling;

        assert.equal(toggle.ok, true, `${code}/${action}：开关写盘必须成功: ${JSON.stringify(toggle)}`);
        assert.equal(changed.ok, false, `${code}/${action}：第二次写盘必须失败`);
        assert.match(changed.error?.message ?? '', new RegExp(`injected rename failure ${code}`));
        const memory = await t.state();
        const disk = await t.disk();
        assert.deepEqual(memory.nodes.map((node) => node.name), ['demo'], `${code}/${action}：内存必须保留旧订阅`);
        assert.deepEqual(disk.nodes.map((node) => node.name), ['demo'], `${code}/${action}：磁盘必须保留旧订阅`);
        assert.equal(memory.subscription.autoConnect, true, `${code}/${action}：内存开关不能被失败回滚覆盖`);
        assert.equal(disk.autoConnect, true, `${code}/${action}：磁盘开关必须与内存一致`);
      } finally { t.kill(); }
    }
  });
}

test('F3 短暂 EBUSY 重试成功后：开关与订阅都成功且三份状态一致', async () => {
  const t = await boot({
    nodes: [demoNode],
    autoConnect: false,
    stateRenameDelays: [300],
    stateRenameFailures: [{ index: 1, code: 'EBUSY', count: 1 }],
  });
  try {
    const toggling = t.call({ action: 'setAutoConnect', autoConnect: true }, 8_000);
    await waitUntil(async () => (await t.runtimeProbe()).stateRenames >= 1, '开关写盘进入 rename #1');
    const imported = await t.call({ action: 'import', content: IMPORT_YAML }, 8_000);
    const toggle = await toggling;

    assert.equal(toggle.ok, true, JSON.stringify(toggle));
    assert.equal(imported.ok, true, JSON.stringify(imported));
    const memory = await t.state();
    const disk = await t.disk();
    assert.deepEqual(memory.nodes.map((node) => node.name), ['imported']);
    assert.deepEqual(disk.nodes.map((node) => node.name), ['imported']);
    assert.equal(memory.subscription.autoConnect, true);
    assert.equal(disk.autoConnect, true);
  } finally { t.kill(); }
});

test('R-03 M09：重载发生在 rename 退避等待内，旧实例不得再发起下一次 rename', async () => {
  const t = await boot({
    nodes: [demoNode],
    autoConnect: false,
    stateRenameFailures: [{ index: 0, code: 'EBUSY', count: 1 }],
    stateRetryDelayMs: 800,
  });
  try {
    const pending = t.call({ action: 'setIpv6', ipv6: true }, 8_000);
    await waitUntil(async () => (await t.runtimeProbe()).stateRenames >= 1, '第一次 rename 失败进入退避');
    await t.reapply();
    const res = await pending;
    assert.equal(res.ok, false, '旧写盘必须因重载作废');
    assert.match(res.error?.message ?? '', /插件已重新加载，本次状态写入已作废/);
    assert.notEqual(res.error?.code, 'tunnel-cancelled');
    await sleep(1_100);
    const probe = await t.runtimeProbe();
    assert.equal(probe.stateRenames, 1, '退避期间重载后不能再发起第二次 rename');
    const disk = await t.disk();
    assert.equal(disk.ipv6, false, '磁盘必须保持旧值');
    const state = await t.state();
    assert.equal(state.subscription.ipv6, false, '新实例内存必须保持旧值');
  } finally { t.kill(); }
});
