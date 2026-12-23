// 最小 React 运行时 —— 只实现 client.js 实际用到的四个 API：
// 即 createElement / useState / useMemo / useEffect。
//
// 为什么不用真 React：这个仓库的测试不装浏览器依赖，而这里要验证的是
// client.js 自己的状态机（轮询、取消、出口降级渲染），不是 React 的行为。
// 语义上对齐 React 的部分：
// - 一次渲染内 hook 按调用顺序分配槽位；
// - setState 触发下一轮渲染（微任务调度），同值不触发；
// - effect 在渲染提交后执行，依赖变化时先跑上一轮 cleanup；
// - 卸载时跑所有 cleanup（轮询定时器靠它清掉，测试不会挂）。
//
// 它不是渲染器：createElement 返回普通对象，测试直接遍历对象树断言文案/按钮。

const sameDeps = (a, b) => {
  if (a === undefined || b === undefined) return false;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
};

/** 创建一份运行时：React 对象交给 client.js，render() 用来挂载组件。 */
export function createRuntime() {
  let current = null;

  const React = {
    createElement(type, config, ...children) {
      const props = { ...(config || {}) };
      const flat = children.flat(Infinity).filter((child) => child !== undefined);
      if (flat.length === 1) props.children = flat[0];
      else if (flat.length > 1) props.children = flat;
      return { type, props };
    },
    useState(initial) {
      const instance = current;
      const index = instance.cursor++;
      let slot = instance.slots[index];
      if (slot === undefined) {
        slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
        slot.set = (next) => {
          const value = typeof next === 'function' ? next(slot.value) : next;
          if (Object.is(value, slot.value)) return;
          slot.value = value;
          instance.schedule();
        };
        instance.slots[index] = slot;
      }
      return [slot.value, slot.set];
    },
    useMemo(factory, deps) {
      const instance = current;
      const index = instance.cursor++;
      let slot = instance.slots[index];
      if (slot === undefined || slot.kind !== 'memo' || !sameDeps(slot.deps, deps)) {
        slot = { kind: 'memo', deps, value: factory() };
        instance.slots[index] = slot;
      }
      return slot.value;
    },
    useEffect(fn, deps) {
      const instance = current;
      const index = instance.cursor++;
      let slot = instance.slots[index];
      if (slot === undefined) {
        slot = { kind: 'effect', initialized: false, deps: undefined, fn, cleanup: null };
        instance.slots[index] = slot;
      }
      const changed = slot.initialized !== true || deps === undefined || !sameDeps(slot.deps, deps);
      if (!changed) return;
      slot.initialized = true;
      slot.deps = deps;
      slot.fn = fn;
      instance.pendingEffects.push(slot);
    },
  };

  function render(Component, props) {
    const root = { slots: [], cursor: 0, pendingEffects: [], schedule: null };
    let element = null;
    let alive = true;
    let scheduled = false;

    const draw = () => {
      current = root;
      root.cursor = 0;
      root.pendingEffects = [];
      try {
        element = Component(props);
      } finally {
        current = null;
      }
      const effects = root.pendingEffects;
      root.pendingEffects = [];
      for (const slot of effects) {
        if (typeof slot.cleanup === 'function') {
          try {
            slot.cleanup();
          } catch {
            // 清理失败不能带走后续渲染。
          }
        }
        slot.cleanup = typeof slot.fn === 'function' ? slot.fn() : null;
      }
    };

    root.schedule = () => {
      if (!alive || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (alive) draw();
      });
    };

    draw();

    return {
      get tree() {
        return element;
      },
      /** 只读状态槽快照：供测试断言被隐藏分支的 state（如 loadingError 是否清空）。 */
      get states() {
        return root.slots.filter((slot) => slot?.kind === 'state').map((slot) => slot.value);
      },
      /** 等到当前微任务/定时器触发的渲染都落定。 */
      async flush(ms = 0) {
        if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
        for (let i = 0; i < 20; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (!scheduled) return;
        }
      },
      unmount() {
        alive = false;
        for (const slot of root.slots) {
          if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') {
            try {
              slot.cleanup();
            } catch {
              // 卸载清理尽力而为。
            }
          }
        }
      },
    };
  }

  return { React, render };
}

/**
 * 遍历元素树：文本节点记为 `{ text }`，宿主/组件节点记为 `{ type, props }`。
 * 函数组件（client.js 里的 Fact / ToneIcon）按 React 语义调用一次展开；
 * 根组件本身已经渲染过，不会再被调用（它的 hooks 依赖 render 的渲染循环）。
 * <style> 的内容不算可见文本，跳过。
 */
export function walk(element, visit) {
  if (element === null || element === undefined || element === false || element === true) return;
  if (Array.isArray(element)) {
    for (const child of element) walk(child, visit);
    return;
  }
  if (typeof element !== 'object') {
    visit({ text: String(element) });
    return;
  }
  const props = element.props || {};
  visit({ type: element.type, props });
  if (element.type === 'style') return;
  if (typeof element.type === 'function') {
    walk(element.type(props), visit);
    return;
  }
  walk(props.children, visit);
}

/** 整棵树的可见文本（按出现顺序拼接）。 */
export function textOf(tree) {
  const parts = [];
  walk(tree, (node) => {
    if (typeof node.text === 'string') parts.push(node.text);
  });
  return parts.join('');
}

/** 找到第一个满足条件的节点（宿主元素或文本节点）。 */
export function find(tree, predicate) {
  let found = null;
  walk(tree, (node) => {
    if (found === null && predicate(node)) found = node;
  });
  return found;
}

/** 按可见文本找元素节点（默认找按钮）。 */
export function findByText(tree, needle, type = 'button') {
  let found = null;
  walk(tree, (node) => {
    if (found !== null || node.type !== type) return;
    if (textOf(node).includes(needle)) found = node;
  });
  return found;
}
