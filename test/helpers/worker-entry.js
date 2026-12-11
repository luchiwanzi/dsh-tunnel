// 在独立 worker 线程里启动插件实例。
//
// 用 worker 而不是 child_process：子进程的管道 stdio 在受限沙箱里会被
// 拒绝（spawn EPERM），而 worker 有自己的模块图与全局环境 —— 对隔离
// 来说足够，且不会触发那层限制。
import { parentPort, workerData } from 'node:worker_threads';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const fakeCore = workerData.fakeCore === true;
let egressMode = typeof workerData.egress === 'string' ? workerData.egress : 'ok';
const egressCounter = { value: 0 };

process.env.DSH_TUNNEL_DATA_DIR = workerData.dir;

if (fakeCore) {
  // 规则数据库：`DSH_TUNNEL_GEODATA_DIR` 是「运维自备」目录，只校验尺寸、
  // 不做 pin。测试用两份 1.1 MB 的占位文件即可让 ensureGeodata 直接通过，
  // 不用联网，也不依赖本机 ~/.dsh/tunnel。
  const dummy = Buffer.alloc(1_100_000, 0);
  mkdirSync(workerData.dir, { recursive: true });
  writeFileSync(path.join(workerData.dir, 'GeoSite.dat'), dummy);
  writeFileSync(path.join(workerData.dir, 'GeoIP.dat'), dummy);
  process.env.DSH_TUNNEL_GEODATA_DIR = workerData.dir;

  // 插件通过 process.argv[1] 的上级目录找 @deepseek-ai/dsh-http-proxy（DSH
  // 宿主里它由宿主提供）。测试环境没有这个包，在**临时目录**里生成本地替身：
  // 不能把替身放进仓库的 test/fixtures/node_modules —— .gitignore 的
  // `node_modules/` 会把它吞掉，提交后 CI 上找不到。
  const proxyRoot = mkdtempSync(path.join(os.tmpdir(), 'tunnel-proxy-'));
  const stubDir = path.join(proxyRoot, 'node_modules', '@deepseek-ai', 'dsh-http-proxy', 'lib');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    path.join(stubDir, 'index.js'),
    '// 由 test/helpers/worker-entry.js 运行时生成的替身：出口网络由 fetch 桩接管。\n'
      + 'export function installProxyFromEnvironment() {\n'
      + '  return async function dispose() {};\n'
      + '}\n',
  );
  mkdirSync(path.join(proxyRoot, 'host'), { recursive: true });
  process.argv[1] = path.join(proxyRoot, 'host', 'entry.js');
}

// 出口检测的假网络：只拦截三个出口检测域名，内核 API（127.0.0.1）与订阅
// 请求仍走真实 fetch。这样 connectInternal 的其它步骤保持真实行为。
const realFetch = globalThis.fetch.bind(globalThis);
const EGRESS_HOSTS = ['ifconfig.me', 'api.ipify.org', 'ipinfo.io'];
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input));
  if (EGRESS_HOSTS.some((host) => url.includes(host))) {
    egressCounter.value += 1;
    if (egressMode === 'fail') return Promise.reject(new TypeError('fetch failed: connect ECONNREFUSED 203.0.113.1:443'));
    if (egressMode === 'hang') return new Promise(() => {});
    const ip = '198.51.100.9';
    const respond = () => new Response(JSON.stringify({ ip }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    if (egressMode === 'slow-ok') {
      return new Promise((resolve) => setTimeout(() => resolve(respond()), Number(workerData.egressDelayMs) || 1200));
    }
    return Promise.resolve(respond());
  }
  return realFetch(input, init);
};

let apiHandler = null;
// host 注册的工具定义留着：不然「工具路径」这段代码永远没有执行覆盖，
// dispatch 里同一件事写错会被测试抓住，工具里写错却不会。
let toolDefinition = null;

/** 假内核的 HTTP API：只回答 connectInternal 这一步真正要读的几项。 */
function startFakeCoreApi(configPath) {
  let text = '';
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    text = '';
  }
  const port = Number((/external-controller:\s*127\.0\.0\.1:(\d+)/.exec(text) || [])[1] || 0);
  const secret = ((/(?:^|\n)secret:\s*"?([^"\n]+)"?/.exec(text) || [])[1] || '').trim();

  const server = http.createServer((req, res) => {
    const send = (status, payload) => {
      const body = payload === undefined ? '' : JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    };
    const auth = String(req.headers.authorization || '');
    if (secret !== '' && auth !== `Bearer ${secret}`) {
      send(401, { message: 'unauthorized' });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    // 内核自己发起的节点延迟测试：/proxies/<node>/delay
    if (url.pathname.endsWith('/delay')) {
      if (workerData.nodeDelay === false) {
        send(504, { message: 'Timeout' });
        return;
      }
      send(200, { delay: 12 });
      return;
    }
    if (url.pathname.startsWith('/proxies/')) {
      if (req.method === 'PUT') {
        send(204, undefined);
        return;
      }
      // waitForGroup 只要求 all 是数组；selectOnCore 只是 PUT 一个名字。
      send(200, { name: 'PROXY', type: 'Selector', now: 'node-1', all: ['node-1'] });
      return;
    }
    if (url.pathname === '/version') {
      send(200, { version: workerData.coreVersion || 'v1.19.33-fake', meta: true });
      return;
    }
    send(200, {});
  });
  server.on('error', () => {});
  server.listen(port, '127.0.0.1');
  return server;
}

/** 配置自检（mihomo -t）：直接给一份「通过」的结论。 */
function fakeCheckHandle() {
  return {
    collected: {
      stdout: { readFrom: () => ({ text: 'configuration file test is successful' }) },
      stderr: { readFrom: () => ({ text: '' }) },
    },
    done: Promise.resolve({ exitCode: 0 }),
    terminate() {},
    waitForExit() { return Promise.resolve(); },
  };
}

/** 真正的内核进程替身：起 API server，进程永不退出，直到 terminate()。 */
function fakeCoreHandle() {
  const server = startFakeCoreApi(path.join(workerData.dir, 'config.yaml'));
  return {
    // 内核一直活着：done 永远不落定，模拟正常运行的子进程。
    done: new Promise(() => {}),
    collected: {
      stdout: { readFrom: () => ({ text: '' }) },
      stderr: { readFrom: () => ({ text: '' }) },
    },
    terminate() {
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // 已关闭。
      }
    },
    waitForExit() { return Promise.resolve(); },
  };
}

const ctx = {
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
  webServer: { register({ handler }) { apiHandler = handler; return () => {}; } },
  tools: { register(tool) { toolDefinition = tool; return () => {}; } },
  connection: { requestRejection: () => undefined },
  subprocess: {
    spawn(options = {}) {
      if (!fakeCore) throw new Error('测试桩不应启动内核');
      const argv = Array.isArray(options.argv) ? options.argv : [];
      return argv.includes('-t') ? fakeCheckHandle() : fakeCoreHandle();
    },
  },
};

const mod = await import(pathToFileURL(path.resolve(workerData.entry)).href);
// 宿主热重载时会在这个模块实例上再跑一遍 apply()：模块级 state/runtime 被重置，
// loadState 重新从磁盘读。测试需要一个能重现那一刻的入口（见 reapply）。
function activate() {
  if (fakeCore) {
    // 自定义内核路径只要「文件存在」即可（ensureCore 对自定义路径跳过 pin）。
    const corePath = path.join(workerData.dir, 'fake-core.bin');
    writeFileSync(corePath, '');
    mod.apply(ctx, { corePath });
    return;
  }
  mod.apply(ctx, { corePath: 'C:/nonexistent/mihomo.exe' });
}
activate();

function call(body) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = Readable.from([payload]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json', 'content-length': String(payload.length) };
    const res = {
      statusCode: 200, headersSent: false, setHeader() {},
      end(text) { this.headersSent = true; resolve(JSON.parse(text)); },
    };
    apiHandler(req, res);
  });
}

parentPort.on('message', async (msg) => {
  // 同一 tick 内并发发出多个请求。
  //
  // 为什么要专门留这个入口：每条 message 是独立事件，微任务队列会在两条之间
  // 排空 —— 分别 post 两次「连接」时，第一条往往已经在第二条被处理前跑完了，
  // 根本构不成并发，测不出队列竞态。
  if (msg.batch) {
    try {
      const results = await Promise.all(
        msg.batch.map((body) => {
          // 批里可以夹一个「重载」项：sync 立即重载（抢在本轮微任务之前），
          // afterMs 延迟重载（让排队的写盘任务先入队、再换实例）。
          if (body && typeof body.reapply === 'object') {
            const after = Number.isFinite(body.reapply.afterMs) ? body.reapply.afterMs : 0;
            if (after > 0) return new Promise((resolve) => setTimeout(() => { activate(); resolve({ ok: true }); }, after));
            activate();
            return Promise.resolve({ ok: true });
          }
          return call(body);
        }),
      );
      parentPort.postMessage({ id: msg.id, result: results });
    } catch (error) {
      parentPort.postMessage({ id: msg.id, error: String(error?.message ?? error) });
    }
    return;
  }
  if (msg.reapply) {
    // 单独一次重载：等价于宿主在运行时重跑 apply()。
    if (Number.isFinite(msg.reapply.afterMs) && msg.reapply.afterMs > 0) {
      await new Promise((r) => setTimeout(r, msg.reapply.afterMs));
    }
    activate();
    parentPort.postMessage({ id: msg.id, result: { ok: true } });
    return;
  }
  // 直接执行 host 注册的智能体工具，走 tools.register 的那条真实代码路径。
  if (msg.tool) {
    try {
      const result = await toolDefinition.execute(msg.tool.args, { signal: { throwIfAborted() {} } });
      parentPort.postMessage({ id: msg.id, result });
    } catch (error) {
      parentPort.postMessage({ id: msg.id, error: String(error?.message ?? error) });
    }
    return;
  }
  if (msg.type === 'egressCalls') {
    parentPort.postMessage({ id: msg.id, result: { count: egressCounter.value } });
    return;
  }
  if (msg.type === 'egressMode') {
    egressMode = typeof msg.mode === 'string' ? msg.mode : egressMode;
    parentPort.postMessage({ id: msg.id, result: { mode: egressMode } });
    return;
  }
  if (msg.type === 'sleep') {
    await new Promise((r) => setTimeout(r, msg.ms));
    parentPort.postMessage({ id: msg.id, result: { ok: true } });
    return;
  }
  try {
    const result = await call(msg.body);
    parentPort.postMessage({ id: msg.id, result });
  } catch (error) {
    parentPort.postMessage({ id: msg.id, error: String(error?.message ?? error) });
  }
});
parentPort.postMessage({ id: 0, ready: true });
