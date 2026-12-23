import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_REDIRECT_HOPS,
  normalizeForVisit,
  resolveRedirect,
} from '../lib/redirect-policy.js';

/**
 * 重定向策略与安全相关：订阅链接由调用方手动跟随，
 * 所以每一跳都能重新验证，这也让循环本身成为
 * 恶意服务器可能拖住拉取、降级传输或改换
 * 协议的地方。这些测试在不触及网络的情况下固定住每条规则。
 */

/** 一个已经包含 `url` 的 visited 集合。 */
function visitedWith(url) {
  return new Set([normalizeForVisit(new URL(url))]);
}

test('a plain redirect is followed', () => {
  const current = new URL('https://a.example/sub');
  const decision = resolveRedirect(current, 'https://b.example/next', visitedWith(current.href), 0);
  assert.equal(decision.action, 'follow');
  assert.equal(decision.url.href, 'https://b.example/next');
});

test('a relative Location is resolved against the current URL', () => {
  const current = new URL('https://a.example/dir/sub');
  const decision = resolveRedirect(current, '../other', visitedWith(current.href), 0);
  assert.equal(decision.action, 'follow');
  assert.equal(decision.url.href, 'https://a.example/other');
});

test('a missing or blank Location stops the chain', () => {
  const current = new URL('https://a.example/sub');
  assert.equal(resolveRedirect(current, undefined, new Set(), 0).action, 'stop');
  assert.equal(resolveRedirect(current, '   ', new Set(), 0).action, 'stop');
  assert.equal(resolveRedirect(current, '   ', new Set(), 0).reason, 'missing-location');
});

test('an unparsable Location stops the chain', () => {
  const current = new URL('https://a.example/sub');
  const decision = resolveRedirect(current, 'http://[bad', new Set(), 0);
  assert.equal(decision.action, 'stop');
  assert.equal(decision.reason, 'invalid-location');
});

test('the hop limit is enforced', () => {
  const current = new URL('https://a.example/sub');
  const atLimit = resolveRedirect(current, 'https://b.example/', new Set(), MAX_REDIRECT_HOPS);
  assert.equal(atLimit.action, 'stop');
  assert.equal(atLimit.reason, 'too-many-hops');
  // 距离上限还有一跳时仍然跟随。
  const beforeLimit = resolveRedirect(current, 'https://b.example/', new Set(), MAX_REDIRECT_HOPS - 1);
  assert.equal(beforeLimit.action, 'follow');
});

test('non-http schemes are refused', () => {
  const current = new URL('https://a.example/sub');
  for (const location of ['file:///etc/passwd', 'data:text/plain,x', 'ftp://a.example/x']) {
    const decision = resolveRedirect(current, location, new Set(), 0);
    assert.equal(decision.action, 'stop', `${location} 应被拒绝`);
    assert.match(decision.reason, /^protocol-not-allowed:/);
  }
});

test('https to http downgrade is refused', () => {
  const current = new URL('https://a.example/sub');
  const decision = resolveRedirect(current, 'http://a.example/sub', new Set(), 0);
  assert.equal(decision.action, 'stop');
  assert.equal(decision.reason, 'downgrade-refused');
});

test('http to https upgrade is allowed', () => {
  const current = new URL('http://a.example/sub');
  const decision = resolveRedirect(current, 'https://a.example/sub', new Set(), 0);
  assert.equal(decision.action, 'follow');
});

test('a chain returning to a visited URL is a loop', () => {
  const current = new URL('https://a.example/second');
  const visited = visitedWith('https://a.example/first');
  const decision = resolveRedirect(current, 'https://a.example/first', visited, 1);
  assert.equal(decision.action, 'stop');
  assert.equal(decision.reason, 'redirect-loop');
});

test('cycle detection ignores cosmetic differences', () => {
  const current = new URL('https://a.example/second');
  // 与已访问条目相同的目标，只是写法不同：大写主机名、
  // 显式默认端口，以及一个永远不会到达服务器的片段。
  const visited = visitedWith('https://a.example/first');
  const decision = resolveRedirect(current, 'https://A.EXAMPLE:443/first#section', visited, 1);
  assert.equal(decision.action, 'stop');
  assert.equal(decision.reason, 'redirect-loop');
});

test('normalizeForVisit drops the fragment, lowercases the host, and elides default ports', () => {
  assert.equal(
    normalizeForVisit(new URL('https://A.Example:443/x#frag')),
    'https://a.example/x',
  );
  assert.equal(normalizeForVisit(new URL('http://a.example:80/x')), 'http://a.example/x');
  // 非默认端口是身份的一部分，必须保留。
  assert.equal(normalizeForVisit(new URL('https://a.example:8443/x')), 'https://a.example:8443/x');
});
test('missing and invalid Location are reported as their own reasons', () => {
  // 这些情况过去会落到“把 302 原样返回给调用方”，
  // 调用方随后把它报告为空响应体 —— 完全是另一个问题。
  const current = new URL('https://a.example/x');
  const visited = new Set([normalizeForVisit(current)]);
  assert.equal(resolveRedirect(current, undefined, visited, 0).reason, 'missing-location');
  assert.equal(resolveRedirect(current, 'http://[bad', visited, 0).reason, 'invalid-location');
});
