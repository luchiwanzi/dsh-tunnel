import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { assertSafeTarget } from '../lib/ssrf-guard.js';
import { pinnedFetch } from '../lib/pinned-fetch.js';

/**
 * DNS 重绑定防御的端到端验证。
 *
 * `assertSafeTarget` 返回它验证过的地址，而 `pinnedFetch` 拨号的
 * 正是这个地址。这些测试模拟的攻击，是查询答案在检查
 * 与连接之间发生变化 —— 所以唯一可信的
 * 断言是“被检查的地址就是被拨号的地址”。
 */

/** 一个用 `addresses` 作答并记录每次调用的解析器替身。 */
function stubLookup(addresses) {
  const calls = [];
  const lookup = async (hostname, options) => {
    calls.push({ hostname, options });
    return addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }));
  };
  return { lookup, calls };
}

/** 启动一个回环服务器并返回它的端口。 */
async function localServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}


test('an IP literal is returned as the address to dial', async () => {
  const target = await assertSafeTarget(new URL('http://1.1.1.1/sub'));
  assert.equal(target.address, '1.1.1.1');
  assert.equal(target.family, 4);
  // 完整的已验证列表也会返回，这样调用方可以回退到另一个
  // 放行的地址，而不必再次解析名字。
  assert.deepEqual(target.addresses, [{ address: '1.1.1.1', family: 4 }]);
});

test('an IPv6 literal is returned with family 6', async () => {
  const target = await assertSafeTarget(new URL('http://[2606:4700:4700::1111]/sub'));
  assert.equal(target.address, '2606:4700:4700::1111');
  assert.equal(target.family, 6);
});

test('a public hostname returns the validated address, not the name', async () => {
  const { lookup, calls } = stubLookup(['93.184.216.34']);
  const target = await assertSafeTarget(new URL('http://example.com/sub'), { lookup });
  assert.equal(target.address, '93.184.216.34');
  assert.equal(target.family, 4);
  assert.equal(calls.length, 1);
  // `all` 很关键：只检查第一个应答会放过后面的应答。
  assert.equal(calls[0].options.all, true);
});

test('a hostname answering with an internal address is refused', async () => {
  const { lookup } = stubLookup(['93.184.216.34', '127.0.0.1']);
  await assert.rejects(
    () => assertSafeTarget(new URL('http://example.com/'), { lookup }),
    /禁止访问的内部地址/,
  );
});

test('every answer is judged, not just the first', async () => {
  // 内网记录故意放在最后：只看 addresses[0] 的守卫
  // 会放过这种情况。
  const { lookup } = stubLookup(['1.1.1.1', '10.0.0.1']);
  await assert.rejects(
    () => assertSafeTarget(new URL('http://example.com/'), { lookup }),
    /禁止访问的内部地址/,
  );
});

test('an empty answer set is refused rather than treated as safe', async () => {
  const { lookup } = stubLookup([]);
  await assert.rejects(
    () => assertSafeTarget(new URL('http://example.com/'), { lookup }),
    /无法解析/,
  );
});

test('a failing resolver is refused', async () => {
  const lookup = async () => {
    throw new Error('ENOTFOUND');
  };
  await assert.rejects(
    () => assertSafeTarget(new URL('http://example.com/'), { lookup }),
    /无法解析/,
  );
});

test('blocked hostnames never reach the resolver', async () => {
  const { lookup, calls } = stubLookup(['1.1.1.1']);
  await assert.rejects(
    () => assertSafeTarget(new URL('http://localhost/'), { lookup }),
    /禁止访问的内部地址/,
  );
  assert.equal(calls.length, 0);
});

test('an unspecified IPv6 literal is refused (:: reaches loopback on Linux)', async () => {
  await assert.rejects(
    () => assertSafeTarget(new URL('http://[::]:8080/')),
    /禁止访问的内部地址/,
  );
});

test('rebinding: the guard\'s answer is the address actually dialled', async () => {
  // 攻击方式：守卫查询时名字解析为公网地址，
  // 而任何再次解析的人都会得到回环地址。普通 fetch() 会采信
  // 第二个应答；固定地址意味着第二个应答永远不会被查询。
  //
  // 拨号通过注入的连接器观察，而不是真的去连接：
  // 一个拨号公网地址的测试必须等待超时，
  // 既慢又依赖它恰好运行所在的网络。
  let lookups = 0;
  const rebindingLookup = async () => {
    lookups += 1;
    // 第一次查询：公网。之后每次查询：回环。
    return lookups === 1
      ? [{ address: '93.184.216.34', family: 4 }]
      : [{ address: '127.0.0.1', family: 4 }];
  };

  const url = new URL('http://rebind.example/admin');
  const target = await assertSafeTarget(url, { lookup: rebindingLookup });

  // 守卫批准了公网地址并把它返回。
  assert.equal(target.address, '93.184.216.34');
  assert.equal(lookups, 1);

  // 记录套接字被要求发往哪里，然后让拨号失败，这样测试
  // 永远不会真正触碰网络。
  const dialled = [];
  const connectors = {
    net: (options, callback) => {
      dialled.push(options);
      const error = new Error('dial observed');
      error.code = 'ETEST';
      callback(error);
      return { on() {}, destroy() {} };
    },
    tls: () => {
      throw new Error('tls connector must not be used for http');
    },
  };
  await pinnedFetch(url, target.address, target.family, { connectors }).catch(() => {});

  assert.equal(dialled.length, 1);
  // 决定性的性质：套接字去了已验证的地址，而不是
  // 第二次解析本会产生的回环应答。
  assert.equal(dialled[0].host, '93.184.216.34');
  assert.equal(lookups, 1, 'pinnedFetch must not resolve the name again');
});

test('rebinding: a name that answers loopback is refused before any connection', async () => {
  const { server, port } = await localServer((req, res) => {
    res.writeHead(200);
    res.end('INTERNAL');
  });
  try {
    // 这里的**第一个**应答就已经是内网地址，这是普通的
    // “订阅指向路由器”的情形。
    const internalLookup = async () => [{ address: '127.0.0.1', family: 4 }];
    await assert.rejects(
      () => assertSafeTarget(new URL(`http://evil.example:${port}/`), { lookup: internalLookup }),
      /禁止访问的内部地址/,
    );
  } finally {
    server.close();
  }
});
