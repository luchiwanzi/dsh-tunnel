import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { parseUserinfo } from '../lib/subscription.js';

/**
 * 订阅更新路径的端到端验证。
 *
 * 这个文件的存在，是因为 `lib/` 层的测试没能抓住一次
 * 破坏所有订阅更新的回归：在 `fetchSubscription` 开始
 * 返回 Node 普通响应头对象之后，`updateSubscription` 仍在用
 * `headers.get()` 读取响应头。内容下载和解析都正常，
 * 然后在最后一行抛出 TypeError —— 什么都没保存下来，
 * 用户看到的是一段像堆栈跟踪的错误信息。
 *
 * 这些测试驱动 `fetchSubscription` 现在返回的同类值，
 * 并断言响应头读取、响应体读取和超时行为都符合预期。
 */

/** 启动一个只应答一次的服务器，使用给定的响应头和响应体。 */
async function subscriptionServer(headers, body) {
  const server = createServer((req, res) => {
    res.writeHead(200, headers);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

test('subscription-userinfo is read with bracket access, not headers.get()', () => {
  // Node 的 IncomingMessage.headers 是普通对象，`.get` 在那里是 undefined，
  // 调用它会在每次成功更新时抛错。
  const headers = { 'subscription-userinfo': 'upload=1; download=2; total=3; expire=4' };
  assert.equal(typeof headers.get, 'undefined');

  const info = parseUserinfo(headers['subscription-userinfo']);
  assert.deepEqual(info, { upload: 1, download: 2, total: 3, expire: 4 });
});

test('a missing userinfo header yields null rather than throwing', () => {
  const headers = {};
  assert.equal(parseUserinfo(headers['subscription-userinfo']), null);
});

test('the body of a real response can be read with for-await', async () => {
  const yaml = 'proxies:\n  - name: n1\n    type: ss\n    server: 1.2.3.4\n    port: 8388\n';
  const { server, port } = await subscriptionServer(
    { 'content-type': 'text/yaml', 'subscription-userinfo': 'total=10' },
    yaml,
  );
  try {
    const { pinnedFetchAny } = await import('../lib/pinned-fetch.js');
    const res = await pinnedFetchAny(new URL(`http://127.0.0.1:${port}/`), [
      { address: '127.0.0.1', family: 4 },
    ]);
    let body = '';
    for await (const chunk of res) body += chunk;
    assert.equal(body, yaml);
    assert.equal(res.headers['subscription-userinfo'], 'total=10');
  } finally {
    server.close();
  }
});

test('a body that stalls after the headers is abandoned on the read timeout', async () => {
  // 一个发完响应头和部分响应体后就扣住连接的服务器。
  // 没有读取超时，下面的 for-await 永远不会落定，而由于
  // 插件的 API 队列是串行的，这会卡住之后所有操作。
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/yaml', 'content-length': '9999' });
    res.write('partial');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  /** 与 `readCapped` 相同的守卫，只是不启用字节上限来测试。 */
  async function readWithTimeout(stream, timeoutMs) {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stream.destroy();
    }, timeoutMs);
    timer.unref?.();
    try {
      let size = 0;
      for await (const chunk of stream) size += chunk.byteLength;
      return size;
    } catch (error) {
      if (timedOut) throw new Error('read timeout');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const { pinnedFetchAny } = await import('../lib/pinned-fetch.js');
    const res = await pinnedFetchAny(new URL(`http://127.0.0.1:${port}/`), [
      { address: '127.0.0.1', family: 4 },
    ]);
    const started = Date.now();
    await assert.rejects(() => readWithTimeout(res, 400), /read timeout/);
    // 它必须在超时附近放弃，而不是一直挂住。
    assert.ok(Date.now() - started < 3000, 'the stalled read must not hang');
  } finally {
    server.close();
  }
});

test('R-11/M12：连接中订阅正文卡住时断开必须按取消结束（不能是原始流错误）', async () => {
  const { boot, demoNode } = await import('./helpers/tunnel-harness.js');
  const raw = JSON.stringify({
    version: 1,
    subscriptionUrl: 'http://93.184.216.34/sub',
    nodes: [], selected: '', updatedAt: null, format: 'yaml', warnings: [],
    userinfo: null, hosts: {}, allowInsecure: false, ipv6: false, directHosts: [], autoConnect: false,
  });
  const t = await boot({ fakeCore: true, subscriptionStall: true, rawState: raw });
  try {
    const connecting = t.call({ action: 'connect' }, 8_000);
    const deadline = Date.now() + 5_000;
    while ((await t.runtimeProbe()).subscriptionStallRequests === 0 && Date.now() < deadline) {
      await t.wait(20);
    }
    assert.ok((await t.runtimeProbe()).subscriptionStallRequests >= 1, '订阅请求必须已进入正文读取');
    const started = Date.now();
    const disconnected = await t.call({ action: 'disconnect' }, 3_000);
    assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    const result = await connecting;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'tunnel-cancelled', JSON.stringify(result));
    assert.equal(result.error?.message, '连接已取消', '取消必须走 readCapped 的取消分支，不能暴露原始流错误');
    assert.ok(Date.now() - started < 3_000, '断开取消必须在短时间内返回，不能等 30s 读取超时');
    const disk = await t.disk();
    assert.deepEqual(disk.nodes, [], '失败/取消的订阅读取不能写入新节点');
    assert.equal(demoNode.name, 'demo');
  } finally {
    t.kill();
  }
});
