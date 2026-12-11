// 在独立 worker 线程里启动插件实例。
//
// 用 worker 而不是 child_process：子进程的管道 stdio 在受限沙箱里会被
// 拒绝（spawn EPERM），而 worker 有自己的模块图与全局环境 —— 对隔离
// 来说足够，且不会触发那层限制。
import { parentPort, workerData } from 'node:worker_threads';
import { Readable } from 'node:stream';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.DSH_TUNNEL_DATA_DIR = workerData.dir;

let apiHandler = null;
// host 注册的工具定义留着：不然「工具路径」这段代码永远没有执行覆盖，
// dispatch 里同一件事写错会被测试抓住，工具里写错却不会。
let toolDefinition = null;
const ctx = {
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
  webServer: { register({ handler }) { apiHandler = handler; return () => {}; } },
  tools: { register(tool) { toolDefinition = tool; return () => {}; } },
  connection: { requestRejection: () => undefined },
  subprocess: { spawn() { throw new Error('测试桩不应启动内核'); } },
};

const mod = await import(pathToFileURL(path.resolve(workerData.entry)).href);
mod.apply(ctx, { corePath: 'C:/nonexistent/mihomo.exe' });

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
      const results = await Promise.all(msg.batch.map((body) => call(body)));
      parentPort.postMessage({ id: msg.id, result: results });
    } catch (error) {
      parentPort.postMessage({ id: msg.id, error: String(error?.message ?? error) });
    }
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

