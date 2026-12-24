// 打包不变量。
//
// 有三个文件决定一个 profile 能否加载这个插件，它们必须
// 对同一个标识符达成一致：
//
// package.json      -> "name" 是 profile 解析宿主端时使用的说明符
// cordis.patch.yml  -> insert 行的 "name" 也是同一个说明符
// client.js         -> __ModuleLoader__.load({ id }) 必须与它相等，否则
// 浏览器端会注册到一个没人请求的 id 下
//
// 不一致时，宿主端是无声的（"Cannot find package"），浏览器端
// 也是无声的（"loaded without registering"），而两者表面上都会表现为
// 同一个用户可见症状：插件声称安装成功，却什么也不做。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(path.join(root, name), 'utf8');
const pkg = JSON.parse(read('package.json'));

const unquote = (value) => value.trim().replace(/^['"]|['"]$/g, '');

/** 取出 cordis.patch.yml 里的 "insert" 行，只保留它们的 id 和 name。 */
function insertRows(text) {
  const rows = [];
  let current;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    if (/^\s*-\s+id:/.test(line)) {
      if (current) rows.push(current);
      current = { id: unquote(line.slice(line.indexOf(':') + 1)) };
      continue;
    }
    if (current && /^\s+name:/.test(line)) current.name = unquote(line.slice(line.indexOf(':') + 1));
  }
  if (current) rows.push(current);
  return rows;
}

test('cordis.patch.yml 的 insert 行按包名加载，而不是包名去掉 scope 后的短名', () => {
  const rows = insertRows(read('cordis.patch.yml'));
  assert.ok(rows.length > 0, 'cordis.patch.yml 里没有 insert 行');
  for (const row of rows) {
    assert.equal(
      row.name,
      pkg.name,
      `insert 行 "${row.id}" 的 name 是 "${row.name}"，但包名是 "${pkg.name}"；profile 会按这个 specifier 解析，短名解析不到会让整个插件激活失败`,
    );
  }
});

test('client.js 注册的模块 id 等于包名', () => {
  const match = read('client.js').match(/__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]([^'"]+)['"]/);
  assert.ok(match, 'client.js 里没有找到 __ModuleLoader__.load({ id })');
  assert.equal(
    match[1],
    pkg.name,
    `client.js 的模块 id 是 "${match[1]}"，包名是 "${pkg.name}"；host 按包名请求这个 bundle，id 对不上会报 loaded without registering`,
  );
});

test('exports 暴露 ./package.json', () => {
  assert.equal(
    pkg.exports?.['./package.json'],
    './package.json',
    '缺少 "./package.json" 导出：client-modules 解析归属包时会 require.resolve("<包名>/package.json")',
  );
});

test('dsh.client.inject 覆盖 client.js 实际用到的宿主服务', () => {
  const inject = pkg.dsh?.client?.inject ?? [];
  const source = read('client.js');
  const needs = [
    ['@deepseek-ai/dsh-client-locale', /ctx\.locale\b/],
    ['@deepseek-ai/dsh-client-ui-settings', /settings\.section/],
  ];
  for (const [dep, used] of needs) {
    // 不能写成 if (used.test(source)) assert(...)：正则匹配不到时会静默通过，
    // 等于这条检查随 client.js 一起失效。先断言「使用特征确实存在」，再断言声明。
    assert.ok(used.test(source), `测试失效：client.js 里找不到 ${dep} 的使用特征，需要更新这条检查`);
    assert.ok(inject.includes(dep), `client.js 用到 ${dep}，但 dsh.client.inject 没有声明`);
  }
});
