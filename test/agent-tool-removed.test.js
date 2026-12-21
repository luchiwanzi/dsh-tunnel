// 回归锁定：常驻注册的智能体工具 tunnel_connection 已移除。
//
// 背景：apply() 曾无条件向宿主 tools 服务注册该工具，工具定义（name +
// description + 参数/输出 schema）随每一轮模型请求发送，且插件配置没有
// 关闭开关。修复后：
//   - inject 不再声明 tools；
//   - 无论宿主是否提供 tools 服务，插件都不会调用 tools.register；
//   - 缺少 tools 服务时插件仍能正常 apply 并通过管理 API 提供状态。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as plugin from '../index.js';
import { boot, demoNode } from './helpers/tunnel-harness.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('回归锁定：inject 不依赖 tools，源码与文档不再引用智能体工具', async () => {
  assert.deepEqual(plugin.inject, ['webServer', 'connection', 'subprocess']);
  assert.equal(plugin.inject.includes('tools'), false);

  const libDir = path.join(root, 'lib');
  const runtimeFiles = ['index.js', 'client.js', ...(await readdir(libDir)).filter((name) => name.endsWith('.js')).map((name) => `lib/${name}`)];
  for (const file of runtimeFiles) {
    const source = await readFile(path.join(root, file), 'utf8');
    assert.doesNotMatch(source, /tunnel_connection/, `${file} 不应再出现已移除的工具名`);
    assert.doesNotMatch(source, /\bctx\.tools\b|\btools\.register\b/, `${file} 不应再访问宿主 tools 服务`);
    assert.doesNotMatch(source, /\bstatusMessage\b/, `${file} 不应再保留仅工具使用的 statusMessage`);
  }

  for (const doc of ['README.md', 'README.en.md']) {
    const text = await readFile(path.join(root, doc), 'utf8');
    assert.doesNotMatch(text, /tunnel_connection/, `${doc} 不应再保留已移除工具的说明`);
    assert.doesNotMatch(text, /^### (智能体工具|Agent tool)\s*$/m, `${doc} 不应再保留已移除工具的章节`);
    assert.doesNotMatch(text, /#(?:智能体工具|agent-tool)\)/, `${doc} 不应残留指向已删除章节的链接`);
  }
});

test('回归锁定：宿主提供 tools 时不注册任何工具，缺少 tools 时插件仍能激活', async () => {
  const withTools = await boot({ hostTools: 'present', nodes: [demoNode] });
  try {
    const probe = await withTools.toolRegistrations();
    assert.equal(probe.hostTools, 'present');
    assert.equal(probe.count, 0, `不应调用 tools.register（实际：${probe.names.join(', ')}）`);
    const state = await withTools.state();
    assert.equal(state.nodes.length, 1, '管理 API 必须照常可用');
    await withTools.reapply();
    const reloaded = await withTools.toolRegistrations();
    assert.equal(reloaded.hostTools, 'present');
    assert.equal(reloaded.count, 0, '热重载后的新实例也不应注册工具');
    assert.equal((await withTools.state()).nodes.length, 1, '重载后管理 API 仍可用');
  } finally { withTools.kill(); }

  const withoutTools = await boot({ hostTools: 'absent', nodes: [demoNode] });
  try {
    const probe = await withoutTools.toolRegistrations();
    assert.equal(probe.hostTools, 'absent');
    assert.equal(probe.count, 0);
    const state = await withoutTools.state();
    assert.equal(state.nodes.length, 1, '没有 tools 服务时插件也必须正常加载');
  } finally { withoutTools.kill(); }
});
