// 精简重复实例守卫后的边界回归。
//
// 删掉的是「外层刚校验完、中间没有 await」的函数入口重复检查；实际拦截仍由
// handleApi 的 await 后校验与 enqueue 的执行前守卫负责。这些用例只走 HTTP API，
// 锁住边界上最后一道检查，防止将来误删后旧队列任务/旧 handler 能跨重载或卸载生效。
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secondNode = { ...demoNode, name: 'second', server: '127.0.0.1', port: 8389 };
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
const NODE_URI = 'ss://YWVzLTEyOC1nY206eA==@1.2.3.4:8388#uri-node';
const STALE_OP = '插件已重新加载，本次操作已作废';
const STALE_CONNECT = '插件已重新加载，本次连接已作废';

// 每个动作对应被删掉的那道冗余入口检查；重载/卸载后仍必须被边界拦截。
const ACTIONS = [
  ['connect', { action: 'connect' }, STALE_CONNECT],
  ['import', { action: 'import', content: IMPORT_YAML }, STALE_OP],
  ['clear', { action: 'clear' }, STALE_OP],
  ['select', { action: 'select', name: 'second' }, STALE_OP],
  ['subscribe-https', { action: 'subscribe', url: 'https://example.test/sub' }, STALE_OP],
  ['subscribe-nodeuri', { action: 'subscribe', url: NODE_URI }, STALE_OP],
  ['setIpv6', { action: 'setIpv6', ipv6: true }, STALE_OP],
  ['setDirectHosts', { action: 'setDirectHosts', directHosts: ['example.com'] }, STALE_OP],
  ['setAllowInsecure', { action: 'setAllowInsecure', allowInsecure: true }, STALE_OP],
];

function assertStateUnchanged(state) {
  assert.deepEqual(state.nodes.map((node) => node.name), ['demo', 'second']);
  assert.equal(state.selected, 'demo');
  assert.equal(state.subscription.ipv6, false);
  assert.equal(state.subscription.allowInsecure, false);
  assert.deepEqual(state.directHosts, []);
}

for (const mode of ['reload', 'shutdown']) {
  for (const [name, body, staleMessage] of ACTIONS) {
    test(`边界守卫：${name} 排队中${mode === 'reload' ? '重载' : '卸载'}仍作废`, async () => {
      const t = await boot({ fakeCore: true, slowCheckMs: 700, egress: 'ok', nodes: [demoNode, secondNode] });
      try {
        const first = t.call({ action: 'connect' }, 15_000);
        await sleep(120);
        const pending = t.call(body, 15_000);
        await sleep(100);
        if (mode === 'reload') await t.reapply();
        else await t.shutdown(8_000);

        const res = await pending;
        assert.equal(res.ok, false, JSON.stringify(res));
        if (mode === 'reload') {
          assert.equal(res.error?.message, staleMessage, JSON.stringify(res));
          assert.notEqual(res.error?.code, 'tunnel-cancelled', '重载 stale 不能被误归为卸载取消');
          const state = await t.state();
          assertStateUnchanged(state);
        } else {
          assert.equal(res.error?.code, 'tunnel-cancelled', JSON.stringify(res));
          assert.equal(res.error?.message, '插件已卸载', JSON.stringify(res));
          const disk = await t.disk();
          assert.deepEqual(disk.nodes.map((node) => node.name), ['demo', 'second']);
          assert.equal(disk.selected, 'demo');
          assert.equal(disk.ipv6, false);
          assert.equal(disk.allowInsecure, false);
          assert.deepEqual(disk.directHosts, []);
        }

        const firstRes = await first;
        assert.equal(firstRes.ok, false, JSON.stringify(firstRes));
        if (mode === 'reload') {
          assert.equal(firstRes.error?.message, STALE_CONNECT, JSON.stringify(firstRes));
        } else {
          assert.equal(firstRes.error?.code, 'tunnel-cancelled', JSON.stringify(firstRes));
          assert.equal(firstRes.error?.message, '插件已卸载', JSON.stringify(firstRes));
        }
      } finally {
        t.kill();
      }
    });
  }
}

test('边界守卫：updateSubscription 的节点 URI 同步分支仍能正常导入', async () => {
  const t = await boot({ fakeCore: true, nodes: [] });
  try {
    const res = await t.call({ action: 'subscribe', url: NODE_URI });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.state.nodes.map((node) => node.name), ['uri-node']);
    assert.equal(res.state.selected, 'uri-node');
    const disk = await t.disk();
    assert.deepEqual(disk.nodes.map((node) => node.name), ['uri-node']);
    assert.equal(disk.selected, 'uri-node');
  } finally {
    t.kill();
  }
});
