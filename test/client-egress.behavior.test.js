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
import { createRuntime, find, findByText, textOf } from './helpers/react-shim.js';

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
function mountSettings(stateFor, locale = 'zh', respond = null) {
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
    // 需要精细控制单个 action 的时序/失败时，用 respond 直接回 response。
    if (typeof respond === 'function') return respond(body, requests.length, requests);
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
    assert.match(text, /已连接，但出口异常/);
    assert.match(text, /出口异常/);
    assert.match(text, /出口异常/);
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
    assert.match(text, /已连接，但出口异常/);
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

test('首次连接耗时文案与实测一致（中文 最长约 3 分钟 / 英文 up to about 3 minutes）', async () => {
  const zh = mountSettings(() => baseState({ phase: 'preparing', geodataReady: false }), 'zh');
  try {
    await zh.view.flush();
    assert.match(textOf(zh.view.tree), /最长约 3 分钟/);
    assert.doesNotMatch(textOf(zh.view.tree), /1～2 分钟/);
  } finally {
    zh.restore();
  }

  const en = mountSettings(() => baseState({ phase: 'preparing', geodataReady: false }), 'en');
  try {
    await en.view.flush();
    assert.match(textOf(en.view.tree), /up to about 3 minutes/);
    assert.doesNotMatch(textOf(en.view.tree), /1–2 minutes/);
  } finally {
    en.restore();
  }
});

test('后端自己变化时，没有 busy 的页面也要靠心跳发现（A1）', async () => {
  // agent 调 connect/断内核崩溃/自动连接在 1.2s 延迟窗口内完成：这些都不会让
  // 本组件的 busy 变化。页面必须无条件低频轮询，否则会永久停在旧状态。
  const harness = mountSettings((_body, count) => (count === 1
    ? baseState({ phase: 'idle' })
    : baseState({ phase: 'connected', connected: true, port: 17900, egress: { status: 'ok', message: null, latencyMs: 20 } })));
  try {
    await harness.view.flush();
    assert.match(textOf(harness.view.tree), /未连接/);
    await harness.view.flush(2300);
    const states = harness.actions().filter((action) => action === 'state').length;
    assert.ok(states >= 2, `空闲状态也必须有心跳（实际 ${states} 次）`);
    assert.match(textOf(harness.view.tree), /已连接/, '心跳应把后端的连接状态同步过来');
  } finally {
    harness.restore();
  }
});

test('「出口异常」警告条可以关闭，且不会重复横幅前缀（A2/A3）', async () => {
  const message = 'fetch failed；若网页与模型请求仍能正常使用，说明是本机到出口检测服务的网络被拦截，可忽略本提示';
  const harness = mountSettings(() => baseState({
    phase: 'connected',
    connected: true,
    port: 17900,
    egress: { status: 'failed', message, latencyMs: null },
  }));
  try {
    await harness.view.flush();
    const text = textOf(harness.view.tree);
    assert.match(text, /出口异常/);
    assert.doesNotMatch(text, /出口检测未通过: 出口检测失败/, '标题与正文不能重复「出口检测失败」');
    const dismiss = findByText(harness.view.tree, '×');
    assert.ok(dismiss !== null, '警告条必须有关闭按钮');
    dismiss.props.onClick();
    await harness.view.flush();
    assert.doesNotMatch(textOf(harness.view.tree), /出口异常: /, '关闭后警告条必须消失');
  } finally {
    harness.restore();
  }
});

test('没有可用节点时自动连接开关必须禁用（A4）', async () => {
  const empty = mountSettings(() => baseState({
    nodes: [],
    subscription: { ...baseState().subscription, nodeCount: 0 },
  }));
  try {
    await empty.view.flush();
    const checkbox = find(empty.view.tree, (node) => node.type === 'input' && node.props['aria-label'] === '自动连接');
    assert.ok(checkbox !== null);
    assert.equal(checkbox.props.disabled, true, '没有可用节点时不能勾自动连接');
  } finally {
    empty.restore();
  }

  const usable = mountSettings(() => baseState());
  try {
    await usable.view.flush();
    const checkbox = find(usable.view.tree, (node) => node.type === 'input' && node.props['aria-label'] === '自动连接');
    assert.ok(checkbox !== null);
    assert.equal(checkbox.props.disabled, false, '有节点时必须能勾');
  } finally {
    usable.restore();
  }
});

test('首次 state 请求失败后给出重试入口，而不是永久停在骨架（D1）', async () => {
  const harness = mountSettings((_body, count) => {
    if (count === 1) throw new Error('backend not ready');
    return baseState();
  });
  try {
    await harness.view.flush();
    const text = textOf(harness.view.tree);
    assert.match(text, /backend not ready/);
    const retry = findByText(harness.view.tree, '重试');
    assert.ok(retry !== null, '骨架错误必须给重试按钮');
    retry.props.onClick();
    await harness.view.flush(100);
    const after = textOf(harness.view.tree);
    assert.match(after, /未连接/, '重试成功后必须渲染正常页面');
    assert.doesNotMatch(after, /backend not ready/);
  } finally {
    harness.restore();
  }
});

test('点一次「连接」只能触发一次出口检测：前端不能再额外发 test（P1）', async () => {
  // 后端 connect 成功后会自己 startEgressProbe()；前端以前又发一次 test，
  // 两个流程互相作废，外网请求翻倍，失败时红条与黄条同屏。
  const harness = mountSettings((body) => {
    if (body.action === 'connect') {
      return baseState({ phase: 'connected', connected: true, port: 17900, egress: { status: 'checking', message: null, latencyMs: null } });
    }
    return baseState();
  });
  try {
    await harness.view.flush();
    const connect = findByText(harness.view.tree, '连接');
    assert.ok(connect !== null, '未连接时必须能点连接');
    connect.props.onClick();
    await harness.view.flush();

    const actions = harness.actions();
    assert.ok(actions.includes('connect'), '必须发出 connect');
    assert.equal(actions.filter((action) => action === 'test').length, 0, '前端不能再额外请求 test（出口检测由后端后台探测完成）');
    assert.equal(
      find(harness.view.tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('dshtunnel-alert error')),
      null,
      '正常连接不应出现红色错误条',
    );
  } finally {
    harness.restore();
  }
});

test('主连接/断开按钮必须共用稳定 key（防止状态切换重建按钮丢焦点）', async () => {
  const harness = mountSettings((body) => {
    if (body.action === 'connect') {
      return baseState({
        phase: 'connected',
        connected: true,
        port: 17900,
        egress: { status: 'ok', message: null, latencyMs: 10 },
      });
    }
    return baseState();
  });
  try {
    await harness.view.flush();
    const connect = findByText(harness.view.tree, '连接');
    assert.ok(connect !== null, '前提：未连接时有「连接」主按钮');
    assert.equal(connect.props.key, 'primary-action', '连接分支必须使用稳定的 primary-action key');
    connect.props.onClick();
    await harness.view.flush();
    const disconnect = findByText(harness.view.tree, '断开');
    assert.ok(disconnect !== null, '前提：连接成功后主按钮切换为「断开」');
    assert.equal(
      disconnect.props.key,
      connect.props.key,
      '连接/断开分支必须共用同一个 key，状态切换才能复用同一个 DOM 按钮、不丢键盘焦点',
    );
  } finally {
    harness.restore();
  }
});

test('出口探测失败时只出现黄色降级提示，不出现红色「操作失败」（P1）', async () => {
  const harness = mountSettings(null, 'zh', (body, _count, requests) => {
    if (body.action === 'connect') {
      return { ok: true, json: async () => ({ ok: true, state: baseState({ phase: 'connected', connected: true, port: 17900, egress: { status: 'checking', message: null, latencyMs: null } }) }) };
    }
    const wasConnected = requests.some((item) => item.action === 'connect');
    const state = wasConnected
      ? baseState({ phase: 'connected', connected: true, port: 17900, egress: { status: 'failed', message: '检测服务被拦截', latencyMs: null } })
      : baseState();
    return { ok: true, json: async () => ({ ok: true, state }) };
  });
  try {
    await harness.view.flush();
    findByText(harness.view.tree, '连接').props.onClick();
    await harness.view.flush();
    // 心跳把 egress=checking → failed 同步回来。
    await harness.view.flush(2300);
    const text = textOf(harness.view.tree);
    assert.match(text, /出口异常/, '失败要显示黄色警告条');
    assert.doesNotMatch(text, /操作失败/, '后端探测失败不是前端操作失败，不能出红条');
    assert.equal(
      find(harness.view.tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('dshtunnel-alert error')),
      null,
      '不能出现红色错误条',
    );
  } finally {
    harness.restore();
  }
});

test('用户取消连接后不出现红色「操作失败」（P2）', async () => {
  // 后端已经把取消判成 idle/lastError=null，界面却因为 connect 的 reject
  // 弹红条「操作失败: 连接已取消」，同屏还有一条绿色的「已断开」。
  let releaseConnect = null;
  const harness = mountSettings(null, 'zh', (body, _count, requests) => {
    const hasConnect = requests.some((item) => item.action === 'connect');
    if (body.action === 'state') {
      const phase = requests.some((item) => item.action === 'disconnect') ? 'idle' : (hasConnect ? 'starting' : 'idle');
      return { ok: true, json: async () => ({ ok: true, state: baseState({ phase }) }) };
    }
    if (body.action === 'connect') {
      return new Promise((resolve) => { releaseConnect = resolve; });
    }
    if (body.action === 'disconnect') {
      return { ok: true, json: async () => ({ ok: true, state: baseState({ phase: 'idle' }) }) };
    }
    return { ok: true, json: async () => ({ ok: true, state: baseState() }) };
  });
  try {
    await harness.view.flush();
    findByText(harness.view.tree, '连接').props.onClick();
    await harness.view.flush();
    const cancel = findByText(harness.view.tree, '取消');
    assert.ok(cancel !== null, '连接中必须能取消');
    cancel.props.onClick();
    await harness.view.flush();
    // 后端对排队中的 connect 返回「已取消」——按新契约带 code:tunnel-cancelled。
    releaseConnect({
      ok: false,
      json: async () => ({ ok: false, error: { code: 'tunnel-cancelled', message: '连接已取消' } }),
    });
    await harness.view.flush();

    const text = textOf(harness.view.tree);
    assert.doesNotMatch(text, /操作失败/, '取消不是故障，不能弹红色错误条');
    assert.equal(
      find(harness.view.tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('dshtunnel-alert error')),
      null,
      '取消后页面不能有红色错误条',
    );
  } finally {
    harness.restore();
  }
});


test('删除订阅后 autoConnect 仍为 true 时，开关必须还能关掉（C5）', async () => {
  // 上一轮 A4 为了防「无节点空承诺」把 nodeCount=0 一律禁用；但删订阅会保留
  // autoConnect=true，于是开关变成「勾着且点不动」的死开关。只应在「关着且
  // 无节点」时禁用，已勾上的必须允许关掉。
  const harness = mountSettings((body) => {
    const subscription = { ...baseState().subscription, nodeCount: 0, autoConnect: body.action !== 'setAutoConnect' };
    return baseState({ nodes: [], subscription });
  });
  try {
    await harness.view.flush();
    const checkbox = find(harness.view.tree, (node) => node.type === 'input' && node.props['aria-label'] === '自动连接');
    assert.ok(checkbox !== null);
    assert.equal(checkbox.props.checked, true, '前提：开关当前是勾上的');
    assert.equal(checkbox.props.disabled, false, '无节点但已勾上时必须还能关掉');
    checkbox.props.onChange({ target: { checked: false } });
    await harness.view.flush();
    assert.ok(harness.actions().includes('setAutoConnect'), '点击必须真的发出 setAutoConnect');
    assert.equal(harness.requests.find((item) => item.action === 'setAutoConnect')?.autoConnect, false);
  } finally {
    harness.restore();
  }
});

test('R-09：首次加载失败 → 重试仍失败 → 心跳成功，正常页面不得残留红色错误条', async () => {
  let count = 0;
  const harness = mountSettings(null, 'zh', () => {
    count += 1;
    if (count <= 2) return Promise.reject(new Error('backend not ready'));
    return Promise.resolve({ ok: true, json: async () => ({ ok: true, state: baseState() }) });
  });
  try {
    await harness.view.flush();
    assert.match(textOf(harness.view.tree), /backend not ready/);
    const retry = findByText(harness.view.tree, '重试');
    assert.ok(retry !== null, '加载失败必须给重试入口');
    retry.props.onClick();
    await harness.view.flush(30);
    assert.match(textOf(harness.view.tree), /backend not ready/, '重试仍失败时加载页继续显示原因');
    await harness.view.flush(2300);
    const text = textOf(harness.view.tree);
    assert.match(text, /未连接/, '心跳成功后进入正常页面');
    assert.doesNotMatch(text, /操作失败/, '加载期重试失败不能写进操作错误条并长期残留');
    assert.equal(
      find(harness.view.tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('dshtunnel-alert error')),
      null,
      '正常页面不能有红色错误条',
    );
  } finally {
    harness.restore();
  }
});

test('R-10：用户断开提示在后端自动进入 preparing/downloading/starting 时必须失效', async () => {
  for (const phase of ['preparing', 'downloading', 'starting']) {
    let backendPhase = 'connected';
    const harness = mountSettings((body) => {
      if (body.action === 'disconnect') {
        backendPhase = 'idle';
        return baseState({ phase: 'idle' });
      }
      if (body.action === 'state') {
        return backendPhase === 'connected'
          ? baseState({ phase: 'connected', connected: true, port: 17900, egress: { status: 'ok', message: null, latencyMs: 20 } })
          : baseState({ phase: backendPhase });
      }
      return baseState();
    });
    try {
      await harness.view.flush();
      const disconnect = findByText(harness.view.tree, '断开');
      assert.ok(disconnect !== null, '前提：已连接时可断开');
      disconnect.props.onClick();
      await harness.view.flush(30);
      assert.match(textOf(harness.view.tree), /已断开，已恢复直连/);
      backendPhase = phase;
      await harness.view.flush(2300);
      const text = textOf(harness.view.tree);
      assert.match(text, /取消/, `后端进入 ${phase} 后应显示连接进度/取消按钮`);
      assert.doesNotMatch(text, /已断开，已恢复直连/, `${phase} 阶段旧「已断开」提示必须消失`);
    } finally {
      harness.restore();
    }
  }
});


test('取消后立刻重连：旧 connect 回包不能清掉新请求的 busy（B1）', async () => {
  const pending = [];
  const harness = mountSettings(null, 'zh', (body, _count, requests) => {
    if (body.action === 'state') {
      const hasConnect = requests.some((item) => item.action === 'connect');
      return { ok: true, json: async () => ({ ok: true, state: baseState({ phase: hasConnect ? 'starting' : 'idle' }) }) };
    }
    if (body.action === 'connect') return new Promise((resolve) => { pending.push(resolve); });
    if (body.action === 'disconnect') return { ok: true, json: async () => ({ ok: true, state: baseState({ phase: 'idle' }) }) };
    return { ok: true, json: async () => ({ ok: true, state: baseState() }) };
  });
  try {
    await harness.view.flush();
    findByText(harness.view.tree, '连接').props.onClick();
    await harness.view.flush();
    findByText(harness.view.tree, '取消').props.onClick();
    await harness.view.flush();

    findByText(harness.view.tree, '连接').props.onClick();
    await harness.view.flush();
    assert.ok(findByText(harness.view.tree, '取消') !== null, '第二次 connect 进行中');

    // 第一次 connect 现在才回「已取消」：它的 finally 不能把第二次的 busy 清掉。
    pending[0]({ ok: false, json: async () => ({ ok: false, error: { code: 'tunnel-cancelled', message: '连接已取消' } }) });
    await harness.view.flush();
    assert.ok(findByText(harness.view.tree, '取消') !== null, '旧回包不能把新请求的 busy 清成空闲');
  } finally { harness.restore(); }
});

test('首次 state 失败后心跳成功，不能一直挂着红色操作失败（B2）', async () => {
  const harness = mountSettings((_body, count) => {
    if (count === 1) throw new Error('backend not ready');
    return baseState();
  });
  try {
    await harness.view.flush();
    assert.match(textOf(harness.view.tree), /backend not ready/);
    await harness.view.flush(2300);
    const text = textOf(harness.view.tree);
    assert.doesNotMatch(text, /backend not ready/, '拿到快照后加载错误必须消失');
    assert.equal(
      find(harness.view.tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('dshtunnel-alert error')),
      null,
      '不能挂红色错误条',
    );
  } finally { harness.restore(); }
});

test('后端崩溃后，旧的绿色「已连接」完成提示必须消失（B2）', async () => {
  let crashed = false;
  const harness = mountSettings((body) => {
    if (crashed) return baseState({ phase: 'error', connected: false, lastError: 'mihomo 已退出' });
    if (body.action === 'connect') return baseState({ phase: 'connected', connected: true, port: 17900, egress: { status: 'ok', message: null, latencyMs: 1 } });
    return baseState({ phase: 'idle' });
  });
  try {
    await harness.view.flush();
    findByText(harness.view.tree, '连接').props.onClick();
    await harness.view.flush();
    assert.match(textOf(harness.view.tree), /已连接/, '连接成功提示先出现');
    crashed = true;
    await harness.view.flush(2300);
    const text = textOf(harness.view.tree);
    assert.match(text, /需要处理|错误/, '状态行应已变成错误');
    assert.doesNotMatch(text, /完成: 已连接/, '旧的成功提示不能挂在错误状态旁边');
  } finally { harness.restore(); }
});

test('订阅没给 total 时流量显示未知，不能断言「不限量」（B4）', async () => {
  const harness = mountSettings(() => baseState({
    subscription: {
      ...baseState().subscription,
      userinfo: { upload: 1024, download: 2048 },
    },
  }));
  try {
    await harness.view.flush();
    const text = textOf(harness.view.tree);
    assert.doesNotMatch(text, /不限量/, '没有 total 字段不能断言不限量');
    assert.match(text, /未知|unknown/i);
  } finally { harness.restore(); }
});

test('筛选无匹配时显示空态提示（B5）', async () => {
  const harness = mountSettings(() => baseState());
  try {
    await harness.view.flush();
    const search = find(harness.view.tree, (node) => node.type === 'input' && node.props?.type === 'search');
    assert.ok(search !== null);
    search.props.onChange({ target: { value: 'no-such-node' } });
    await harness.view.flush();
    assert.match(textOf(harness.view.tree), /没有匹配的节点/, '不能只剩一个空白列表');
  } finally { harness.restore(); }
});

test('状态/结果有 live region，主输入框有可访问名（B6）', async () => {
  const harness = mountSettings(() => baseState());
  try {
    await harness.view.flush();
    const live = find(harness.view.tree, (node) => typeof node.props?.['aria-live'] === 'string');
    assert.ok(live !== null, '状态/结果必须有 aria-live');
    assert.equal(live.props.role, 'status');
    const url = find(harness.view.tree, (node) => node.type === 'input' && node.props?.type === 'url');
    assert.ok(url !== null);
    assert.ok(typeof url.props['aria-label'] === 'string' && url.props['aria-label'] !== '', '订阅链接输入框要有可访问名');
    const direct = find(harness.view.tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '直连域名');
    assert.ok(direct !== null, '直连输入框要有可访问名');
  } finally { harness.restore(); }
});


test('出口异常时三处术语与副标题必须一致（T1）', async () => {
  const message = '检测服务被拦截';
  const harness = mountSettings(() => baseState({
    phase: 'connected', connected: true, port: 17900,
    egress: { status: 'failed', message, latencyMs: null },
  }));
  try {
    await harness.view.flush();
    const text = textOf(harness.view.tree);
    assert.match(text, /已连接，但出口异常/);
    assert.match(text, /出口异常/);
    assert.doesNotMatch(text, /出口检测未通过|出口不通/, '同一屏不能出现三种术语');
    assert.match(text, /未能确认出口流量/, '副标题要与出口异常一致');
    assert.doesNotMatch(text, /本地混合代理已生效/, '不能同时说代理已生效');
  } finally { harness.restore(); }
});

test('首次连接文案与 180s 预算一致（S4）', async () => {
  const zh = mountSettings(() => baseState({ phase: 'preparing', geodataReady: false }), 'zh');
  try {
    await zh.view.flush();
    assert.match(textOf(zh.view.tree), /最长约 3 分钟/);
    assert.doesNotMatch(textOf(zh.view.tree), /1～2 分钟/);
  } finally { zh.restore(); }
  const en = mountSettings(() => baseState({ phase: 'preparing', geodataReady: false }), 'en');
  try {
    await en.view.flush();
    assert.match(textOf(en.view.tree), /up to about 3 minutes/);
    assert.doesNotMatch(textOf(en.view.tree), /1–2 minutes/);
  } finally { en.restore(); }
});

test('重试成功后 loadingError 必须清空，不能残留在组件状态（ISSUE-09.4）', async () => {
  const harness = mountSettings((_body, count) => {
    if (count === 1) throw new Error('backend not ready');
    return baseState();
  });
  try {
    await harness.view.flush();
    assert.ok(harness.view.states.includes('backend not ready'), '前提：首次失败把原因记进了 loadingError 槽位');
    const retry = findByText(harness.view.tree, '重试');
    assert.ok(retry !== null, '首次失败必须给重试按钮');
    retry.props.onClick();
    await harness.view.flush(100);
    assert.match(textOf(harness.view.tree), /未连接/, '重试成功后渲染正常页面');
    assert.equal(
      harness.view.states.includes('backend not ready'),
      false,
      '重试成功后 loadingError 必须清空（ISSUE-09.4）：旧错误不能残留在组件状态里',
    );
  } finally { harness.restore(); }
});

test('直连名单添加以宿主 directResult 为准：脏名单下新增成功必须清草稿并提示成功', async () => {
  const initial = baseState({ directHosts: ['bad host', 'a.com'] });
  const harness = mountSettings(null, 'zh', (body) => {
    if (body.action === 'state') return { ok: true, json: async () => ({ ok: true, state: initial }) };
    if (body.action === 'setDirectHosts') {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          state: baseState({ directHosts: ['a.com', 'b.com'] }),
          directResult: { ok: true, reason: 'added' },
        }),
      };
    }
    return { ok: true, json: async () => ({ ok: true, state: initial }) };
  });
  try {
    await harness.view.flush();
    let input = find(harness.view.tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '直连域名');
    input.props.onChange({ target: { value: 'b.com' } });
    await harness.view.flush();
    findByText(harness.view.tree, '添加').props.onClick();
    await harness.view.flush(100);
    const request = harness.requests.find((item) => item.action === 'setDirectHosts');
    assert.equal(request?.entry, 'b.com', '添加请求必须把本次原始输入交给宿主判定');
    assert.match(textOf(harness.view.tree), /直连名单已更新/);
    assert.doesNotMatch(textOf(harness.view.tree), /已在列表中|只接受|既不是域名/);
    input = find(harness.view.tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '直连域名');
    assert.equal(input.props.value, '', '成功后必须清空输入草稿');
  } finally { harness.restore(); }
});

test('直连名单失败提示按宿主 reason 映射：满员时非法输入提示格式无效', async () => {
  const full = Array.from({ length: 200 }, (_, i) => `h${i}.example`);
  for (const [reason, expected, absent] of [
    ['invalid', /既不是域名也不是 IP 地址/, /直连名单已满/],
    ['limit', /直连名单已满/, /既不是域名也不是 IP 地址/],
    ['duplicate', /已在列表中/, /直连名单已满|既不是域名/],
  ]) {
    const initial = baseState({ directHosts: full });
    const harness = mountSettings(null, 'zh', (body) => {
      if (body.action === 'state') return { ok: true, json: async () => ({ ok: true, state: initial }) };
      if (body.action === 'setDirectHosts') {
        return { ok: true, json: async () => ({ ok: true, state: initial, directResult: { ok: false, reason } }) };
      }
      return { ok: true, json: async () => ({ ok: true, state: initial }) };
    });
    try {
      await harness.view.flush();
      const input = find(harness.view.tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '直连域名');
      input.props.onChange({ target: { value: reason === 'invalid' ? 'bad host' : reason === 'duplicate' ? 'h0.example' : 'new.example' } });
      await harness.view.flush();
      findByText(harness.view.tree, '添加').props.onClick();
      await harness.view.flush(100);
      const text = textOf(harness.view.tree);
      assert.match(text, expected, `${reason} 必须映射到正确的提示`);
      assert.doesNotMatch(text, absent, `${reason} 不能显示其它原因`);
      if (reason === 'limit') assert.doesNotMatch(text, /200/, '上限文案不能硬编码条数，避免与后端常量漂移');
    } finally { harness.restore(); }
  }
});

test('旧后端不返回 directResult 时按最终名单兜底，正常添加/重复/非法不误报', async () => {
  const cases = [
    { current: ['a.com'], input: 'b.com', next: ['a.com', 'b.com'], expected: /直连名单已更新/, draft: '' },
    { current: ['bad host', 'a.com'], input: 'b.com', next: ['a.com', 'b.com'], expected: /直连名单已更新/, draft: '' },
    { current: ['a.com'], input: '.a.com', next: ['a.com'], expected: /已在列表中/, draft: '.a.com' },
    { current: ['a.com'], input: 'bad host', next: ['a.com'], expected: /既不是域名也不是 IP 地址/, draft: 'bad host' },
  ];
  for (const c of cases) {
    const initial = baseState({ directHosts: c.current });
    const harness = mountSettings(null, 'zh', (body) => {
      if (body.action === 'state') return { ok: true, json: async () => ({ ok: true, state: initial }) };
      if (body.action === 'setDirectHosts') {
        // 旧后端：忽略 entry，不返回 directResult，只回最终 state。
        return { ok: true, json: async () => ({ ok: true, state: baseState({ directHosts: c.next }) }) };
      }
      return { ok: true, json: async () => ({ ok: true, state: initial }) };
    });
    try {
      await harness.view.flush();
      let input = find(harness.view.tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '直连域名');
      input.props.onChange({ target: { value: c.input } });
      await harness.view.flush();
      findByText(harness.view.tree, '添加').props.onClick();
      await harness.view.flush(100);
      assert.match(textOf(harness.view.tree), c.expected, `旧后端兜底失败：${JSON.stringify(c)}`);
      input = find(harness.view.tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '直连域名');
      assert.equal(input.props.value, c.draft, `草稿处理不符：${JSON.stringify(c)}`);
    } finally { harness.restore(); }
  }
});
