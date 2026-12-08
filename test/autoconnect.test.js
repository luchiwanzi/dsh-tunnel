// 自动连接：把「上次退出时的连接状态」带到下次启动。
//
// 这里的重点是**意图**与**运行时状态**的区别：连接失败不能把开关关掉，
// 否则一次网络抖动就让用户再也等不到自动重连；旧版本 state.json 里没有
// 这个字段，读成 undefined 时必须是关闭，而不是被当成 true。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(path.join(root, name), 'utf8');
const host = read('index.js');
const client = read('client.js');
const count = (text, needle) => text.split(needle).length - 1;

test('autoConnect 只在明确为 true 时开启', () => {
  // 旧版本没有这个字段；undefined / 字符串 / 1 都不能被当成开启，
  // 否则升级上来的用户会在打开 DSH 时突然被连上代理。
  assert.ok(host.includes('state.autoConnect = parsed.autoConnect === true;'));
});

test('autoConnect 会落盘，也会被 publicState 暴露', () => {
  // publicState（给前端）、saveState（写磁盘）、clearSubscription（重建 state
  // 时保留用户设置）—— 少一处就会「点了开关、界面没变」或「重启后忘了」。
  assert.equal(count(host, 'autoConnect: state.autoConnect === true,'), 3);
  const publicState = host.slice(host.indexOf('function publicState()'), host.indexOf('function statusMessage()'));
  assert.ok(publicState.includes('autoConnect: state.autoConnect === true,'));
  const saveState = host.slice(host.indexOf('async function saveState()'), host.indexOf('function isStoredNode'));
  assert.ok(saveState.includes('autoConnect: state.autoConnect === true,'));
});

test('连接成功不会自动勾选自动连接', () => {
  // 这是用户明确要求的行为：替用户勾选之后，他就分不清开关是谁打开的，
  // 也没法用「不勾选」表达「这次手动连、下次别连」。
  const body = host.slice(host.indexOf('async function connectInternal'));
  const success = body.slice(0, body.indexOf('  } catch (error) {'));
  assert.ok(!success.includes('rememberAutoConnect'), '连接成功分支不能改写 autoConnect');
});

test('主动断开不会自动取消自动连接', () => {
  // 断开是「这一次断开」，不等于「以后都别连」：勾着的人临时断一下，
  // 下次启动仍应按他的设置连上。
  const body = host.slice(host.indexOf('async function disconnectInternal'), host.indexOf('async function teardownRuntime'));
  assert.ok(!body.includes('rememberAutoConnect'), '断开流程不能改写 autoConnect');
});

test('连接失败不改写 autoConnect', () => {
  // 一次网络抖动不该永久关掉开关。
  const start = host.indexOf('  } catch (error) {');
  assert.ok(start > 0, '没找到 connectInternal 的失败分支');
  const tail = host.slice(start, start + 900);
  assert.ok(!tail.includes('rememberAutoConnect'));
});

test('只有设置页的 setAutoConnect 能改写 autoConnect', () => {
  // 全文件里对 rememberAutoConnect 的调用必须只有一处（设置页那条路径）。
  assert.equal(count(host, 'await rememberAutoConnect('), 1);
  const dispatchAt = host.indexOf("action === 'setAutoConnect'");
  assert.ok(dispatchAt > 0);
  assert.ok(host.slice(dispatchAt, dispatchAt + 200).includes('rememberAutoConnect('));
});

test('启动时自动连接的条件：开关打开、未连接、有可用节点', () => {
  const body = host.slice(host.indexOf('function scheduleAutoConnect()'));
  const head = body.slice(0, body.indexOf('async function connectInternal'));
  assert.ok(head.includes('state.autoConnect !== true'));
  assert.ok(head.includes('runtime.connected'));
  assert.ok(head.includes('if (activeNodes().length === 0) return;'), '没有可用节点就直接返回');
});

test('自动连接走同一条串行队列，不会和用户点击并发拉起两个内核', () => {
  const body = host.slice(host.indexOf('function scheduleAutoConnect()'));
  const head = body.slice(0, body.indexOf('async function connectInternal'));
  assert.ok(head.includes('enqueue(connectInternal)'));
});

test('自动连接在 loadState 之后安排，而不是 apply() 里立刻执行', () => {
  // 只允许一次调用，且必须挂在 loadState 的 then 链上 —— 否则读到的是
  // 还没从磁盘读回来的 autoConnect（恒为 false），自动连接永远不会触发。
  assert.equal(count(host, 'scheduleAutoConnect();'), 1);
  const readyAt = host.indexOf('ready = loadState()');
  assert.ok(readyAt > 0);
  assert.ok(host.slice(readyAt, readyAt + 300).includes('scheduleAutoConnect();'));
});

test('设置页有 setAutoConnect 操作，且该操作会落盘', () => {
  assert.ok(host.includes("action === 'setAutoConnect'"));
  assert.ok(client.includes("request('setAutoConnect', { autoConnect: next })"));
});

test('自动连接开关渲染在「测试出口」按钮下方', () => {
  const exitButton = client.indexOf("t('testExit')");
  const autoToggle = client.indexOf("t('autoConnect')");
  assert.ok(exitButton > 0 && autoToggle > 0);
  assert.ok(autoToggle > exitButton, '自动连接要排在测试出口之后');
  // 同一张卡片里，紧随两个按钮的容器。
  assert.ok(client.slice(exitButton, autoToggle).length < 1200, '开关不应该被放到页面别处');
});

test('按钮列有固定宽度，说明文字不在列内（否则按钮会被撑宽）', () => {
  // 列宽由最宽的子元素决定：说明文字塞进 .dshtunnel-hero-actions 时，
  // 这一列会被撑到几百像素，两个按钮跟着 stretch 一起变宽。
  const css = client.slice(client.indexOf('const CSS = '), client.indexOf('function request('));
  const rule = /\.dshtunnel-hero-actions\{([^}]*)\}/.exec(css);
  assert.ok(rule, '没找到 .dshtunnel-hero-actions 规则');
  assert.match(rule[1], /width:132px/, '按钮列要有固定宽度');
  assert.match(rule[1], /flex:none/, '按钮列不能被内容拉伸');

  // 说明文字必须是按钮列的兄弟节点，不能是它的子节点。
  //
  // 用缩进判断不可靠（格式化一改就失效），所以按括号结构判断：从按钮列
  // 的开头扫描到它真正闭合的那一层，说明文字必须出现在闭合之后。
  const start = client.indexOf("className: 'dshtunnel-hero-actions'");
  assert.ok(start > 0, '没找到按钮列的渲染代码');
  const from = client.indexOf('{', start);
  let depth = 0;
  let close = -1;
  for (let i = from; i < client.length; i += 1) {
    const ch = client[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  assert.ok(close > 0, '按钮列的对象字面量没有闭合');
  const noteAt = client.indexOf("className: 'dshtunnel-autoconnect-note'");
  assert.ok(noteAt > close, '说明文字必须写在按钮列之外');
});

test('说明文字独占一行，不会把左侧文案挤成竖排', () => {
  // 上一版把说明文字移出按钮列后，它仍然是 .dshtunnel-hero 的直接 flex 子项，
  // 于是变成并排的第三列，把 flex:1 的左侧文案区挤到接近 0 宽 —— 文字逐字
  // 换行，整块变成竖排。修法是让 hero 允许换行 + 说明文字占满 100%。
  const css = client.slice(client.indexOf('const CSS = '), client.indexOf('function request('));
  const hero = /\.dshtunnel-hero\{([^}]*)\}/.exec(css);
  assert.ok(hero, '没找到 .dshtunnel-hero 规则');
  assert.match(hero[1], /flex-wrap:wrap/, 'hero 必须允许换行');

  const note = /\.dshtunnel-autoconnect-note\{([^}]*)\}/.exec(css);
  assert.ok(note, '没找到 .dshtunnel-autoconnect-note 规则');
  assert.match(note[1], /flex:0 0 100%/, '说明文字要占满整行');
  assert.doesNotMatch(note[1], /max-width/, '不能被限制成窄列');
});

test('左侧文案区有最小宽度，不会被按钮列挤没', () => {
  const css = client.slice(client.indexOf('const CSS = '), client.indexOf('function request('));
  const copy = /\.dshtunnel-hero-copy\{([^}]*)\}/.exec(css);
  assert.ok(copy, '没找到 .dshtunnel-hero-copy 规则');
  assert.match(copy[1], /flex:1 1 260px/, '文案区要有 flex-basis 下限');
});

test('按钮列里的按钮等宽', () => {
  const css = client.slice(client.indexOf('const CSS = '), client.indexOf('function request('));
  assert.match(css, /\.dshtunnel-hero-actions \.dshtunnel-btn\{width:100%\}/);
});

test('窄屏下文案区不会纵向拉伸把按钮挤到底部', () => {
  // .dshtunnel-hero-copy 的 flex:1 1 260px 在横排里是「占满剩余宽度」，
  // 但窄屏切成 flex-direction:column 之后，flex:1 变成纵向拉伸 ——
  // 文案区撑满整张卡片，两个按钮被推到最底下，中间一片空白。
  const css = client.slice(client.indexOf('const CSS = '), client.indexOf('function request('));
  const media = css.slice(css.indexOf('@media (max-width:640px)'));
  assert.match(media, /\.dshtunnel-hero-copy\{flex:none\}/, '窄屏必须把文案区改回 flex:none');
});

test('中英文都提供了自动连接文案', () => {
  for (const key of ['autoConnect', 'autoConnectHint', 'autoConnectOn', 'autoConnectOff', 'autoConnectNote']) {
    // 带引号才算词条：request('setAutoConnect', { autoConnect: next }) 里的
    // 同名字段不是文案，不能算进来。
    assert.equal(count(client, key + ": '"), 2, key + ' 需要中英文各一条');
  }
});
