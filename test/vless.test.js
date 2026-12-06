// VLESS Encryption 形状校验的契约测试。
//
// 判定标准只有一个：mihomo v1.19.33 的 transport/vless/encryption/factory.go
// 里 NewClient() 接受什么。这里不调用内核，但每个值都对应一次真实 -t 的结论
// （见 PR 的实测矩阵），所以测试文件和内核实现在语义上是对齐的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeVlessEncryption } from '../lib/vless.js';

/** 32 字节 X25519 公钥的 base64url 编码（43 字符）。 */
const KEY32 = 'A'.repeat(43);
/** base64url 编码 32 字节但长度不足 20 的短段会被内核当 padding。 */
const SHORT = 'A'.repeat(20);

test('encryption：内核接受的形状原样保留', () => {
  const accepted = [
    `mlkem768x25519plus.native.0rtt.${KEY32}`,
    `mlkem768x25519plus.random.0rtt.${KEY32}`, // 官方推荐的抗检测模式
    `mlkem768x25519plus.xorpub.1rtt.${KEY32}`,
    `mlkem768x25519plus.native.0rtt.${KEY32}.100-111-1111`, // tail padding
    `mlkem768x25519plus.native.0rtt.${KEY32}.${KEY32}`, // 多密钥链
  ];
  for (const value of accepted) {
    assert.equal(sanitizeVlessEncryption(value), value, value);
  }
});

test('encryption：内核拒绝的形状被丢弃', () => {
  const rejected = [
    'PLACEHOLDER',
    `mlkem768x25519plus.native.600s.${KEY32}`, // 服务端 decryption 的票据时长
    `mlkem768x25519plus.native.0rtt.${SHORT}`, // 解码 15 字节
    `mlkem768x25519plus.native.0rtt.${'A'.repeat(1580)}`, // 解码 1185 字节
    'mlkem768x25519plus.native.0rtt.', // 没有密钥段
    `mlkem768x25519plus.unknown.0rtt.${KEY32}`,
    `mlkem768x25519plus.native.0rtt.${KEY32}.bad segment`,
    `mlkem768x25519plus.native.0rtt.${KEY32}=`, // RawURLEncoding 不接受 '='
    null,
  ];
  for (const value of rejected) {
    assert.equal(sanitizeVlessEncryption(value), undefined, String(value));
  }
});

test('encryption：none 与空值都是"不加密"，不算非法', () => {
  // 内核 NewClient 对 "" / "none" 直接返回 nil,nil，这是合法写法。把它们判成
  // "形状不对"会让正常节点收到一条误导性的"加密参数内核不接受"警告。
  assert.equal(sanitizeVlessEncryption('none'), 'none');
  assert.equal(sanitizeVlessEncryption(''), 'none');
  assert.equal(sanitizeVlessEncryption('   '), 'none');
  assert.equal(sanitizeVlessEncryption(null), undefined);
  assert.equal(sanitizeVlessEncryption(undefined), undefined);
});

test('encryption：padding 段不改变原值', () => {
  // padding 参与线上包的填充，改写它会改变协议行为；校验只做通过/拒绝。
  const withPadding = `mlkem768x25519plus.native.1rtt.${KEY32}.100-111-1111.${KEY32}`;
  assert.equal(sanitizeVlessEncryption(withPadding), withPadding);
});

test('encryption：padding 段按内核 ParsePadding 校验', () => {
  // 内核把 <20 字符的段用 "." 拼起来交给 ParsePadding：每段 a-b-c（三段整数），
  // 首段 a>=100 且 b/c>=35，偶数段的 max(b,c) 累加不超过 65553。格式不对同样
  // 会让整份 proxies 被拒，不能只做字符粗筛。
  const prefix = `mlkem768x25519plus.native.0rtt.${KEY32}`;
  const accepted = [
    `${prefix}.100-111-1111`,
    `${prefix}.100-111-1111-2222`, // 第 4 段起被内核忽略
    `${prefix}.999-999-9999`,
    `${prefix}.100-111-1111.75-0-111`, // 第二组是 gaps，数值不参与校验
    `${prefix}.`, // 唯一的空 padding 拼出来是空串，内核按"无 padding"处理
  ];
  for (const value of accepted) assert.equal(sanitizeVlessEncryption(value), value, value);

  const rejected = [
    `${prefix}.abcdefghijklmnopqrs`,
    `${prefix}.1-2-3`, // 首段 <100
    `${prefix}.100-34-1111`, // 首段 b < 35
    `${prefix}.100-111`, // 不足三段
    `${prefix}.0-0-0`,
    `${prefix}..`, // 拼接后出现空组
  ];
  for (const value of rejected) assert.equal(sanitizeVlessEncryption(value), undefined, value);
});

test('encryption：大小写变体的 none 归一化', () => {
  // 内核只认小写 none；大写变体归一化后写回，避免走到"无法识别"的误导提示。
  for (const value of ['none', 'NONE', 'None', ' none ']) {
    assert.equal(sanitizeVlessEncryption(value), 'none', value);
  }
  assert.equal(sanitizeVlessEncryption('NONE.x'), undefined);
});
