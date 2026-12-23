// 直连名单条目校验与规则生成：设置页保存（index.js）与配置生成（lib/mihomo.js）
// 共用 lib/direct-hosts.js，这里锁住公开行为，避免两处再次分叉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directRuleFor, isDirectEntry } from '../lib/direct-hosts.js';

test('直连条目按形状生成对应的 mihomo 规则', () => {
  assert.equal(directRuleFor('example.com'), 'DOMAIN-SUFFIX,example.com,DIRECT');
  assert.equal(directRuleFor('10.20.30.0/24'), 'IP-CIDR,10.20.30.0/24,DIRECT,no-resolve');
  assert.equal(directRuleFor('192.168.1.5'), 'IP-CIDR,192.168.1.5/32,DIRECT,no-resolve');
  assert.equal(directRuleFor('2001:db8::1'), 'IP-CIDR,2001:db8::1/128,DIRECT,no-resolve');
  assert.equal(directRuleFor('2001:db8::/32'), 'IP-CIDR,2001:db8::/32,DIRECT,no-resolve');
  assert.equal(directRuleFor('1.2.3.4/32'), 'IP-CIDR,1.2.3.4/32,DIRECT,no-resolve');
  assert.equal(directRuleFor('2001:db8::/128'), 'IP-CIDR,2001:db8::/128,DIRECT,no-resolve');
});

test('非法直连条目被拒绝（含字符类误判与越界前缀）', () => {
  const invalid = [
    '',
    'abc123',
    'cafe1',
    '999.1.1.1',
    '1.2.3.4/',
    '1.2.3.4/0',
    '1.2.3.4/33',
    '1.2.3.4/00024',
    '1.2.3.4/abc',
    '2001:db8::/0',
    '2001:db8::/129',
    'example.com/path',
    42,
  ];
  for (const value of invalid) {
    assert.equal(directRuleFor(value), null, `应拒绝 ${String(value)}`);
    assert.equal(isDirectEntry(value), false, `isDirectEntry 应拒绝 ${String(value)}`);
  }
});
