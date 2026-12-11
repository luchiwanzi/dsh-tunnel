// client.js 的渲染/轮询行为测试（第三轮 P2 的守护 + 本轮出口降级 UI）。
//
// 这些用例真的执行 PR 里的 client.js：用 test/helpers/react-shim.js 提供
// createElement/useState/useMemo/useEffect，把设置页组件挂起来，再用假的
// fetch 模拟后端 API。被测的是 client.js 自己的状态机与渲染结果：
// - 自动连接（后端发起，busy 为空）时进度必须继续轮询；
// - 自动连接进行中必须有可点的「取消」按钮；
// - 出口检测失败时必须从「已连接」降级显示，并把原因摆在页面上；
// - 首次连接耗时文案要跟实测一致（30～60 秒 → 1～2 分钟）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRuntime, textOf, findByText } from './helpers/react-shim.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
// 回归对照用：指向另一个检出的 client.js（缺省就是本仓库）。
const clientEntry = process.env.TUNNEL_CLIENT_ENTRY || path.join(repo, 'client.js');

let factory = null;
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      factory = definition;
    },
  },
};
await import(pathToFileURL(clientEntry).href);
assert.ok(factory !== null, 'client.js 必须通过 window.__ModuleLoader__ 注册');

function baseState(overrides = {}) {
  return {
    phase: 'idle',
    connected: false,
    port: null,
    coreVersion: null,
    exitIp: null,
    egress: { status: 'unknown', message: null, latencyMs: null },
    lastError: null,
    coreAvailable: true,
    coreVerified: true,
    coreCustom: false,
    geodataReady: true,
    subscription: {
      url: '',
      hasSubscription: true,
      updatedAt: null,
      format: 'yaml',
      warnings: [],
      userinfo: null,
      nodeCount: 1,
      allowInsecure: false,
      ipv6: false,
      autoConnect: false,
    },
    nodes: [{ name: 'node-a', type: 'ss', insecure: false, hidden: false }],
    selected: 'node-a',
    directHosts: [],
    ...overrides,
  };
}

/**
 * 把设置页组件挂起来。
 * @param {(body: object, count: number) => object} stateFor 后端应答：请求体 + 第几次请求
 * @param {'zh'|'en'} [locale]
 */
function mountSettings(stateFor, locale = 'zh') {
  const runtime = createRuntime();
  const requests = [];
  const module = factory.factory((id) => {
    if (id === 'react') return runtime.React;
    throw new Error(`未知客户端模块：${id}`);
  });

  let Section = null;
  const ctx = {
    effect(fn) {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    locale: {
      register() { return () => {}; },
      bind: () => (key) => key,
    },
    slots: {
      inject(_name, factoryFn) {
        const dispose = factoryFn();
        return () => {
          if (typeof dispose === 'function') dispose();
        };
      },
      register(_meta, Component) {
        Section = Component;
        return () => {};
      },
    },
  };
  module.apply(ctx);
  assert.ok(Section !== null, 'settings.section 必须注册组件');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    requests.push(body);
    const state = stateFor(body, requests.length);
    return {
      ok: true,
      json: async () => ({ ok: true, state }),
    };
  };

  const view = runtime.render(Section, {
    locale: {
      get: () => ({ active: locale }),
      subscribe: () => () => {},
    },
  });

  return {
    view,
    requests,
    actions: () => requests.map((item) => item.action),
    restore() {
      view.unmount();
      globalThis.fetch = originalFetch;
    },
  };
}

test('自动连接进行中（busy 为空）时进度必须继续轮询', async () => {
  const harness = mountSettings(() => baseState({ phase: 'downloading' }));
  try {
    await harness.view.flush();
    const before = harness.actions().filter((action) => action === 'state').length;
    assert.equal(before, 1, '挂载时读一次状态');
    // 轮询周期 700ms：1.6s 内至少应再读两次。
    await harness.view.flush(1600);
    const after = harness.actions().filter((action) => action === 'state').length;
    assert.ok(after >= before + 2, `自动连接期间必须轮询（${before} → ${after}）`);
  } finally {
    harness.restore();
  }
});

test('自动连接进行中必须提供可点的「取消」按钮，点击后发出 disconnect', async () => {
  const harness = mountSettings((body) => {
    if (body.action === 'disconnect') return baseState({ phase: 'idle' });
    return baseState({ phase: 'starting' });
  });
  try {
    await harness.view.flush();
    const cancel = findByText(harness.view.tree, '取消');
    assert.ok(cancel !== null, '自动连接中应显示取消按钮');
    assert.equal(cancel.props.disabled, false, '取消按钮必须可点');
    cancel.props.onClick();
    await harness.view.flush();
    assert.ok(harness.actions().includes('disconnect'), '点击取消必须真的发出 disconnect');
  } finally {
    harness.restore();
  }
});

test('出口检测失败时从「已连接」降级显示，并把原因摆到页面上', async () => {
  const message = '出口检测失败：fetch failed；所选节点「node-a」也未通过内核延迟测试，可能不可用或网络不通';
  const harness = mountSettings(() => baseState({
    phase: 'connected',
    connected: true,
    port: 17900,
    egress: { status: 'failed', message, latencyMs: null },
  }));
  try {
    await harness.view.flush();
    const text = textOf(harness.view.tree);
    assert.match(text, /已连接，但出口不通/);
    assert.match(text, /出口异常/);
    assert.match(text, /出口检测未通过/);
    assert.ok(text.includes(message), '失败原因必须完整展示');
  } finally {
    harness.restore();
  }
});

test('出口检测进行中时继续轮询，拿到失败结果后页面自动降级', async () => {
  const message = '出口检测失败：HTTP 502';
  const harness = mountSettings((_body, count) => {
    if (count === 1) {
      return baseState({
        phase: 'connected',
        connected: true,
        port: 17900,
        egress: { status: 'checking', message: null, latencyMs: null },
      });
    }
    return baseState({
      phase: 'connected',
      connected: true,
      port: 17900,
      egress: { status: 'failed', message, latencyMs: null },
    });
  });
  try {
    await harness.view.flush();
    assert.doesNotMatch(textOf(harness.view.tree), /出口异常/, '探测中先保持已连接');
    await harness.view.flush(900);
    const text = textOf(harness.view.tree);
    assert.match(text, /已连接，但出口不通/);
    assert.ok(text.includes(message));
  } finally {
    harness.restore();
  }
});

test('出口正常时保持绿色「已连接」，不出现降级提示', async () => {
  const harness = mountSettings(() => baseState({
    phase: 'connected',
    connected: true,
    port: 17900,
    exitIp: '198.51.100.9',
    egress: { status: 'ok', message: null, latencyMs: 30 },
  }));
  try {
    await harness.view.flush();
    const text = textOf(harness.view.tree);
    assert.match(text, /已连接/);
    assert.doesNotMatch(text, /出口异常|出口检测未通过|已连接，但出口不通/);
  } finally {
    harness.restore();
  }
});

test('首次连接耗时文案与实测一致（中文 1～2 分钟 / 英文 1–2 minutes）', async () => {
  const zh = mountSettings(() => baseState({ phase: 'preparing', geodataReady: false }), 'zh');
  try {
    await zh.view.flush();
    assert.match(textOf(zh.view.tree), /1～2 分钟/);
    assert.doesNotMatch(textOf(zh.view.tree), /30～60 秒/);
  } finally {
    zh.restore();
  }

  const en = mountSettings(() => baseState({ phase: 'preparing', geodataReady: false }), 'en');
  try {
    await en.view.flush();
    assert.match(textOf(en.view.tree), /1–2 minutes/);
    assert.doesNotMatch(textOf(en.view.tree), /30–60s/);
  } finally {
    en.restore();
  }
});
