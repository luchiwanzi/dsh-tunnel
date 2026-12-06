import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSubscription, parseUserinfo } from '../lib/subscription.js';

// 基础工具：把一个 URI 节点包成订阅文本
function uriList(...uris) {
  return uris.join('\n');
}

test('parseUserinfo 解析合法头部', () => {
  const info = parseUserinfo('upload=1000; download=2000; total=3000; expire=1700000000');
  assert.deepEqual(info, { upload: 1000, download: 2000, total: 3000, expire: 1700000000 });
});

test('parseUserinfo 忽略非法键和负数', () => {
  const info = parseUserinfo('upload=-1; foo=123; total=500');
  assert.deepEqual(info, { total: 500 });
});

test('parseUserinfo 空值返回 null', () => {
  assert.equal(parseUserinfo(''), null);
  assert.equal(parseUserinfo(null), null);
});

test('解析 SS 节点', () => {
  const b64 = Buffer.from('aes-128-gcm:secret123@example.com:8388').toString('base64');
  const uri = 'ss://' + b64 + '#我的节点';
  const result = parseSubscription(uriList(uri));
  assert.equal(result.nodes.length, 1);
  const node = result.nodes[0];
  assert.equal(node.type, 'ss');
  assert.equal(node.server, 'example.com');
  assert.equal(node.port, 8388);
  assert.equal(node.cipher, 'aes-128-gcm');
  assert.equal(node.password, 'secret123');
  assert.equal(node.name, '我的节点');
});

test('解析 trojan 节点并默认端口 443', () => {
  const uri = 'trojan://password@example.com#trojan-node';
  const result = parseSubscription(uriList(uri));
  const node = result.nodes[0];
  assert.equal(node.type, 'trojan');
  assert.equal(node.port, 443);
  assert.equal(node.password, 'password');
});

test('解析 socks5 节点', () => {
  const uri = 'socks5://user:pass@example.com:1080#socks';
  const result = parseSubscription(uriList(uri));
  const node = result.nodes[0];
  assert.equal(node.type, 'socks5');
  assert.equal(node.username, 'user');
  assert.equal(node.password, 'pass');
});

test('解析 http 节点默认端口', () => {
  const result = parseSubscription(uriList('http://example.com#http-node'));
  const node = result.nodes[0];
  assert.equal(node.type, 'http');
  assert.equal(node.port, 80);
});

test('解析 Clash YAML 的 proxies 列表', () => {
  const yaml = [
    'proxies:',
    '  - name: node1',
    '    type: ss',
    '    server: example.com',
    '    port: 443',
    '    cipher: aes-256-gcm',
    '    password: pass123',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.format, 'clash');
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].name, 'node1');
});

test('跳过缺少必要字段的节点', () => {
  const yaml = [
    'proxies:',
    '  - name: bad',
    '    type: ss',
    '    server: example.com',
    '  - name: good',
    '    type: ss',
    '    server: example.com',
    '    port: 443',
    '    cipher: aes-256-gcm',
    '    password: pass',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].name, 'good');
  // The sentence names the field that was actually wrong: a node missing only
  // its port is a different problem from one speaking an unsupported protocol,
  // and the old shared "缺少必要字段" line could not tell them apart.
  assert.ok(result.warnings.some((w) => w.includes('已跳过') && w.includes('ss') && w.includes('port')));
});

test('skip-cert-verify 节点被标记为 insecure', () => {
  const yaml = [
    'proxies:',
    '  - name: insecure-node',
    '    type: vmess',
    '    server: example.com',
    '    port: 443',
    '    uuid: abc',
    '    tls: true',
    '    skip-cert-verify: true',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].insecure, true);
  assert.ok(result.warnings.some((w) => w.includes('证书校验')));
});

test('正常节点 insecure 为 false', () => {
  const yaml = [
    'proxies:',
    '  - name: secure-node',
    '    type: ss',
    '    server: example.com',
    '    port: 443',
    '    cipher: aes-256-gcm',
    '    password: pass',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.nodes[0].insecure, false);
});

test('保留 Clash hosts 映射', () => {
  // hosts 的 key 必须就是某个节点的 server：这正是 providers 的真实用法
  // （伪域名当 server，在这里映射到真实 CDN 域名）。能力没变，只是其余 key
  // 不再被放行，见下面的 restrictHosts 用例。
  const yaml = [
    'hosts:',
    '  "fake.example": "real.example"',
    'proxies:',
    '  - name: n',
    '    type: ss',
    '    server: fake.example',
    '    port: 443',
    '    cipher: aes-256-gcm',
    '    password: p',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.deepEqual(result.hosts, { 'fake.example': 'real.example' });
});

test('hosts 过滤原型污染键', () => {
  const yaml = [
    'hosts:',
    '  "__proto__": "evil"',
    '  "constructor": "evil"',
    '  "ok": "1.2.3.4"',
    'proxies:',
    '  - name: n',
    '    type: ss',
    '    server: ok',
    '    port: 443',
    '    cipher: aes-256-gcm',
    '    password: p',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.deepEqual(result.hosts, { ok: '1.2.3.4' });
});

test('空内容抛出异常', () => {
  assert.throws(() => parseSubscription(''), /配置内容为空/);
  assert.throws(() => parseSubscription('   '), /配置内容为空/);
});

test('无法识别的格式抛出异常', () => {
  assert.throws(() => parseSubscription('this is not a subscription'), /无法识别内容格式/);
});

test('端口范围校验', () => {
  const bad = uriList('socks5://example.com:99999#bad');
  assert.throws(() => parseSubscription(bad), /无法识别内容格式|没有可用节点/);
});

test('未知节点类型在解析期被剔除并给出可读警告', () => {
  const yaml = [
    'proxies:',
    '  - name: 香港 01',
    '    type: ss',
    '    server: 1.2.3.4',
    '    port: 443',
    '    cipher: aes-128-gcm',
    '    password: p',
    '  - name: 未来协议',
    '    type: quasimodo',
    '    server: 5.6.7.8',
    '    port: 443',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].name, '香港 01');
  const warning = result.warnings.join(' ');
  // The type and the node name both have to appear: the old message said only
  // that something was skipped, which left the user with no way to find it.
  assert.ok(warning.includes('quasimodo'), warning);
  assert.ok(warning.includes('未来协议'), warning);
});

test('全部节点类型都不支持时，异常信息说明原因', () => {
  const yaml = ['proxies:', '  - {name: a, type: quasimodo, server: 1.2.3.4, port: 443}'].join('\n');
  assert.throws(
    () => parseSubscription(yaml),
    (error) => error.message.includes('quasimodo'),
  );
});

test('支持的协议类型不被误剔除', () => {
  const types = ['ss', 'vmess', 'vless', 'trojan', 'hysteria2', 'tuic', 'socks5', 'http', 'anytls', 'mieru', 'tailscale'];
  const yaml = ['proxies:', ...types.map((type, index) => `  - {name: n${index}, type: ${type}, server: 1.2.3.${index + 1}, port: 443}`)].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.nodes.length, types.length);
});

test('tailscale 节点不被当作未知协议剔除', () => {
  // The pinned core accepts `tailscale` (measured on v1.19.33), and real
  // tailscale entries carry no server/port at all. Both halves matter: a
  // whitelist that omits the type drops a working node, and one that keeps it
  // but still demands server/port drops it one step later.
  const yaml = [
    'proxies:',
    '  - {name: "TS 出口", type: tailscale, "private-key": "tskey-auth-abc"}',
    '  - {name: ok1, type: ss, server: 1.2.3.4, port: 443, cipher: aes-128-gcm, password: p}',
  ].join('\n');
  const result = parseSubscription(yaml);
  assert.equal(result.nodes.length, 2);
  assert.equal(result.nodes[0].name, 'TS 出口');
  assert.equal(result.nodes[0].type, 'tailscale');
  assert.ok(!result.warnings.join(' ').includes('tailscale'), result.warnings.join(' '));
});

test('警告中的节点名不携带控制字符', () => {
  // The name comes straight from the provider's YAML. It reaches the settings
  // page and the log, so an embedded ESC/BEL must not survive: React escapes
  // the markup, but the terminal does not.
  const yaml = [
    'proxies:',
    '  - {name: "bad\\u001b[31mNode\\u0007", type: quasimodo, server: 1.2.3.4, port: 443}',
    '  - {name: ok, type: ss, server: 1.2.3.4, port: 443, cipher: aes-128-gcm, password: p}',
  ].join('\n');
  const result = parseSubscription(yaml);
  const warning = result.warnings.join(' ');
  assert.ok(result.nodes.length === 1);
  assert.ok(!/\p{Cc}/u.test(warning), JSON.stringify(warning));
});

test('解析 vless 节点：保留 VLESS Encryption 与 TCP+HTTP 伪装', () => {
  // 回归用例：这两个参数以前在 URI 解析时被静默丢弃，内核于是用裸 VLESS/TCP
  // 去握手，服务器在第一个字节断开 —— 表现为「TCP 能连、TLS 立刻断」，排查
  // 成本远高于解析失败。服务器、UUID、密钥均为文档保留值/占位符。
  const key = 'A'.repeat(43);
  const uri =
    'vless://00000000-0000-4000-8000-000000000000@[2001:db8::1]:8443' +
    `?security=none&encryption=mlkem768x25519plus.native.0rtt.${key}` +
    '&headerType=http&type=tcp&host=cdn.example.com#vless-http';
  const node = parseSubscription(uriList(uri)).nodes[0];
  assert.equal(node.network, 'http');
  assert.equal(node.encryption, `mlkem768x25519plus.native.0rtt.${key}`);
  assert.deepEqual(node['http-opts'], {
    method: 'GET',
    path: ['/'],
    headers: { Host: ['cdn.example.com'] },
  });
  assert.equal(node.tls, undefined);
});

test('解析 vless 节点：未声明加密与伪装时不写入多余字段', () => {
  const uri = 'vless://00000000-0000-4000-8000-000000000000@example.com:443?security=tls&type=tcp#plain';
  const node = parseSubscription(uriList(uri)).nodes[0];
  assert.equal(node.network, 'tcp');
  assert.equal(node.encryption, undefined);
  assert.equal(node['http-opts'], undefined);
  assert.equal(node.tls, true);
});

test('解析 vless 节点：形状不对的 encryption 被丢弃，节点仍然保留', () => {
  // 内核解析 proxies 时是整份数组一起校验的：一个坏 encryption 会让整份配置
  // 被拒，用户一个节点都用不了。所以这里只保留形状合法的值，并给出提示。
  const uri =
    'vless://00000000-0000-4000-8000-000000000000@example.com:8443' +
    '?security=none&encryption=PLACEHOLDER&type=tcp#bad-encryption';
  const result = parseSubscription(uriList(uri));
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].encryption, undefined);
  assert.equal(result.nodes[0].__invalidEncryption, undefined);
  assert.ok(result.warnings.some((warning) => warning.includes('加密参数')));
});

test('解析 vless 节点：base64 的 + 被解码成空格后视为形状不对', () => {
  // URLSearchParams 按 form-urlencoded 解析，裸 + 会变成空格，密钥当场损坏。
  const uri =
    'vless://00000000-0000-4000-8000-000000000000@example.com:8443' +
    '?security=none&encryption=mlkem768x25519plus.native.0rtt.abc+def&type=tcp#plus';
  const result = parseSubscription(uriList(uri));
  assert.equal(result.nodes[0].encryption, undefined);
  assert.ok(result.warnings.some((warning) => warning.includes('加密参数')));
});

test('解析 vless 节点：type=http 是 HTTP/2 传输，不是 TCP 伪装', () => {
  const uri =
    'vless://00000000-0000-4000-8000-000000000000@example.com:443' +
    '?security=tls&type=http&host=cdn.example.com&path=%2Fh2#h2-node';
  const node = parseSubscription(uriList(uri)).nodes[0];
  assert.equal(node.network, 'h2');
  assert.deepEqual(node['h2-opts'], { host: ['cdn.example.com'], path: '/h2' });
  assert.equal(node['http-opts'], undefined);
});

test('解析 vless 节点：headerType=http 才是 TCP 上的 HTTP 伪装', () => {
  const uri =
    'vless://00000000-0000-4000-8000-000000000000@example.com:443' +
    '?security=none&type=tcp&headerType=http&host=cdn.example.com#obfs-node';
  const node = parseSubscription(uriList(uri)).nodes[0];
  assert.equal(node.network, 'http');
  assert.equal(node['h2-opts'], undefined);
  assert.deepEqual(node['http-opts'], {
    method: 'GET',
    path: ['/'],
    headers: { Host: ['cdn.example.com'] },
  });
});

test('解析 vless 节点：h2 的 host 按逗号拆成数组', () => {
  const uri =
    'vless://00000000-0000-4000-8000-000000000000@example.com:443' +
    '?security=tls&type=http&host=a.example.com,b.example.com&path=%2Fh2#h2-multi';
  const node = parseSubscription(uriList(uri)).nodes[0];
  assert.deepEqual(node['h2-opts'].host, ['a.example.com', 'b.example.com']);
});

test('解析 vless 节点：大写 type / headerType / security 不再退化', () => {
  // 部分面板导出 type=HTTP、headerType=HTTP、security=TLS；原样比较会让节点
  // 静默退化成 TCP（或丢失 TLS），表现是"连上就断"而不是报错。
  const h2 = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=TLS&type=HTTP&host=cdn.example.com&path=%2Fh2#h2-upper'),
  ).nodes[0];
  assert.equal(h2.network, 'h2');
  assert.equal(h2.tls, true);

  const obfs = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=none&type=TCP&headerType=HTTP&host=cdn.example.com#obfs-upper'),
  ).nodes[0];
  assert.equal(obfs.network, 'http');
  assert.deepEqual(obfs['http-opts'].headers, { Host: ['cdn.example.com'] });

  const ws = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=none&type=WS&path=%2Fws#ws-upper'),
  ).nodes[0];
  assert.equal(ws.network, 'ws');
  assert.equal(ws['ws-opts'].path, '/ws');
});

test('解析 vless 节点：h2 默认 host 对 IPv6 字面量补方括号', () => {
  // :authority 里的 IPv6 必须写成 [addr]，否则 2001:db8::1 会被按最后一个冒号
  // 拆成 host + port。
  const node = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@[2001:db8::1]:443?security=none&type=http#h2v6'),
  ).nodes[0];
  assert.deepEqual(node['h2-opts'].host, ['[2001:db8::1]']);
});

test('解析 vless 节点：TCP 伪装的 Host 头按逗号拆分', () => {
  const node = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=none&type=tcp&headerType=http&host=a.com,b.com#obfs'),
  ).nodes[0];
  assert.deepEqual(node['http-opts'].headers, { Host: ['a.com', 'b.com'] });
});

test('解析 vless 节点：多 host 时 SNI 只取第一个', () => {
  const node = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=tls&type=http&host=a.com,b.com#sni'),
  ).nodes[0];
  assert.equal(node.servername, 'a.com');
  assert.deepEqual(node['h2-opts'].host, ['a.com', 'b.com']);
});

test('解析 vless 节点：headerType=http 只在 tcp 上生效', () => {
  // type=kcp / quic 不能被改写成 HTTP 伪装，否则传输方式被静默换掉。
  const node = parseSubscription(
    uriList('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=none&type=kcp&headerType=http#kcp'),
  ).nodes[0];
  assert.equal(node.network, 'kcp');
  assert.equal(node['http-opts'], undefined);
});

test('解析 trojan 节点：type=http 映射为 h2', () => {
  const node = parseSubscription(uriList('trojan://pw@example.com:443?type=http&host=a.com,b.com#tj-h2')).nodes[0];
  assert.equal(node.network, 'h2');
  assert.deepEqual(node['h2-opts'].host, ['a.com', 'b.com']);
});

test('解析 vless 节点：encryption 的 none 大小写变体不触发警告', () => {
  for (const enc of ['NONE', 'None']) {
    const node = parseSubscription(
      uriList(`vless://00000000-0000-4000-8000-000000000000@example.com:443?security=none&encryption=${enc}#n`),
    ).nodes[0];
    assert.equal(node.encryption, 'none', enc);
    assert.notEqual(node.__invalidEncryption, true, enc);
  }
});
