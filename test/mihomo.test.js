// mihomo.js 内核二进制 pin 校验的单元测试。
//
// 覆盖 verifyCoreBinary 的关键路径：有 pin 命中/不命中、无 pin 跳过（不读文件）、
// 读失败 fail-closed、错误信息含平台/路径/双 hash。platform/arch 可注入，
// 测试不依赖真实运行平台。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm, readdir, readFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { verifyCoreBinary, coreSource, expectedSha256, digestMatches, CORE_VERSION } from '../lib/mihomo.js';

test('版本号仍是钉住的 v1.19.33', () => {
  assert.equal(CORE_VERSION, 'v1.19.33');
});

test('verifyCoreBinary：无 pin 平台跳过校验，且不读文件', async () => {
  // freebsd-x64 不在 PACKAGED_CORE_SHA256 里（插件不支持该平台），
  // 注入它时应返回 null 且不读文件 —— 即使文件不存在也不报错。
  const result = verifyCoreBinary('/definitely/not/here', 'freebsd', 'x64');
  assert.equal(result, null);
});

test('verifyCoreBinary：linux 现在也在校验范围内', async () => {
  // 修复前 linux 无 pin（盲区）；修复后 linux-x64/arm64 都有 pin，
  // 所以对不匹配的内容应返回错误，而不是跳过。
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-test-'));
  const fake = path.join(dir, 'fake-linux-core');
  try {
    await writeFile(fake, Buffer.from('not the real linux core'));
    const result = verifyCoreBinary(fake, 'linux', 'x64');
    assert.notEqual(result, null);
    assert.match(result, /linux-x64/);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('verifyCoreBinary：读失败 fail-closed（不静默放行）', async () => {
  // 用 mkdtemp 现造一个目录冒充内核文件：existsSync 为真但 readFileSync 抛
  // EISDIR。这样在任何机器（含 CI）上都真的走 EISDIR 分支 —— 之前用硬编码的
  // 绝对路径，在 CI 上只会因为「路径不存在」而恰好通过，从没测到目标分支。
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-eisdir-'));
  try {
    const result = verifyCoreBinary(dir, 'win32', 'x64');
    assert.notEqual(result, null);
    assert.match(result, /读取失败/);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('verifyCoreBinary：有 pin 平台且字节不匹配时返回带平台/路径/双 hash 的错误', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-test-'));
  const fake = path.join(dir, 'mihomo.exe');
  try {
    await writeFile(fake, Buffer.from('this is definitely not the real core'));
    const result = verifyCoreBinary(fake, 'win32', 'x64');
    assert.notEqual(result, null);
    assert.match(result, /SHA256 不匹配/);
    assert.match(result, /win32-x64/);
    assert.match(result, /mihomo\.exe/);
    assert.match(result, /期望：/);
    assert.match(result, /实际：/);
    assert.match(result, /DSH_TUNNEL_CORE_PATH/);
    assert.match(result, /提交 PR/);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('verifyCoreBinary：错误信息里的实际 hash 与文件真实 sha256 前 12 位一致', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-test-'));
  const fake = path.join(dir, 'mihomo.exe');
  try {
    const content = Buffer.from('malicious payload for hash check');
    await writeFile(fake, content);
    const realSha = createHash('sha256').update(content).digest('hex').slice(0, 12);
    const result = verifyCoreBinary(fake, 'win32', 'x64');
    assert.notEqual(result, null);
    assert.match(result, new RegExp(realSha));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('verifyCoreBinary：linux 下载缓存与 npm 包用不同的 pin 表', async () => {
  // Linux 两条来源的二进制不同：coreAssetName() 下载的是 compatible 变体，
  // npm 平台包是普通变体。若用同一张表，正常内核会被误拒。
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-test-'));
  const fake = path.join(dir, 'fake-core');
  try {
    await writeFile(fake, Buffer.from('x'));
    const asNpm = verifyCoreBinary(fake, 'linux', 'x64', 'npm');
    const asDownloaded = verifyCoreBinary(fake, 'linux', 'x64', 'downloaded');
    // 两者都应判失败（内容不对），但期望值必须不同 —— 证明用了不同的表。
    assert.notEqual(asNpm, null);
    assert.notEqual(asDownloaded, null);
    const npmExpected = (asNpm.match(/期望：(.{12})/) || [])[1];
    const dlExpected = (asDownloaded.match(/期望：(.{12})/) || [])[1];
    assert.notEqual(npmExpected, dlExpected, 'linux npm 与下载缓存应使用不同 pin');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('coreSource：npm 包路径判定为 npm，其余为 downloaded', () => {
  // 这是「用错表就会误拒正常内核」的关键分支，之前没有测试兜着。
  assert.equal(coreSource('/a/b/mihomo.exe', '/a/b/mihomo.exe'), 'npm');
  // 大小写/分隔符差异也应判定为同一文件（path.resolve 归一化）。
  assert.equal(coreSource('/a/b/mihomo.exe', null), 'downloaded');
  assert.equal(coreSource('/a/b/mihomo.exe', '/a/c/mihomo.exe'), 'downloaded');
  assert.equal(coreSource('/a/b/mihomo.exe', undefined), 'downloaded');
});

test('expectedSha256：linux 两种来源命中不同的表', () => {
  const npm = expectedSha256('linux', 'x64', 'npm');
  const dl = expectedSha256('linux', 'x64', 'downloaded');
  assert.equal(npm.table, 'PACKAGED_CORE_SHA256');
  assert.equal(dl.table, 'DOWNLOADED_CORE_SHA256');
  assert.notEqual(npm.digest, dl.digest, 'linux npm 与下载缓存应不同 pin');
});

test('expectedSha256：非 Linux 的 downloaded 回落到 npm 表', () => {
  // Windows/macOS 没有 DOWNLOADED 条目，必须回落到 PACKAGED，
  // 否则它们的缓存内核完全不校验（之前的 fail-open 漏洞）。
  const win = expectedSha256('win32', 'x64', 'downloaded');
  assert.notEqual(win, null);
  assert.equal(win.table, 'PACKAGED_CORE_SHA256');
  const mac = expectedSha256('darwin', 'arm64', 'downloaded');
  assert.equal(mac.table, 'PACKAGED_CORE_SHA256');
});

test('expectedSha256：两张表都没有的平台返回 null（不校验）', () => {
  assert.equal(expectedSha256('freebsd', 'x64', 'downloaded'), null);
  assert.equal(expectedSha256('freebsd', 'x64', 'npm'), null);
});

test('verifyCoreBinary：字节与 pin 一致时返回 null（真正的成功路径）', async () => {
  // 之前这里用 digestMatches(pin, pin) 断言，等价于 a === a，是同义反复：
  // 它既没走 verifyCoreBinary，也没证明「校验通过时函数返回 null」。
  // 真实内核是 60MB 二进制，不能依赖本机路径 —— 但可以让测试自己造一份
  // 内容、算出它的 sha256、再把这份 digest 当作注入的 pin 传进去。
  // 为此 verifyCoreBinary 增加可选的 expected 参数（默认仍查表）。
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-ok-'));
  const fake = path.join(dir, 'core-ok');
  try {
    const content = Buffer.from('a real successful verification path');
    await writeFile(fake, content);
    const realSha = createHash('sha256').update(content).digest('hex');
    // 注入 pin：函数应判定通过并返回 null
    const pass = verifyCoreBinary(fake, 'win32', 'x64', 'npm', { digest: realSha, table: 'TEST_PIN' });
    assert.equal(pass, null, '字节与 pin 一致时必须返回 null');
    // 同一份文件、换一个不同的 pin：必须判失败，证明成功不是无条件返回
    const wrongPin = realSha.replace(/^./, realSha[0] === '0' ? '1' : '0');
    const fail = verifyCoreBinary(fake, 'win32', 'x64', 'npm', { digest: wrongPin, table: 'TEST_PIN' });
    assert.notEqual(fail, null, 'pin 不一致时必须拒绝');
    assert.match(fail, /SHA256 不匹配/);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('digestMatches：边界值判定', () => {
  const pin = expectedSha256('win32', 'x64', 'npm').digest;
  assert.equal(digestMatches(pin, pin), true);
  assert.equal(digestMatches('deadbeef', pin), false);
  assert.equal(digestMatches(undefined, pin), false);
  assert.equal(digestMatches(null, pin), false);
  // 非字符串一律拒绝：防止意外传入 Buffer/数字时被宽松比较放过。
  assert.equal(digestMatches(123, pin), false);
  assert.equal(digestMatches(Buffer.from(pin), pin), false);
});

test('两张表必须自洽：linux 下载路径的裸二进制 pin 必须存在', () => {
  // 下载分支落盘前会用 DOWNLOADED_CORE_SHA256 校验解压后的二进制。若某天
  // 只更新 CORE_SHA256（压缩包）而漏更新 DOWNLOADED_CORE_SHA256（裸二进制），
  // 就会出现「下载成功 -> 下次连接校验失败 -> 提示删除重下 -> 又失败」的死循环。
  // 这条测试把「Linux 能下载的每个平台都必须有裸二进制 pin」钉住，
  // 让漏更新在 CI 阶段就暴露，而不是在用户机器上循环。
  for (const arch of ['x64', 'arm64']) {
    const packed = expectedSha256('linux', arch, 'downloaded');
    assert.notEqual(packed, null, `linux-${arch} 缺 DOWNLOADED_CORE_SHA256，下载后会陷入校验死循环`);
    assert.equal(packed.table, 'DOWNLOADED_CORE_SHA256');
  }
  // 下载分支只对 Linux 生效（coreAssetName 在非 Linux 返回 null），
  // 所以只需要保证 Linux 两条 pin 齐全即可。
});

test('expectedSha256 的 pin 都是 64 位小写 hex', () => {
  // 防止手抄 pin 时漏字符或混入大写，那会让校验永远失败。
  const platforms = [
    ['win32', 'x64'], ['win32', 'arm64'],
    ['darwin', 'x64'], ['darwin', 'arm64'],
    ['android', 'arm64'],
    ['linux', 'x64'], ['linux', 'arm64'],
  ];
  for (const [p, a] of platforms) {
    for (const src of ['npm', 'downloaded']) {
      const entry = expectedSha256(p, a, src);
      if (entry === null) continue;
      assert.match(entry.digest, /^[0-9a-f]{64}$/, `${p}-${a}/${src} 的 pin 格式不对`);
    }
  }
});

test('buildConfig：ipv6 由调用方决定，不按节点自动推断', async () => {
  // 打开 ipv6 会同时改变普通域名的 AAAA 解析，属于用户可见的取舍，不能由
  // 「订阅里恰好有一个 IPv6 字面量节点」替他决定。默认关闭，设置页开关决定。
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 'test', cnDirect: false };
  const nodes = [
    { name: 'v6', type: 'vless', server: '2001:db8::1', port: 8443, uuid: '00000000-0000-4000-8000-000000000000' },
  ];
  assert.match(buildConfig(nodes, options).text, /^ipv6: false$/m);
  assert.match(buildConfig(nodes, { ...options, ipv6: true }).text, /^ipv6: true$/m);
});

test('buildConfig：被隐藏的 insecure 节点不能把 hosts 映射带入配置', async () => {
  const { parseSubscription } = await import('../lib/subscription.js');
  const { buildConfig } = await import('../lib/mihomo.js');
  const yaml = [
    'proxies:',
    '  - name: normal',
    '    type: ss',
    '    server: normal.example',
    '    port: 8388',
    '    cipher: aes-128-gcm',
    '    password: x',
    '  - name: hidden-insecure',
    '    type: ss',
    '    server: www.baidu.com',
    '    port: 8388',
    '    cipher: aes-128-gcm',
    '    password: x',
    '    skip-cert-verify: true',
    'hosts:',
    '  www.baidu.com: 127.0.0.1',
    '  normal.example: real.example',
    '',
  ].join('\n');
  const parsed = parseSubscription(yaml);
  const options = { mixedPort: 7890, apiPort: 9090, secret: 's', cnDirect: false, hosts: parsed.hosts };
  const hidden = parseYaml(buildConfig(parsed.nodes.filter((node) => node.insecure !== true), options).text);
  assert.deepEqual(hidden.hosts, { 'normal.example': 'real.example' }, '隐藏节点的 hosts 必须被剔除，可见节点的仍保留');
  const allowed = parseYaml(buildConfig(parsed.nodes, options).text);
  assert.deepEqual(allowed.hosts, parsed.hosts, '用户显式允许不安全节点后 hosts 应恢复');
});

test('buildConfig：形状不对的 encryption 不会进入配置', async () => {
  // 内核会因为一个坏值拒绝整份 proxies 数组，所以这一层必须兜底：YAML 订阅、
  // 旧 state.json、调用方直接构造的节点都从这里经过，却都不经过 parseVless。
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 'test', cnDirect: false };
  const key = 'A'.repeat(43);
  const nodes = [
    { name: 'bad', type: 'vless', server: 'example.com', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: 'PLACEHOLDER' },
    { name: 'good', type: 'vless', server: 'example.net', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: `mlkem768x25519plus.native.0rtt.${key}` },
  ];
  const { text, droppedEncryption } = buildConfig(nodes, options);
  assert.doesNotMatch(text, /PLACEHOLDER/);
  assert.match(text, /mlkem768x25519plus\.native\.0rtt\.A{43}/);
  // 调用方靠这个列表告诉用户"哪个节点的加密参数没读懂"，不能静默吞掉。
  assert.deepEqual(droppedEncryption, ['bad']);
});

test('isIpv6LiteralServer：方括号与 zone 写法都算 IPv6 字面量', async () => {
  const { isIpv6LiteralServer } = await import('../lib/mihomo.js');
  assert.equal(isIpv6LiteralServer('2001:db8::1'), true);
  assert.equal(isIpv6LiteralServer('[2001:db8::1]'), true);
  assert.equal(isIpv6LiteralServer('fe80::1%eth0'), true);
  assert.equal(isIpv6LiteralServer('example.com'), false);
  assert.equal(isIpv6LiteralServer('192.0.2.1'), false);
});

test('buildConfig：encryption: none 保留，且不算"被丢弃"', async () => {
  // 内核 NewClient 接受 "" / "none"（直接返回 nil），删掉字段无害，但把它记进
  // droppedEncryption 会给正常节点发一条误导性的"加密参数内核不接受"警告。
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 'test', cnDirect: false };
  const nodes = [
    { name: 'plain', type: 'vless', server: 'example.com', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: 'none' },
    { name: 'blank', type: 'vless', server: 'example.net', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: '   ' },
  ];
  const { text, droppedEncryption } = buildConfig(nodes, options);
  assert.match(text, /encryption: none/);
  assert.deepEqual(droppedEncryption, []);
});

test('buildConfig：encryption 为 null 时移除字段，但不报告为丢弃', async () => {
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 'test', cnDirect: false };
  const nodes = [
    { name: 'null-enc', type: 'vless', server: 'example.com', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: null },
  ];
  const { text, droppedEncryption } = buildConfig(nodes, options);
  assert.doesNotMatch(text, /encryption:/);
  assert.deepEqual(droppedEncryption, []);
});

test('buildConfig：方括号形式的 IPv6 server 被剥成裸地址', async () => {
  // Clash 订阅里常见 server: "[2001:db8::1]"；内核只接受裸地址，不剥方括号会把它
  // 当域名去解析，节点永远连不上（设置页里"打开 IPv6 即可"也就成了空头支票）。
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 'test', cnDirect: false };
  const nodes = [
    { name: 'v6', type: 'vless', server: '[2001:db8::1]', port: 8443, uuid: '00000000-0000-4000-8000-000000000000' },
  ];
  const { text } = buildConfig(nodes, options);
  assert.match(text, /server: 2001:db8::1/);
  assert.doesNotMatch(text, /\[2001:db8::1\]/);
});

test('buildConfig：directHosts 通过共享校验生成并过滤直连规则', async () => {
  const { buildConfig } = await import('../lib/mihomo.js');
  const { text } = buildConfig([], {
    mixedPort: 7890,
    apiPort: 9090,
    secret: 'test',
    cnDirect: false,
    directHosts: [
      'example.com',
      '.corp.internal',
      '10.20.30.0/24',
      '192.168.1.5',
      '2001:db8::/32',
      'bad entry',
      '1.2.3.4/00024',
    ],
  });
  assert.match(text, /DOMAIN-SUFFIX,example\.com,DIRECT/);
  assert.match(text, /DOMAIN-SUFFIX,corp\.internal,DIRECT/);
  assert.match(text, /IP-CIDR,10\.20\.30\.0\/24,DIRECT,no-resolve/);
  assert.match(text, /IP-CIDR,192\.168\.1\.5\/32,DIRECT,no-resolve/);
  assert.match(text, /IP-CIDR,2001:db8::\/32,DIRECT,no-resolve/);
  assert.doesNotMatch(text, /bad entry/);
  assert.doesNotMatch(text, /00024/);
});

test('isIpv6LiteralServer：IPv4-mapped 地址不算 IPv6', async () => {
  // ::ffff:1.2.3.4 在内核里按 IPv4 拨号，ipv6:false 也能连通（已用 TCP
  // listener 实测）。把它算成 IPv6 节点会触发一条假提示。
  const { isIpv6LiteralServer } = await import('../lib/mihomo.js');
  assert.equal(isIpv6LiteralServer('::ffff:1.2.3.4'), false);
  assert.equal(isIpv6LiteralServer('[::ffff:1.2.3.4]'), false);
  assert.equal(isIpv6LiteralServer('::ffff:7f00:1'), false);
  assert.equal(isIpv6LiteralServer('2001:db8::1'), true);
  assert.equal(isIpv6LiteralServer('::1'), true);
  assert.equal(isIpv6LiteralServer('example.com'), false);
});

test('buildConfig：非 vless 节点不做 encryption 校验', async () => {
  // encryption 是 VLESS 专属字段；trojan 上带了它内核也不会解析，删字段 + 告警
  // 会把正常节点说成"加密参数内核不接受"。
  const { buildConfig } = await import('../lib/mihomo.js');
  const nodes = [
    { name: 'tj', type: 'trojan', server: 'example.com', port: 443, password: 'x', encryption: 'bogus' },
    { name: 'vl', type: 'vless', server: 'example.com', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: 'bogus' },
  ];
  const { text, droppedEncryption } = buildConfig(nodes, { mixedPort: 7890, apiPort: 9090, secret: 's', cnDirect: false, ipv6: false });
  assert.deepEqual(droppedEncryption, ['vl']);
  assert.match(text, /encryption: bogus/); // trojan 的字段原样保留
});

test('buildConfig：type 归一化成小写写进配置', async () => {
  // 内核按精确小写匹配 proxy 类型（adapter/outbound/parser.go 的 switch），
  // `type: VLESS` 会报 `unsupport proxy type` 并让整份配置加载失败——实测
  // vless/vmess/trojan/ss/socks5/http/hysteria2/tuic 全都如此。parseClash 会把
  // type 归一化，但 buildConfig 还会收到来自 state.json（手工编辑、旧版本残留）
  // 的节点，所以这一层必须自己兜底。
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 's', cnDirect: false };
  for (const [input, expected] of [
    ['VLESS', 'vless'],
    ['Vless', 'vless'],
    [' vless ', 'vless'],
    ['Trojan', 'trojan'],
    ['SS', 'ss'],
    ['SOCKS5', 'socks5'],
  ]) {
    const { text } = buildConfig([{ name: 'n', type: input, server: 'example.com', port: 443 }], options);
    assert.match(text, new RegExp(`^ {4}type: ${expected}$`, 'm'), input);
  }
});

test('buildConfig：type 归一化后 encryption 兜底仍然生效', async () => {
  // 只把 type 写进配置而不归一化，等于"摘掉了坏 encryption 却仍然被内核拒绝"——
  // 兜底形同虚设。这里同时断言两件事：坏值被摘掉，且 type 已是内核接受的小写。
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 7890, apiPort: 9090, secret: 's', cnDirect: false };
  for (const type of ['VLESS', 'Vless', ' vless ']) {
    const { text, droppedEncryption } = buildConfig(
      [{ name: 'n', type, server: 'example.com', port: 443, uuid: '00000000-0000-4000-8000-000000000000', encryption: 'PLACEHOLDER' }],
      options,
    );
    assert.deepEqual(droppedEncryption, ['n'], type);
    assert.doesNotMatch(text, /PLACEHOLDER/, type);
    assert.match(text, /^ {4}type: vless$/m, type);
  }
});

test('isIpv6LiteralServer：IPv4-mapped 的展开写法也算 IPv4', async () => {
  const { isIpv6LiteralServer } = await import('../lib/mihomo.js');
  assert.equal(isIpv6LiteralServer('0:0:0:0:0:ffff:1.2.3.4'), false);
  assert.equal(isIpv6LiteralServer('0000:0000:0000:0000:0000:ffff:7f00:1'), false);
  assert.equal(isIpv6LiteralServer('::ffff:1.2.3.4'), false);
  assert.equal(isIpv6LiteralServer('2001:db8::1'), true);
});

test('buildConfig：只剥 IPv6 方括号，不改写 [example.com]', async () => {
  const { buildConfig } = await import('../lib/mihomo.js');
  const options = { mixedPort: 1, apiPort: 2, secret: 's', cnDirect: false };
  const domain = buildConfig([{ name: 'd', type: 'vless', server: '[example.com]', port: 443, uuid: '00000000-0000-4000-8000-000000000000' }], options);
  assert.match(domain.text, /server: "?\[example\.com\]"?/);
  const ipv6 = buildConfig([{ name: 'v', type: 'vless', server: '[::1]', port: 443, uuid: '00000000-0000-4000-8000-000000000000' }], options);
  assert.match(ipv6.text, /server: ::1/);
});

test('buildConfig：ipv6 参数归一化为布尔', async () => {
  const { buildConfig } = await import('../lib/mihomo.js');
  const { text } = buildConfig([], { mixedPort: 1, apiPort: 2, secret: 's', cnDirect: false, ipv6: 'yes' });
  assert.match(text, /^ipv6: false$/m);
});

test('downloadGeodata：成功落盘只留下正式文件并移除 abort 监听', async () => {
  const { downloadGeodata } = await import('../lib/mihomo.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-geodata-ok-'));
  const target = path.join(dir, 'GeoSite.dat');
  const fixture = Buffer.from('small geodata success fixture');
  const sha = createHash('sha256').update(fixture).digest('hex');
  const ac = new AbortController();
  let added = 0;
  let removed = 0;
  const signal = {
    get aborted() { return ac.signal.aborted; },
    addEventListener(...args) { added += 1; return ac.signal.addEventListener(...args); },
    removeEventListener(...args) { removed += 1; return ac.signal.removeEventListener(...args); },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(fixture, {
    status: 200,
    headers: { 'content-length': String(fixture.length) },
  });
  try {
    const ok = await downloadGeodata('GeoSite.dat', 'https://geodata.invalid/geosite.dat', Date.now() + 10_000, signal, () => {}, {
      target,
      minBytes: fixture.length,
      sha256: sha,
    });
    assert.equal(ok, true);
    assert.deepEqual(await readFile(target), fixture);
    assert.deepEqual(await readdir(dir), ['GeoSite.dat']);
    assert.equal(added, 1);
    assert.equal(removed, 1, '正常结束后必须移除 abort 监听器');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('downloadGeodata：写盘后取消必须删除本次 .download 临时文件且保留旧正式文件（U12/U6）', async () => {
  const { downloadGeodata } = await import('../lib/mihomo.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-geodata-cancel-'));
  const target = path.join(dir, 'GeoSite.dat');
  const fixture = Buffer.from('small geodata cancellation fixture');
  const sha = createHash('sha256').update(fixture).digest('hex');
  const ac = new AbortController();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(fixture, {
    status: 200,
    headers: { 'content-length': String(fixture.length) },
  });
  try {
    await writeFile(target, 'previous pinned file');
    let sawTemporary = false;
    const ok = await downloadGeodata('GeoSite.dat', 'https://geodata.invalid/geosite.dat', Date.now() + 10_000, ac.signal, () => {}, {
      target,
      minBytes: fixture.length,
      sha256: sha,
      afterWrite: async () => {
        sawTemporary = (await readdir(dir)).some((name) => name.endsWith('.download'));
        ac.abort();
      },
    });
    assert.equal(sawTemporary, true, '取消必须发生在临时文件已写入之后');
    assert.equal(ok, false, '取消后本次下载必须失败');
    assert.deepEqual(await readdir(dir), ['GeoSite.dat'], '不能遗留 .download 临时文件');
    assert.equal(await readFile(target, 'utf8'), 'previous pinned file', '取消不能覆盖已有正式文件');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('downloadGeodata：rename 失败必须清理临时文件且不改动目标', async () => {
  const { downloadGeodata } = await import('../lib/mihomo.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-geodata-rename-'));
  const target = path.join(dir, 'GeoSite.dat');
  const fixture = Buffer.from('small geodata rename-failure fixture');
  const sha = createHash('sha256').update(fixture).digest('hex');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(fixture, {
    status: 200,
    headers: { 'content-length': String(fixture.length) },
  });
  try {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(target);
    const ok = await downloadGeodata('GeoSite.dat', 'https://geodata.invalid/geosite.dat', Date.now() + 10_000, undefined, () => {}, {
      target,
      minBytes: fixture.length,
      sha256: sha,
    });
    assert.equal(ok, false);
    assert.deepEqual(await readdir(dir), ['GeoSite.dat'], 'rename 失败不能遗留临时文件');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('R-12：入口清理陈旧随机 .download/.tmp，保留正式文件、无关文件与活跃临时文件', async () => {
  const { cleanupStaleTempFiles, __testTempFiles } = await import('../lib/mihomo.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-stale-temp-'));
  const old = new Date(Date.now() - 60 * 60 * 1000);
  const stale = [
    'mihomo.deadbeef.download',
    'GeoSite.dat.12345678.download',
    'GeoIP.dat.abcdef01.download',
    'GeoSite.dat.0badc0de.tmp',
    'GeoIP.dat.12345678.tmp',
  ];
  const active = path.join(dir, 'mihomo.cafebabe.download');
  const freshLegacy = 'GeoSite.dat.feedface.download';
  try {
    for (const name of stale) {
      await writeFile(path.join(dir, name), 'stale');
      await utimes(path.join(dir, name), old, old);
    }
    await writeFile(path.join(dir, freshLegacy), 'fresh legacy');
    await writeFile(path.join(dir, 'GeoSite.dat'), 'official');
    await writeFile(path.join(dir, 'mihomo'), 'core');
    await writeFile(path.join(dir, 'unrelated.download'), 'keep');
    await writeFile(active, 'active');
    // 活跃登记必须能保护即使已经超过旧文件年龄阈值的同进程临时文件。
    await utimes(active, old, old);
    __testTempFiles.add(active);
    await cleanupStaleTempFiles([dir]);
    const left = await readdir(dir);
    for (const name of stale) assert.equal(left.includes(name), false, `陈旧临时文件必须清理：${name}`);
    assert.ok(left.includes('mihomo.cafebabe.download'), '正在写入的活跃临时文件不能被误删');
    assert.ok(left.includes(freshLegacy), '没有 PID 的近期旧版临时文件不能被另一进程误删');
    assert.ok(left.includes('GeoSite.dat'), '正式 geodata 不能被清理');
    assert.ok(left.includes('mihomo'), '正式内核文件不能被清理');
    assert.ok(left.includes('unrelated.download'), '无关文件不能被清理');
    await assert.doesNotReject(() => cleanupStaleTempFiles([path.join(dir, 'does-not-exist')]));
  } finally {
    __testTempFiles.delete(active);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('R-12 跨进程：活跃临时文件不被其他进程清理，进程退出后遗留文件可被清理', async () => {
  const { cleanupStaleTempFiles } = await import('../lib/mihomo.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'mihomo-cross-process-temp-'));
  // 使用测试进程的父进程（另一个真实存活的进程）与一个确定不存在的 PID；
  // 不依赖受限测试环境可能禁止的子进程 spawn。
  const livePid = process.ppid;
  const deadPid = 2_147_483_647;
  let deadPidUnused = false;
  try { process.kill(deadPid, 0); } catch (error) { deadPidUnused = error?.code === 'ESRCH'; }
  assert.ok(Number.isSafeInteger(livePid) && livePid > 0, '需要真实父进程 PID');
  assert.ok(deadPidUnused, '测试用大 PID 必须确认不存在');
  const liveName = `mihomo.${livePid}.deadbeef.download`;
  const deadName = `mihomo.${deadPid}.deadbeef.download`;
  try {
    await writeFile(path.join(dir, liveName), 'active in another live process');
    await writeFile(path.join(dir, deadName), 'left by an exited process');
    await utimes(path.join(dir, liveName), new Date(Date.now() - 60 * 60 * 1000), new Date(Date.now() - 60 * 60 * 1000));
    await cleanupStaleTempFiles([dir]);
    const left = await readdir(dir);
    assert.ok(left.includes(liveName), '另一个进程仍存活时，不能清理它的活跃临时文件');
    assert.equal(left.includes(deadName), false, '创建进程已退出时，遗留临时文件应被清理');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('R-04：外部分支预取消不 digest/拷贝，且目标目录不出现新文件', async () => {
  const { ensureGeodata } = await import('../lib/mihomo.js');
  const { mkdir } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'mihomo-external-preabort-'));
  const external = path.join(root, 'external');
  await mkdir(external);
  await writeFile(path.join(external, 'GeoSite.dat'), Buffer.alloc(1_100_000, 1));
  await writeFile(path.join(external, 'GeoIP.dat'), Buffer.alloc(1_100_000, 2));
  const previous = process.env.DSH_TUNNEL_GEODATA_DIR;
  process.env.DSH_TUNNEL_GEODATA_DIR = external;
  try {
    const { DATA_DIR } = await import('../lib/mihomo.js');
    const before = (await readdir(DATA_DIR).catch(() => [])).sort();
    const ac = new AbortController();
    ac.abort();
    const started = Date.now();
    const missing = await ensureGeodata({ signal: ac.signal });
    assert.ok(Array.isArray(missing));
    assert.ok(Date.now() - started < 100, '预取消应立即返回，不能先做 digest/copy');
    const after = (await readdir(DATA_DIR).catch(() => [])).sort();
    assert.deepEqual(after, before, '预取消不能向 DATA_DIR 写入任何新文件');
  } finally {
    if (previous === undefined) delete process.env.DSH_TUNNEL_GEODATA_DIR;
    else process.env.DSH_TUNNEL_GEODATA_DIR = previous;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('readCoreLog：从偏移 0 读取两个流、分别 trim、换行拼接并截取末尾', async () => {
  const { readCoreLog } = await import('../lib/mihomo.js');
  const reads = [];
  const stream = (text) => ({
    readFrom(offset) {
      reads.push(offset);
      return { text: text.slice(offset) };
    },
  });
  const handle = {
    collected: {
      stdout: stream('  OUT  '),
      stderr: stream('ERR'),
    },
  };
  assert.equal(await readCoreLog(handle), 'OUT\nERR');
  assert.deepEqual(reads, [0, 0]);
  assert.equal(await readCoreLog({ collected: { stdout: stream('abcdef'), stderr: stream('   ') } }, 3), 'def');
  assert.deepEqual(reads, [0, 0, 0, 0]);
});
