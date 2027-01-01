// #16 后端健壮性行为测试：分流回退可见性（A2）、写盘失败回滚（A3/A4）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

test('缺分流数据库时连接成功，状态与 warnings 必须说明已回退（A2）', async () => {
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

test('setIpv6 写盘失败时内存必须回滚，后续写盘不能带入失败值', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'setIpv6', ipv6: true });
    assert.equal(failed.ok, false);
    assert.equal((await t.state()).subscription.ipv6, false, '写盘失败的 ipv6 不能留在内存');
    await restoreStateWritable(t);
    const saved = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(saved.ok, true);
    assert.equal((await t.disk()).ipv6, false, '后续无关写入不能把失败的 ipv6 写入磁盘');
  } finally { t.kill(); }
});

test('setDirectHosts 写盘失败时内存必须回滚，后续写盘不能带入失败值', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'setDirectHosts', directHosts: ['example.com'] });
    assert.equal(failed.ok, false);
    assert.deepEqual((await t.state()).directHosts, [], '写盘失败的直连名单不能留在内存');
    await restoreStateWritable(t);
    const saved = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(saved.ok, true);
    assert.deepEqual((await t.disk()).directHosts, [], '后续无关写入不能把失败的直连名单写入磁盘');
  } finally { t.kill(); }
});

const unsafeNode = { ...demoNode, name: 'unsafe', insecure: true };

test('setAllowInsecure 写盘失败时内存必须回滚，后续写盘不能带入失败值', async () => {
  const t = await boot({ nodes: [demoNode, unsafeNode] });
  try {
    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'setAllowInsecure', allowInsecure: true });
    assert.equal(failed.ok, false);
    const memory = await t.state();
    assert.equal(memory.subscription.allowInsecure, false, '写盘失败的允许不安全节点不能留在内存');
    assert.equal(memory.nodes.find((node) => node.name === 'unsafe').hidden, true, '隐藏状态不能一起被改掉');
    await restoreStateWritable(t);
    const saved = await t.call({ action: 'setAutoConnect', autoConnect: true });
    assert.equal(saved.ok, true);
    assert.equal((await t.disk()).allowInsecure, false, '后续无关写入不能把失败的 allowInsecure 写入磁盘');
  } finally { t.kill(); }
});

test('重新开启允许不安全节点后必须清除“已隐藏”警告', async () => {
  const t = await boot({ nodes: [demoNode, unsafeNode] });
  try {
    let res = await t.call({ action: 'setAllowInsecure', allowInsecure: true });
    assert.equal(res.ok, true);
    res = await t.call({ action: 'setAllowInsecure', allowInsecure: false });
    assert.equal(res.ok, true);
    assert.ok(res.state.subscription.warnings.some((item) => item.startsWith('已隐藏 1 个')), '关闭时应提示隐藏节点');
    res = await t.call({ action: 'setAllowInsecure', allowInsecure: true });
    assert.equal(res.ok, true);
    assert.equal(res.state.subscription.warnings.some((item) => item.startsWith('已隐藏 ')), false, '重新开启后旧警告应消失');
  } finally { t.kill(); }
});

test('旧版本残留的“已隐藏”警告在开关已开启时启动即清理，其它警告保留', async () => {
  const keep = '1 个节点禁用了证书校验（skip-cert-verify），存在中间人风险';
  const keepPrefix = '已隐藏但非本插件文案的其它提示';
  const stale = '已隐藏 1 个关闭证书校验的节点（重新开启即可恢复）';
  const t = await boot({
    nodes: [demoNode, unsafeNode],
    mutateState: (seed) => {
      seed.allowInsecure = true;
      seed.warnings = [stale, keep, keepPrefix];
    },
  });
  try {
    const state = await t.state();
    assert.equal(state.subscription.allowInsecure, true);
    assert.equal(state.subscription.warnings.some((item) => item.startsWith('已隐藏 ')), false, '开关已开启时旧“已隐藏”警告必须被清理');
    assert.deepEqual(state.subscription.warnings, [keep, keepPrefix], '其它警告不能被误删，只按带空格的「已隐藏 」前缀过滤');
    // 再次写入同一开关（同值早退）也不应把警告带回来
    const res = await t.call({ action: 'setAllowInsecure', allowInsecure: true });
    assert.equal(res.ok, true);
    assert.deepEqual(res.state.subscription.warnings, [keep, keepPrefix]);
  } finally { t.kill(); }
});

test('旧版本残留的“已隐藏”警告在开关关闭时启动必须保留（仍成立）', async () => {
  const stale = '已隐藏 1 个关闭证书校验的节点（重新开启即可恢复）';
  const t = await boot({
    nodes: [demoNode, unsafeNode],
    mutateState: (seed) => {
      seed.allowInsecure = false;
      seed.warnings = [stale];
    },
  });
  try {
    const state = await t.state();
    assert.equal(state.subscription.allowInsecure, false);
    assert.deepEqual(state.subscription.warnings, [stale], '关闭状态下“已隐藏”警告仍然成立，不能清理');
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

test('HTTP 非法 action 被拒绝并返回未知操作（A6）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    const res = await t.call({ action: 'nope' });
    assert.equal(res.ok, false, '非法 action 必须失败');
    assert.equal(res.error?.message, '未知操作：nope', '必须明确说明是未知操作');
    const imported = await t.call({ action: 'import', content: IMPORT_YAML });
    assert.equal(imported.ok, true, 'import 本来就是支持的 action');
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

const BROKEN_STATE = '{ this is not json';

test('初始 state.json 损坏：boot() 默认必须直接报错并带出 lastError', async () => {
  await assert.rejects(
    boot({ rawState: BROKEN_STATE }),
    (error) => {
      assert.match(error.message, /初始状态握手失败/);
      assert.match(error.message, /期望 state\.phase 为 idle/);
      assert.match(error.message, /读取本地状态失败/, '报错必须带出真实失败原因');
      return true;
    },
  );
});

test('初始 state.json 损坏：显式 allowBootError 才允许进入 error 态', async () => {
  const t = await boot({ rawState: BROKEN_STATE, allowBootError: true });
  try {
    const state = await t.state();
    assert.equal(state.phase, 'error');
    assert.match(state.lastError ?? '', /读取本地状态失败/);
  } finally { t.kill(); }
});

test('state.json 损坏且备份失败：明确说明备份失败并要求手动保留原文件（PR32）', async () => {
  const t = await boot({ rawState: BROKEN_STATE, stateCopyFail: true, allowBootError: true });
  try {
    const state = await waitForState(t, (x) => x.phase === 'error');
    assert.match(state.lastError ?? '', /备份原文件失败/, '必须如实说明备份失败');
    assert.match(state.lastError ?? '', /手动保留原文件/, '必须提示用户手动保留原文件');
    assert.doesNotMatch(state.lastError ?? '', /已备份为/, '备份失败时不能声称已备份');
    assert.match(state.lastError ?? '', /ENOSPC: injected partial copy failure/, '必须保留底层失败原因');
    assert.equal(await readFile(t.stateFile, 'utf8'), BROKEN_STATE, '原 state.json 不能被修改');
    const files = await readdir(t.dir);
    assert.equal(files.some((name) => name.startsWith('state.json.broken-')), false, '备份失败不能留下 .broken-* 文件');
  } finally { t.kill(); }
});

test('state.json 损坏且备份成功：报错带出备份文件名，备份内容与原文件一致（PR32）', async () => {
  const t = await boot({ rawState: BROKEN_STATE, allowBootError: true });
  try {
    const state = await waitForState(t, (x) => x.phase === 'error');
    assert.match(state.lastError ?? '', /原文件已备份为 state\.json\.broken-\d+/, '必须给出备份文件名');
    assert.doesNotMatch(state.lastError ?? '', /备份原文件失败/, '备份成功时不能报告备份失败');
    const files = await readdir(t.dir);
    const backup = files.find((name) => name.startsWith('state.json.broken-'));
    assert.ok(backup, '备份文件必须存在');
    assert.equal(await readFile(`${t.dir}/${backup}`, 'utf8'), BROKEN_STATE, '备份内容必须与原文件一致');
    assert.equal(await readFile(t.stateFile, 'utf8'), BROKEN_STATE, '原 state.json 不能被修改');
  } finally { t.kill(); }
});

test('读盘失败态下 import 写盘失败：lastError 必须保留且内存回滚（ISSUE-07）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    await t.reapply();
    const failedLoad = await waitForState(t, (x) => x.phase === 'error');
    assert.match(failedLoad.lastError ?? '', /读取本地状态失败/);

    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'import', content: IMPORT_YAML });
    assert.equal(failed.ok, false, '写盘失败必须报失败');
    const after = await t.state();
    assert.equal(after.phase, 'error');
    assert.match(after.lastError ?? '', /读取本地状态失败/, '写盘失败后不能丢掉读盘失败的真实原因（ISSUE-07）');
    assert.equal(after.nodes.length, 0, '候选未提交不能把旧实例的内存状态带回新实例');

    await restoreStateWritable(t);
    const rescued = await t.call({ action: 'import', content: IMPORT_YAML });
    assert.equal(rescued.ok, true, JSON.stringify(rescued));
    const saved = await t.state();
    assert.equal(saved.phase, 'idle', '自救成功后应离开 error 态');
    assert.equal(saved.lastError, null);
    assert.equal(saved.nodes.length, 1);
    assert.equal(saved.nodes[0].name, 'imported');
    assert.equal((await t.disk()).nodes[0].name, 'imported');
    assert.equal((await t.call({ action: 'setAutoConnect', autoConnect: true })).ok, true, '自救后 stateLoaded 必须放行后续写盘');
  } finally { t.kill(); }
});

test('读盘失败态下 clear 写盘失败：lastError 必须保留且内存回滚（ISSUE-07）', async () => {
  const t = await boot({ nodes: [demoNode] });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    await t.reapply();
    const failedLoad = await waitForState(t, (x) => x.phase === 'error');
    assert.match(failedLoad.lastError ?? '', /读取本地状态失败/);

    await makeStateUnwritable(t);
    const failed = await t.call({ action: 'clear' });
    assert.equal(failed.ok, false);
    const after = await t.state();
    assert.equal(after.phase, 'error');
    assert.match(after.lastError ?? '', /读取本地状态失败/, 'clear 写盘失败后不能丢掉读盘失败的真实原因（ISSUE-07）');

    await restoreStateWritable(t);
    const rescued = await t.call({ action: 'clear' });
    assert.equal(rescued.ok, true, JSON.stringify(rescued));
    const saved = await t.state();
    assert.equal(saved.phase, 'idle');
    assert.equal(saved.lastError, null);
    assert.equal(saved.nodes.length, 0);
    assert.equal((await t.disk()).nodes.length, 0);
  } finally { t.kill(); }
});

test('并发 setAutoConnect 与 import 写盘失败：候选不落盘且开关不回滚（N2）', async () => {
  const t = await boot({ nodes: [demoNode], stateWriteFailAt: [1] });
  try {
    const [toggle, imported] = await t.callBatch([
      { action: 'setAutoConnect', autoConnect: true },
      { action: 'import', content: IMPORT_YAML },
    ]);
    assert.equal(toggle.ok, true, JSON.stringify(toggle));
    assert.equal(imported.ok, false, '第二次临时文件写入失败必须让 import 报错');
    assert.match(imported.error?.message ?? '', /injected failure/);

    const memory = await t.state();
    const disk = await t.disk();
    assert.deepEqual(
      toggle.state?.nodes?.map((node) => node.name),
      ['demo'],
      '开关写盘成功时不能看到尚未提交的 import 节点',
    );
    assert.deepEqual(memory.nodes.map((node) => node.name), ['demo'], '失败 import 的候选不能进入内存');
    assert.deepEqual(disk.nodes.map((node) => node.name), ['demo'], '失败 import 的候选不能被并发开关写进磁盘');
    assert.equal(memory.subscription.autoConnect, true, '已成功的开关不能被失败 import 回滚掉');
    assert.equal(disk.autoConnect, true, '磁盘上的开关必须与内存一致');
  } finally { t.kill(); }
});

test('并发 setAutoConnect 与 clear 写盘失败：空订阅草稿不能落盘且开关保留（N2）', async () => {
  const t = await boot({ nodes: [demoNode], removeConfigDelayMs: 600, stateWriteFailAt: [1] });
  try {
    const clearing = t.call({ action: 'clear' });
    await sleep(100);
    const toggling = t.call({ action: 'setAutoConnect', autoConnect: true });
    const [clearRes, toggle] = await Promise.all([clearing, toggling]);
    assert.equal(clearRes.ok, false, 'clear 自己的写盘失败必须报错');
    assert.match(clearRes.error?.message ?? '', /injected failure/);
    assert.equal(toggle.ok, true, '并发的自动连接开关写盘必须成功');

    const memory = await t.state();
    const disk = await t.disk();
    assert.deepEqual(memory.nodes.map((node) => node.name), ['demo'], '失败 clear 不能从内存删订阅');
    assert.deepEqual(disk.nodes.map((node) => node.name), ['demo'], '失败 clear 的空订阅草稿不能被开关写进磁盘');
    assert.equal(memory.subscription.autoConnect, true);
    assert.equal(disk.autoConnect, true);
  } finally { t.kill(); }
});

test('并发 setAutoConnect 与 import/clear 都成功：两边最终一致（N2 成功路径）', async () => {
  for (const action of ['import', 'clear']) {
    const t = await boot({ nodes: [demoNode], stateWriteDelays: [100, 20] });
    try {
      const [toggle, changed] = await t.callBatch([
        { action: 'setAutoConnect', autoConnect: true },
        action === 'import'
          ? { action: 'import', content: IMPORT_YAML }
          : { action: 'clear' },
      ]);
      assert.equal(toggle.ok, true, action + ': 开关写盘应成功');
      assert.equal(changed.ok, true, action + ': 订阅操作应成功');
      const memory = await t.state();
      const disk = await t.disk();
      const names = action === 'import' ? ['imported'] : [];
      assert.deepEqual(memory.nodes.map((node) => node.name), names);
      assert.deepEqual(disk.nodes.map((node) => node.name), names);
      assert.equal(memory.subscription.autoConnect, true);
      assert.equal(disk.autoConnect, true);
    } finally { t.kill(); }
  }
});

test('import 写盘期间重载：旧候选不能发布到新实例 state（候选状态 × ISSUE-02）', async () => {
  const t = await boot({ nodes: [demoNode], stateWriteDelayMs: 500 });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    const pending = t.call({ action: 'import', content: IMPORT_YAML });
    await t.wait(100);
    await t.reapply();
    await t.wait(700);
    const res = await pending;
    assert.equal(res.ok, false, '旧实例的 replace 写盘必须作废');
    const state = await t.state();
    assert.equal(state.phase, 'error', '新实例读盘失败');
    assert.equal(state.nodes.length, 0, '旧实例未提交的候选不能把旧内存状态写回新实例');
    assert.equal(state.subscription.nodeCount, 0);
  } finally { t.kill(); }
});

test('clear 写盘期间重载：旧候选不能发布到新实例 state（候选状态 × ISSUE-02）', async () => {
  const t = await boot({ nodes: [demoNode], stateWriteDelayMs: 500 });
  try {
    await writeFile(t.stateFile, BROKEN_STATE);
    const pending = t.call({ action: 'clear' });
    await t.wait(100);
    await t.reapply();
    await t.wait(700);
    const res = await pending;
    assert.equal(res.ok, false, '旧实例的 replace 写盘必须作废');
    const state = await t.state();
    assert.equal(state.phase, 'error', '新实例读盘失败');
    assert.equal(state.nodes.length, 0, '旧实例候选不能把旧内存状态写回新实例');
    assert.equal(state.subscription.nodeCount, 0);
  } finally { t.kill(); }
});
