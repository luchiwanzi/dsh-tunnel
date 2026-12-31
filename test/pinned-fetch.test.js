import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pinnedFetch, pinnedFetchAny } from '../lib/pinned-fetch.js';

/**
 * DNS 重绑定：守卫解析主机名并检查应答，之后的连接
 * 必须发往**那个**地址。普通 `fetch()` 会再次解析名字，
 * 所以两次查询之间发生变化的记录，会让一个检查过的
 * 公网名字落到回环地址上。这些测试固定住连接目标。
 */

/** 启动一个本地服务器并返回它的端口。 */
async function localServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

/** 把流读成字符串。 */
async function drain(stream) {
  let body = '';
  for await (const chunk of stream) body += chunk;
  return body;
}

test('pinnedFetch connects to the given address, not a fresh DNS answer', async () => {
  const { server, port } = await localServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('INTERNAL');
  });
  try {
    // URL 指向一个并不存在的主机；我们拨号的是固定的
    // 地址，所以不会发生解析，请求依然成功。
    const url = new URL(`http://rebind.invalid:${port}/secret`);
    const response = await pinnedFetch(url, '127.0.0.1', 4);
    assert.equal(response.statusCode, 200);
    assert.equal(await drain(response), 'INTERNAL');
  } finally {
    server.close();
  }
});

test('pinnedFetch preserves the original Host header', async () => {
  let seenHost = '';
  const { server, port } = await localServer((req, res) => {
    seenHost = req.headers.host;
    res.writeHead(200);
    res.end('ok');
  });
  try {
    const url = new URL(`http://subscription.example:${port}/nodes`);
    const response = await pinnedFetch(url, '127.0.0.1', 4);
    await drain(response);
    // 虚拟主机和订阅端点依赖这一点；固定地址绝不能
    // 把它改写为 IP。
    assert.equal(seenHost, `subscription.example:${port}`);
  } finally {
    server.close();
  }
});

test('pinnedFetch sends the path and query unchanged', async () => {
  let seenUrl = '';
  const { server, port } = await localServer((req, res) => {
    seenUrl = req.url;
    res.writeHead(200);
    res.end('ok');
  });
  try {
    const url = new URL(`http://host.example:${port}/sub/path?a=1&b=2`);
    const response = await pinnedFetch(url, '127.0.0.1', 4);
    await drain(response);
    assert.equal(seenUrl, '/sub/path?a=1&b=2');
  } finally {
    server.close();
  }
});

test('pinnedFetch does not follow redirects on its own', async () => {
  const { server, port } = await localServer((req, res) => {
    res.writeHead(302, { location: 'http://elsewhere.example/' });
    res.end();
  });
  try {
    const url = new URL(`http://host.example:${port}/`);
    const response = await pinnedFetch(url, '127.0.0.1', 4);
    // 手动重定向是调用方的契约：每一跳都要重新验证。
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, 'http://elsewhere.example/');
    response.resume();
  } finally {
    server.close();
  }
});

test('pinnedFetch forwards caller headers and keeps the Host it was given', async () => {
  let seen = null;
  const { server, port } = await localServer((req, res) => {
    seen = req.headers;
    res.writeHead(200);
    res.end('ok');
  });
  try {
    const url = new URL(`http://host.example:${port}/`);
    const response = await pinnedFetch(url, '127.0.0.1', 4, {
      headers: { 'user-agent': 'clash.meta/1.19.33', accept: 'text/yaml' },
    });
    await drain(response);
    assert.equal(seen['user-agent'], 'clash.meta/1.19.33');
    assert.equal(seen.accept, 'text/yaml');
    assert.equal(seen.host, `host.example:${port}`);
  } finally {
    server.close();
  }
});

test('pinnedFetch rejects when the address refuses the connection', async () => {
  // 回环地址上的 1 号端口没有进程监听，所以拨号会失败，
  // 而不是悄悄回退到一次新的解析。
  const url = new URL('http://host.example:1/');
  await assert.rejects(() => pinnedFetch(url, '127.0.0.1', 4));
});
test('pinnedFetch keeps Host and authority consistent (Node rejects a mismatch)', async () => {
  let seenHost = '';
  const { server, port } = await localServer((req, res) => {
    seenHost = req.headers.host;
    res.writeHead(200);
    res.end('ok');
  });
  try {
    // 回归：早先的实现会把 options.host 改写为 IP，同时
    // 又把 Host 请求头留作主机名，Node 因此以
    // ERR_INVALID_ARG_VALUE 拒绝请求（"Host in options.headers must match the request
    // authority"）。改为重定向套接字后两者保持一致。
    const url = new URL(`http://real-name.example:${port}/`);
    const response = await pinnedFetch(url, '127.0.0.1', 4);
    await drain(response);
    assert.equal(response.statusCode, 200);
    assert.equal(seenHost, `real-name.example:${port}`);
  } finally {
    server.close();
  }
});
test('pinnedFetchAny falls back to the next validated address when one is unreachable', async () => {
  const { server, port } = await localServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('REACHED');
  });
  try {
    // 第一个条目拨号到一个无人监听的端口，所以拨号会以带
    // 错误码的失败告终，链路前进到下一个。第二个才是活着的服务器。
    const url = new URL(`http://multi.example:${port}/`);
    const response = await pinnedFetchAny(
      url,
      [
        { address: '127.0.0.1', family: 4, port: 1 },
        { address: '127.0.0.1', family: 4 },
      ],
      { signal: AbortSignal.timeout(1500) },
    );
    assert.equal(response.statusCode, 200);
    let body = '';
    for await (const chunk of response) body += chunk;
    assert.equal(body, 'REACHED');
  } finally {
    server.close();
  }
});

test('pinnedFetchAny tries every address and reports all failures', async () => {
  const url = new URL('http://dead.example:1/');
  const error = await pinnedFetchAny(
    url,
    [
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.2', family: 4 },
    ],
    { signal: AbortSignal.timeout(1500) },
  ).catch((caught) => caught);
  assert.ok(error instanceof Error);
  assert.match(error.message, /所有地址均无法连接/);
  // 两个地址都会被点名，这样支持报告就能看出尝试过哪些。
  assert.match(error.message, /127\.0\.0\.1/);
  assert.match(error.message, /127\.0\.0\.2/);
});

test('pinnedFetchAny refuses an empty address list', async () => {
  await assert.rejects(
    () => pinnedFetchAny(new URL('http://x.example/'), []),
    /没有可连接的地址/,
  );
});

test('pinnedFetchAny does not fall back when a response was received', async () => {
  let hits = 0;
  const { server, port } = await localServer((req, res) => {
    hits += 1;
    // 404 仍然是一个答复；它不能被第二次尝试掩盖。
    res.writeHead(404);
    res.end('nope');
  });
  try {
    const url = new URL(`http://answer.example:${port}/`);
    // 两个条目都指向同一个活着的服务器，所以一旦发生回退
    // 就会表现为第二次命中。只请求一次才是契约。
    const response = await pinnedFetchAny(url, [
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    assert.equal(response.statusCode, 404);
    response.resume();
    assert.equal(hits, 1, 'a received response must stop the fallback chain');
  } finally {
    server.close();
  }
});

test('pinnedFetchAny does not dial when the caller signal is already aborted', async () => {
  let attempts = 0;
  const reason = new Error('cancelled before dial');
  const controller = new AbortController();
  controller.abort(reason);
  const connectors = {
    net: () => { attempts += 1; throw new Error('must not dial'); },
    tls: () => { attempts += 1; throw new Error('must not dial'); },
  };
  const error = await pinnedFetchAny(
    new URL('https://x.example/'),
    [{ address: '1.1.1.1', family: 4 }],
    { connectors, signal: controller.signal },
  ).catch((caught) => caught);
  assert.equal(attempts, 0, 'an already aborted caller must not initiate a dial');
  assert.equal(error, reason, 'the caller cancellation reason must be preserved');
});

test('https pinning keeps SNI and certificate validation on the original hostname', async () => {
  // 连接器接缝让我们不用真的搭起证书颁发机构，
  // 就能断言 TLS 会被要求校验什么。
  const dialled = [];
  const connectors = {
    net: () => {
      throw new Error('net connector must not be used for https');
    },
    tls: (options, callback) => {
      dialled.push(options);
      // 故意让握手失败：这个测试关注的是参数。
      const error = new Error('handshake skipped');
      error.code = 'ETEST';
      callback(error);
      return { on() {}, destroy() {} };
    },
  };

  const url = new URL('https://subscription.example/sub');
  await pinnedFetch(url, '93.184.216.34', 4, { connectors }).catch(() => {});

  assert.equal(dialled.length, 1);
  const options = dialled[0];
  // 套接字发往验证过的 IP……
  assert.equal(options.host, '93.184.216.34');
  assert.equal(options.family, 4);
  assert.equal(options.port, 443);
  // ……而 SNI 和证书校验仍然使用用户输入的名字。
  assert.equal(options.servername, 'subscription.example');
});

test('an http URL never uses the TLS connector', async () => {
  const used = [];
  const connectors = {
    net: (options, callback) => {
      used.push({ kind: 'net', options });
      const error = new Error('skipped');
      error.code = 'ETEST';
      callback(error);
      return { on() {}, destroy() {} };
    },
    tls: () => {
      used.push({ kind: 'tls' });
      throw new Error('tls connector must not be used for http');
    },
  };
  await pinnedFetch(new URL('http://plain.example/x'), '1.1.1.1', 4, { connectors }).catch(() => {});
  assert.equal(used.length, 1);
  assert.equal(used[0].kind, 'net');
  assert.equal(used[0].options.host, '1.1.1.1');
  assert.equal(used[0].options.port, 80);
});
test('an IP-literal https URL omits SNI instead of setting an invalid name', async () => {
  const dialled = [];
  const connectors = {
    net: () => { throw new Error('net connector must not be used for https') },
    tls: (options, callback) => {
      dialled.push(options);
      const error = new Error('skipped');
      error.code = 'ETEST';
      callback(error);
      return { on() {}, destroy() {} };
    },
  };
  // RFC 6066 禁止 SNI 中出现 IP；Node 会警告（DEP0123）并忽略它。
  await pinnedFetch(new URL('https://1.1.1.1/x'), '1.1.1.1', 4, { connectors }).catch(() => {});
  assert.equal(dialled.length, 1);
  assert.equal(dialled[0].servername, undefined);

  // IPv6 字面量在 URL.hostname 里会保留方括号，那同样不是合法名字。
  dialled.length = 0;
  await pinnedFetch(new URL('https://[2606:4700::1]/x'), '2606:4700::1', 6, { connectors }).catch(() => {});
  assert.equal(dialled.length, 1);
  assert.equal(dialled[0].servername, undefined);
});

test('a named https URL still sets SNI', async () => {
  const dialled = [];
  const connectors = {
    net: () => { throw new Error('unused') },
    tls: (options, callback) => {
      dialled.push(options);
      const error = new Error('skipped');
      error.code = 'ETEST';
      callback(error);
      return { on() {}, destroy() {} };
    },
  };
  await pinnedFetch(new URL('https://sub.example/x'), '1.1.1.1', 4, { connectors }).catch(() => {});
  assert.equal(dialled[0].servername, 'sub.example');
});

test('a TLS handshake failure is surfaced, not retried as an unreachable address', async () => {
  // 证书不匹配对同一个名字的所有地址都会以同样方式失败，所以
  // 重试只会掩盖真正的原因。只有拨号失败才会落到下一个地址。
  let attempts = 0;
  const connectors = {
    net: () => { throw new Error('unused') },
    tls: (options, callback) => {
      attempts += 1;
      const error = new Error('certificate has expired');
      error.code = 'CERT_HAS_EXPIRED';
      callback(error);
      return { on() {}, destroy() {} };
    },
  };
  const error = await pinnedFetchAny(
    new URL('https://bad.example/x'),
    [{ address: '1.1.1.1', family: 4 }, { address: '1.0.0.1', family: 4 }],
    { connectors },
  ).catch((caught) => caught);
  assert.equal(attempts, 1, 'a handshake failure must not be retried on the next address');
  assert.equal(error.code, 'CERT_HAS_EXPIRED', 'the original cause must survive');
  assert.doesNotMatch(error.message, /所有地址均无法连接/);
});

test('a dial failure still falls through to the next address', async () => {
  let attempts = 0;
  const connectors = {
    net: (options, callback) => {
      attempts += 1;
      const error = new Error('refused');
      error.code = 'ECONNREFUSED';
      callback(error);
      return { on() {}, destroy() {} };
    },
    tls: () => { throw new Error('unused') },
  };
  const error = await pinnedFetchAny(
    new URL('http://x.example/'),
    [{ address: '1.1.1.1', family: 4 }, { address: '1.0.0.1', family: 4 }],
    { connectors },
  ).catch((caught) => caught);
  assert.equal(attempts, 2, 'every address must be tried');
  assert.match(error.message, /所有地址均无法连接/);
});
test('an unroutable address is abandoned per-attempt, not at the caller timeout', async () => {
  // 没有路由的地址族会挂住而不是失败。没有
  // 单次尝试上限时，一个同时有两族地址的主机名会依次耗在
  // 每个不可达地址上 —— 即使列表里有可达地址，
  // 整个 fetch 也会超时。
  //
  // 连接器只需要**不连上**：包装层自己会把单次尝试的
  // 中止转成带 ABORT_ERR 的回调，正是它让
  // 链路继续前进。一个立即连上的桩永远覆盖不到这条路径。
  let attempts = 0;
  const connectors = {
    net: () => {
      attempts += 1;
      // 永远不回调：拨号挂住，就像不可路由的地址一样。
      return { on() {}, destroy() {} };
    },
    tls: () => { throw new Error('unused') },
  };
  // 把每次尝试的预算显式调小：默认 3s/次 × 2 个地址会让这条用例在 CI 里
  // 固定占 6s，而且 Windows runner 上两个同毫秒的定时器（外层 3s 与内层
  // unref 的 3s）曾出现一次「promise 还在等待但 event loop 已空」的假失败。
  // dialTimeoutMs 是 pinnedFetchAny 暴露的同一预算参数，用它复现行为即可，
  // 不必把测试押在默认常量与 3s 的墙上时间上。
  const dialTimeoutMs = 100;
  const started = Date.now();
  await pinnedFetchAny(
    new URL('http://hang.example/'),
    [{ address: '2001:db8::1', family: 6 }, { address: '1.1.1.1', family: 4 }],
    { connectors, dialTimeoutMs },
  ).catch(() => {});
  // 第一个地址必须在单次尝试预算耗尽时被放弃，这样
  // 第二个地址会在任何调用方级超时之前被尝试到。
  assert.equal(attempts, 2, 'the hanging address must not block the next one');
  assert.ok(Date.now() - started < 3_000, 'the chain must not wait out a caller timeout');
});
