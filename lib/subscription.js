/**
 * Tunnel 插件的订阅解析。
 *
 * 支持：
 * - 带内联 `proxies` 列表的 Clash / Clash.Meta / mihomo YAML 文档。
 * - Base64 编码或纯文本的 URI 列表（ss、vmess、trojan、vless、hysteria2、
 * tuic、socks5、http 等协议）。
 *
 * 只保留节点定义。订阅自带的策略组和规则会被
 * 有意忽略：插件自己维护一个确定的策略组，
 * 用户可以在管理页里从中选择节点。
 */

import { sanitizeVlessEncryption } from './vless.js';

import { isIP } from 'node:net';
import { parse as parseYaml } from 'yaml';

const MAX_NODES = 500;

/**
 * 内置 mihomo 内核实际接受的代理类型，以及它不允许
 * 缺少的字段。
 *
 * 这张表的存在源于内核对待单个坏节点的方式：它
 * 会拒绝**整份**配置，而在 stderr 上只会说
 * `unsupport proxy type: x` 或 `has unset fields: a, b`。因此订阅里
 * 任何一个未知协议 —— 服务商推出新协议、一个拼写错误、
 * 一条其实不是代理的 YAML 条目 —— 都会把“连接”变成
 * “内核启动失败”，却完全不提是哪个节点、哪个字段。
 *
 * 类型列表是拿着固定版本的内核（mihomo v1.19.33）逐个喂入
 * 代理实测出来的，下面的 `needsEndpoint` 则记录了其中哪些类型
 * 根本没有 host/port。
 *
 * 每个字段的要求故意**不**在这里编码，尽管内核确实
 * 有这些要求（`ss` 需要 cipher/password，`vmess` 需要 uuid/alterId/cipher，
 * 等等）。原因有两个：
 *
 * - 有多个字段对同一个值接受不止一种写法。一个 wireguard
 * 节点可能把本地地址写成 `ip`，也可能写成 `local-address`；
 * 只认一种拼写的表会丢掉另一种，把一个能用的节点变成
 * 解析阶段的拒绝。
 * - 内核才是权威。在真正启动前，它本来就会被要求检查文件
 * （见 testConfig/describeCoreProblem），而该检查会
 * 报告 `proxy N: has unset fields: ...`，能归因到具体节点，
 * 并明确指出缺少哪个字段。
 *
 * 不在这张表里的类型会在解析阶段被丢弃，并附上一条点名它的
 * 警告。这是有意为之的有损处理：否则一个两百个节点的订阅，
 * 只因为其中一个用了更新的协议，就会完全连不上。
 */
const SUPPORTED_TYPES = new Map([
  ['ss', []],
  ['ssr', []],
  ['vmess', []],
  ['vless', []],
  ['trojan', []],
  ['hysteria', []],
  ['hysteria2', []],
  ['tuic', []],
  ['snell', []],
  ['socks5', []],
  ['http', []],
  ['wireguard', []],
  ['ssh', []],
  ['mieru', []],
  ['anytls', []],
  ['tailscale', []],
  // 不是传输代理，但在 mihomo 里是合法的 `proxies` 条目。
  ['direct', []],
  ['dns', []],
  ['reject', []],
]);

/**
 * 不携带远程端点的类型。
 *
 * `direct`、`dns` 和 `reject` 是内置策略，而不是经过隧道的
 * 服务器，而 `tailscale` 条目是通过节点 key 而不是
 * host/port 来寻址的。在固定版本内核（v1.19.33）上实测：
 * `{name: X, type: direct}` —— 其他三种同理 —— 不带 `server`、
 * 也不带 `port` 就能通过 `-t`。在这里强求它们会让这类节点
 * 全部被丢弃，并给出"server、port 无效"警告，这就是为什么把某个类型
 * 列进 SUPPORTED_TYPES 本身并不足以保住它。
 */
const ENDPOINTLESS_TYPES = new Set(['direct', 'dns', 'reject', 'tailscale']);

/** 当该类型的节点必须携带 `server` 和 `port` 时返回 true。 */
export function needsEndpoint(type) {
  return !ENDPOINTLESS_TYPES.has(String(type ?? '').trim().toLowerCase());
}

/**
 * 代理属性，以及引用每个属性的节点数量。
 *
 * @typedef {{ type: string, name: string }} DroppedNode
 */

/** U+0000-U+001F 和 U+007F-U+009F：旧的字面量正则所拒绝的字符集合。 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * 当 `value` 含有除制表符、CR 或 LF 之外的控制字符时返回 true。
 * 用于拒绝碰巧能按 base64 解码的二进制内容。
 */
function hasControlChars(value) {
  for (const character of value) {
    if (character === '\t' || character === '\n' || character === '\r') continue;
    if (CONTROL_CHARACTER.test(character)) return true;
  }
  return false;
}

/** 解析事实标准 `subscription-userinfo` 响应头。 */
export function parseUserinfo(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const info = {};
  for (const part of value.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim().toLowerCase();
    const number = Number(part.slice(index + 1).trim());
    if (!['upload', 'download', 'total', 'expire'].includes(key)) continue;
    if (Number.isFinite(number) && number >= 0) info[key] = number;
  }
  return Object.keys(info).length === 0 ? null : info;
}

/** 把订阅正文解析成规范化的代理节点。 */
export function parseSubscription(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('配置内容为空');
  }

  const input = text.trim();
  if (/^\s*(proxies|proxy-groups|proxy-providers)\s*:/m.test(input)) {
    return parseClash(input);
  }

  const decoded = decodeBase64Text(input);
  if (decoded !== null && /^\s*(proxies|proxy-groups|proxy-providers)\s*:/m.test(decoded)) {
    return parseClash(decoded);
  }
  const body = decoded !== null && decoded.includes('://') ? decoded : input;
  return parseUriList(body);
}

/**
 * 把跳过节点的决定转成用户可据此行动的句子。
 *
 * 按原因和类型分组，因为一个含 200 个节点、都使用
 * 同一种不支持协议的订阅，应该读作 `200 个节点使用了此版本内核不支持的类型：(x)`
 * —— 而不是 200 行一模一样的话。只有在名字足够少、
 * 仍然可读时才引述名字；超过之后重要的是数量。
 *
 * @param {{ reason: string, name: string, type: string, detail?: string[] }[]} skipped
 * @returns {string[]}
 */
function describeSkipped(skipped) {
  if (skipped.length === 0) return [];
  const warnings = [];

  const unsupported = new Map();
  for (const item of skipped) {
    if (item.reason !== 'unsupported-type') continue;
    const type = item.type === '' ? '(空)' : item.type;
    const entry = unsupported.get(type) ?? [];
    entry.push(item.name);
    unsupported.set(type, entry);
  }
  if (unsupported.size > 0) {
    // 按类型点名，并在数量足够少时列出节点名称：
    // 这句话的意义在于让用户能去查看服务商提供的
    // 那个条目，而不只是知道一个数量。
    const parts = [...unsupported.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([type, names]) => `${names.length} 个 ${type} 节点${names.length <= 3 ? `（${names.join('、')}）` : ''}`);
    warnings.push(`已跳过 ${parts.join('，')}：该协议此版本 mihomo 内核不支持，保留会导致内核拒绝整份配置`);
  }

  const missing = new Map();
  for (const item of skipped) {
    if (item.reason !== 'missing-fields') continue;
    const key = `${item.type || '(无类型)'}:${(item.detail ?? []).join(',')}`;
    const entry = missing.get(key) ?? { type: item.type, fields: item.detail ?? [], names: [] };
    entry.names.push(item.name);
    missing.set(key, entry);
  }
  for (const entry of missing.values()) {
    warnings.push(
      `已跳过 ${entry.names.length} 个 ${entry.type || '(无类型)'} 节点（${entry.fields.join('、')} 无效${
        entry.names.length <= 5 ? `：${entry.names.join('、')}` : ''
      }）`,
    );
  }

  const malformed = skipped.filter((item) => item.reason === 'shape').length;
  if (malformed > 0) warnings.push(`已跳过 ${malformed} 个格式不正确的节点条目`);

  return warnings;
}

function parseClash(text) {
  let document;
  try {
    document = parseYaml(text, { maxAliasCount: 100, uniqueKeys: false, prettyErrors: false });
  } catch (error) {
    throw new Error(`Clash 配置解析失败：${errorMessage(error)}`);
  }

  const rawList = Array.isArray(document) ? document : document?.proxies;
  if (!Array.isArray(rawList)) {
    throw new Error('内容中没有找到 proxies 节点列表，请确认是 Clash 配置');
  }
  const hosts = normalizeHosts(document?.hosts);

  const nodes = [];
  const skipped = [];
  for (const raw of rawList) {
    const result = normalizeClashNode(raw);
    if (result.ok) nodes.push(result.node);
    else skipped.push(result);
  }

  const warnings = describeSkipped(skipped);
  if (nodes.length === 0) {
    // 没有任何节点留下来，所以上面逐节点的警告是唯一能
    // 解释原因的东西。把它们放进抛出的消息里，就是
    // “订阅中的节点均缺少必要字段”与知道每个节点都用了一种
    // 此版本内核不支持的协议之间的区别。
    const detail = warnings.length > 0 ? `：${warnings.join('；')}` : '';
    throw new Error(`订阅中没有可用的节点${detail}`);
  }
  return finish(nodes, 'clash', warnings, hosts);
}

/**
 * 保留 Clash 的 `hosts` 覆盖项。很多服务商在
 * `server` 里发布伪主机名，并在这里把它们映射到真实的 CDN 名；
 * 没有这张映射表，那些节点根本无法解析。
 */
function normalizeHosts(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const hosts = {};
  for (const [key, target] of Object.entries(value)) {
    if (key === '' || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof target !== 'string' || target.trim() === '') continue;
    hosts[key] = target.trim();
  }
  return hosts;
}

/**
 * 规范化单个 `proxies` 条目，或者精确说明它为什么不能用。
 *
 * 返回形状是一个决定，而不只是一个值，因为“返回 null”抹掉了
 * 调用方需要的所有区别：缺少端口的节点，与使用此版本内核
 * 不支持的协议的节点，目前会得到同样无声的结果，
 * 而它们需要在用户面前得到不同的说明。
 *
 * @param {unknown} raw
 * @returns {{ ok: true, node: Record<string, unknown> }
 *   | { ok: false, reason: 'shape' | 'missing-fields' | 'unsupported-type', name: string, type: string, detail?: string[] }}
 */
function normalizeClashNode(raw) {
  const describe = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? cleanName(raw.name || raw.type || '未命名节点').slice(0, 60) || '未命名节点'
    : '未命名节点';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'shape', name: describe, type: '' };
  }
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(raw));
  } catch {
    return { ok: false, reason: 'shape', name: describe, type: '' };
  }
  const type = String(clone.type || '').trim().toLowerCase();
  if (!SUPPORTED_TYPES.has(type)) {
    // type 为空是早一步的同类失败：内核同样会把它报告为
    // 不支持的类型，所以归到这里，而不是说成
    // 缺少字段。
    return { ok: false, reason: 'unsupported-type', name: describe, type };
  }
  const name = cleanName(clone.name || `${type} ${clone.server || ''}`);
  const missing = [];
  if (name === '') missing.push('name');
  for (const field of SUPPORTED_TYPES.get(type) ?? []) {
    // 看的是字段是否存在，而不是是否为空：内核把 trojan 或
    // hysteria2 节点上的 `password: ""` 当作可用的值，只报告
    // 它从未收到过的字段。拒绝空字符串会丢掉本来能用的节点。
    if (clone[field] === undefined || clone[field] === null) missing.push(field);
  }
  const node = { ...clone, name, type };
  if (needsEndpoint(type)) {
    const server = String(clone.server || '').trim();
    const port = Number(clone.port);
    if (server === '') missing.push('server');
    if (!validPort(port)) missing.push('port');
    node.server = server;
    node.port = port;
  }
  if (missing.length > 0) {
    return { ok: false, reason: 'missing-fields', name: describe, type, detail: missing };
  }
  return { ok: true, node };
}

function parseUriList(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && line.includes('://'));

  const nodes = [];
  const warnings = [];
  let unsupported = 0;
  let invalidEncryption = 0;
  for (const line of lines) {
    const node = parseProxyUri(line);
    if (node === null) {
      unsupported += 1;
      continue;
    }
    // parseVless 发现 encryption 形状不对时留下这个标记：参数被丢弃，节点
    // 本身保留，这里把它汇总成一条用户能看懂的说明再删掉标记。
    if (node.__invalidEncryption === true) {
      delete node.__invalidEncryption;
      invalidEncryption += 1;
    }
    nodes.push(node);
  }

  if (unsupported > 0) warnings.push(`${unsupported} 个节点使用了暂不支持的协议或参数，已跳过`);
  if (invalidEncryption > 0) {
    warnings.push(`${invalidEncryption} 个节点的 VLESS 加密参数无法识别，已忽略该参数（节点保留，可能无法连接）`);
  }
  if (nodes.length === 0) {
    throw new Error('无法识别内容格式：请使用 Clash YAML，或包含 ss/vmess/trojan/vless/hysteria2/tuic/socks5/http 节点的链接列表');
  }
  return finish(nodes, 'uri', warnings);
}

function parseProxyUri(line) {
  const scheme = line.slice(0, line.indexOf('://')).toLowerCase();
  try {
    switch (scheme) {
      case 'ss':
        return parseShadowsocks(line);
      case 'vmess':
        return parseVmess(line);
      case 'trojan':
        return parseTrojan(line);
      case 'vless':
        return parseVless(line);
      case 'hysteria2':
      case 'hy2':
        return parseHysteria2(line);
      case 'tuic':
        return parseTuic(line);
      case 'socks':
      case 'socks5':
      case 'socks5h':
        return parseSocks(line);
      case 'http':
      case 'https':
        return parseHttpProxy(line);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function parseShadowsocks(uri) {
  const hash = uri.indexOf('#');
  const name = hash === -1 ? '' : decodeFragment(uri.slice(hash + 1));
  let body = hash === -1 ? uri.slice(5) : uri.slice(5, hash);
  let query = '';
  const question = body.indexOf('?');
  if (question !== -1) {
    query = body.slice(question + 1);
    body = body.slice(0, question);
  }

  let method;
  let password;
  let host;
  let port;

  if (body.includes('@')) {
    const at = body.lastIndexOf('@');
    let userinfo = body.slice(0, at);
    const hostport = splitHostPort(body.slice(at + 1));
    if (hostport === null) return null;
    const decodedUserinfo = decodeBase64Text(userinfo);
    if (decodedUserinfo !== null && decodedUserinfo.includes(':')) userinfo = decodedUserinfo;
    else userinfo = decodeURIComponent(userinfo);
    const colon = userinfo.indexOf(':');
    if (colon === -1) return null;
    method = userinfo.slice(0, colon);
    password = userinfo.slice(colon + 1);
    host = hostport.host;
    port = hostport.port;
  } else {
    const decoded = decodeBase64Text(body);
    if (decoded === null) return null;
    const at = decoded.lastIndexOf('@');
    if (at === -1) return null;
    const credentials = decoded.slice(0, at);
    const hostport = splitHostPort(decoded.slice(at + 1));
    if (hostport === null) return null;
    const colon = credentials.indexOf(':');
    if (colon === -1) return null;
    method = credentials.slice(0, colon);
    password = credentials.slice(colon + 1);
    host = hostport.host;
    port = hostport.port;
  }

  password = decodeURIComponent(password);
  method = decodeURIComponent(method).trim();
  if (method === '' || password === '' || !validPort(port)) return null;

  const node = {
    name: cleanName(name || `ss ${host}:${port}`),
    type: 'ss',
    server: host,
    port,
    cipher: method,
    password,
    udp: true,
  };

  if (query !== '') {
    const plugin = ssPlugin(query);
    if (plugin === null) return null;
    Object.assign(node, plugin);
  }
  return node;
}

function ssPlugin(query) {
  const params = new URLSearchParams(query);
  const plugin = params.get('plugin');
  if (!plugin) return {};
  const parts = plugin.split(';');
  const kind = parts.shift();
  const options = {};
  for (const part of parts) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    options[part.slice(0, index)] = part.slice(index + 1);
  }
  if (kind === 'obfs-local' || kind === 'simple-obfs') {
    return {
      plugin: 'obfs',
      'plugin-opts': {
        mode: options.obfs || 'http',
        host: options['obfs-host'] || '',
      },
    };
  }
  if (kind === 'v2ray-plugin') {
    return {
      plugin: 'v2ray-plugin',
      'plugin-opts': {
        mode: options.mode || 'websocket',
        host: options.host || '',
        path: options.path || '/',
        tls: options.tls === 'true',
      },
    };
  }
  return null;
}

function parseVmess(uri) {
  const payload = decodeBase64Text(uri.slice(8));
  if (payload === null) return null;
  const json = JSON.parse(payload);
  if (json === null || typeof json !== 'object') return null;
  const server = String(json.add || '').trim();
  const port = Number(json.port);
  const uuid = String(json.id || '').trim();
  if (server === '' || uuid === '' || !validPort(port)) return null;

  const node = {
    name: cleanName(json.ps || `vmess ${server}:${port}`),
    type: 'vmess',
    server,
    port,
    uuid,
    alterId: Number(json.aid || 0) || 0,
    cipher: String(json.scy || 'auto') || 'auto',
    udp: true,
  };

  const network = String(json.net || 'tcp');
  node.network = network;
  if (network === 'ws') {
    node['ws-opts'] = {
      path: String(json.path || '/'),
      headers: json.host ? { Host: String(json.host) } : {},
    };
  } else if (network === 'grpc') {
    node['grpc-opts'] = { 'grpc-service-name': String(json.path || '') };
  }

  if (json.tls === 'tls' || json.tls === true) {
    node.tls = true;
    node.servername = String(json.sni || json.host || server);
    if (json.skip_cert_verify === true || json.verify_cert === false) node['skip-cert-verify'] = true;
  }
  return node;
}

function parseTrojan(uri) {
  const url = new URL(uri);
  const server = hostOf(url);
  const port = portOf(url, 443);
  const password = decodeURIComponent(url.username);
  if (server === '' || password === '' || !validPort(port)) return null;

  const query = url.searchParams;
  // 与 vless 保持一致：分享链接的 type 不保证小写。
  const network = (query.get('type') || 'tcp').toLowerCase();
  const node = {
    name: cleanName(decodeFragment(url.hash.slice(1)) || `trojan ${server}:${port}`),
    type: 'trojan',
    server,
    port,
    password,
    udp: true,
    network,
  };
  if (query.get('security') !== 'none') {
    node.tls = true;
    node.sni = query.get('sni') || query.get('peer') || server;
    if (query.get('allowInsecure') === '1' || query.get('insecure') === '1') node['skip-cert-verify'] = true;
  }
  if (network === 'ws') {
    node['ws-opts'] = {
      path: query.get('path') || '/',
      headers: query.get('host') ? { Host: query.get('host') } : {},
    };
  } else if (network === 'grpc') {
    node['grpc-opts'] = { 'grpc-service-name': query.get('serviceName') || '' };
  } else if (network === 'http' || network === 'h2') {
    // 注意：mihomo v1.19.33 的 trojan 只实现了 ws / grpc
    // （adapter/outbound/trojan.go），network: h2 会落回裸 TCP+TLS。这里保留
    // 字段只为不丢订阅信息，实际传输与 TCP 相同；真支持 h2 需要上游先加。
    node.network = 'h2';
    node['h2-opts'] = h2Options(query, server);
  }
  return node;
}

/** 分享链接里的 HTTP/2 选项：host 按逗号拆，IPv6 默认值补方括号。 */
function h2Options(query, server) {
  const hosts = String(query.get('host') ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  const defaultHost = isIP(server) === 6 ? `[${server}]` : server;
  return { host: hosts.length > 0 ? hosts : [defaultHost], path: query.get('path') || '/' };
}

function parseVless(uri) {
  const url = new URL(uri);
  const server = hostOf(url);
  const port = portOf(url, 443);
  const uuid = decodeURIComponent(url.username);
  if (server === '' || uuid === '' || !validPort(port)) return null;

  const query = url.searchParams;
  // 分享链接的取值不保证小写（部分面板导出 type=HTTP / headerType=HTTP）。
  // 原样比较会让节点静默退化成 TCP，所以先归一化再判断。
  const security = (query.get('security') || 'none').toLowerCase();
  const network = (query.get('type') || 'tcp').toLowerCase();
  const node = {
    name: cleanName(decodeFragment(url.hash.slice(1)) || `vless ${server}:${port}`),
    type: 'vless',
    server,
    port,
    uuid,
    udp: true,
    network,
  };
  if (query.get('flow')) node.flow = query.get('flow');
  // VLESS Encryption（Xray 25.9+）：密钥串对本插件不透明，但形状必须像内核
  // 认识的那种。形状不对的值写进配置会让内核拒绝整份 proxies 数组，一个坏
  // 节点拖垮全部节点，所以这里先校验，不合格就丢掉参数并留下标记。
  const encryption = query.get('encryption');
  if (typeof encryption === 'string' && encryption !== '' && encryption !== 'none') {
    const safe = sanitizeVlessEncryption(encryption);
    if (safe === undefined) node.__invalidEncryption = true;
    else node.encryption = safe;
  }
  if (security === 'tls' || security === 'reality') {
    node.tls = true;
    // host 可以是逗号分隔的多个值（h2 的 :authority 允许多值），但 SNI 只能是
    // 一个主机名；取第一个，整串塞进去会让证书校验必然失败。
    const hostHint = String(query.get('host') ?? '').split(',')[0].trim();
    node.servername = query.get('sni') || hostHint || server;
    if (query.get('fp')) node['client-fingerprint'] = query.get('fp');
    if (query.get('allowInsecure') === '1' || query.get('insecure') === '1') node['skip-cert-verify'] = true;
  }
  if (security === 'reality') {
    const publicKey = query.get('pbk');
    const shortId = query.get('sid');
    if (publicKey) node['reality-opts'] = { 'public-key': publicKey, ...(shortId ? { 'short-id': shortId } : {}) };
  }
  if (network === 'ws') {
    node['ws-opts'] = {
      path: query.get('path') || '/',
      headers: query.get('host') ? { Host: query.get('host') } : {},
    };
  } else if (network === 'grpc') {
    node['grpc-opts'] = { 'grpc-service-name': query.get('serviceName') || '' };
  } else if (network === 'http' || network === 'h2') {
    // 分享链接里 `type=http` 指的是 **HTTP/2 传输**（streamSettings.network=http），
    // 内核里对应 `network: h2` + `h2-opts`。把它当成 TCP 上的 HTTP 伪装会让
    // 内核发 HTTP/1.1 请求行，h2 服务端直接断开。
    node.network = 'h2';
    node['h2-opts'] = h2Options(query, server);
  } else if (network === 'tcp' && (query.get('headerType') || '').toLowerCase() === 'http') {
    // Xray 的 `headerType=http`（TCP 上的 HTTP 伪装）才是内核的 `network: http`。
    // 伪装头本身服务器不校验，但模拟成浏览器的请求能让中间设备少看一眼。
    node.network = 'http';
    // 和 h2 分支保持一致：host 可以是用逗号分隔的多个值，整串塞进 Host 头会变成
    // 一个不存在的主机名。
    const obfsHosts = String(query.get('host') ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    node['http-opts'] = {
      method: 'GET',
      path: [query.get('path') || '/'],
      headers: { Host: obfsHosts.length > 0 ? obfsHosts : ['www.bing.com'] },
    };
  }
  return node;
}

function parseHysteria2(uri) {
  const url = new URL(uri);
  const server = hostOf(url);
  const port = portOf(url, 443);
  const password = decodeURIComponent(url.username) || decodeURIComponent(url.password);
  if (server === '' || password === '' || !validPort(port)) return null;

  const query = url.searchParams;
  const node = {
    name: cleanName(decodeFragment(url.hash.slice(1)) || `hysteria2 ${server}:${port}`),
    type: 'hysteria2',
    server,
    port,
    password,
    udp: true,
  };
  if (query.get('sni')) node.sni = query.get('sni');
  if (query.get('insecure') === '1' || query.get('allowInsecure') === '1') node['skip-cert-verify'] = true;
  if (query.get('obfs')) {
    node.obfs = query.get('obfs');
    if (query.get('obfs-password')) node['obfs-password'] = query.get('obfs-password');
  }
  if (query.get('up')) node.up = query.get('up');
  if (query.get('down')) node.down = query.get('down');
  return node;
}

function parseTuic(uri) {
  const url = new URL(uri);
  const server = hostOf(url);
  const port = portOf(url, 443);
  const uuid = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (server === '' || uuid === '' || password === '' || !validPort(port)) return null;

  const query = url.searchParams;
  const node = {
    name: cleanName(decodeFragment(url.hash.slice(1)) || `tuic ${server}:${port}`),
    type: 'tuic',
    server,
    port,
    uuid,
    password,
    udp: true,
  };
  if (query.get('sni')) node.sni = query.get('sni');
  if (query.get('alpn')) node.alpn = query.get('alpn').split(',').filter(Boolean);
  if (query.get('congestion_control')) node['congestion-controller'] = query.get('congestion_control');
  if (query.get('udp_relay_mode')) node['udp-relay-mode'] = query.get('udp_relay_mode');
  if (query.get('allowInsecure') === '1' || query.get('insecure') === '1') node['skip-cert-verify'] = true;
  return node;
}

function parseSocks(uri) {
  const url = new URL(uri);
  const server = hostOf(url);
  const port = portOf(url, 1080);
  if (server === '' || !validPort(port)) return null;
  const node = {
    name: cleanName(decodeFragment(url.hash.slice(1)) || `socks5 ${server}:${port}`),
    type: 'socks5',
    server,
    port,
    udp: true,
  };
  if (url.username) node.username = decodeURIComponent(url.username);
  if (url.password) node.password = decodeURIComponent(url.password);
  if (url.protocol === 'socks5h:') node['remote-dns-resolve'] = true;
  return node;
}

function parseHttpProxy(uri) {
  const url = new URL(uri);
  const server = hostOf(url);
  const port = portOf(url, url.protocol === 'https:' ? 443 : 80);
  if (server === '' || !validPort(port)) return null;
  const node = {
    name: cleanName(decodeFragment(url.hash.slice(1)) || `${url.protocol.slice(0, -1)} ${server}:${port}`),
    type: 'http',
    server,
    port,
  };
  if (url.username) node.username = decodeURIComponent(url.username);
  if (url.password) node.password = decodeURIComponent(url.password);
  if (url.protocol === 'https:') node.tls = true;
  return node;
}

/**
 * 只保留"给本订阅自己的节点 server 起别名"的映射。
 *
 * hosts 在内核里的优先级高于 DNS，且作用于整条出站链路。订阅方原本需要它
 * 来把伪域名解析到 CDN —— 这个用途天然要求 key 就是某个节点的 server。
 * 一旦允许任意 key，订阅就能把 api.deepseek.com 钉到自己的 IP，
 * 而 TLS 证书校验只能保证"连上了真域名"，挡不住"被定向到别处"。
 */
function restrictHosts(hosts, nodes) {
  const servers = new Set();
  for (const node of nodes) {
    if (typeof node.server === 'string' && node.server !== '') servers.add(node.server);
  }
  const out = {};
  let dropped = 0;
  for (const [key, target] of Object.entries(hosts)) {
    if (!servers.has(key)) {
      dropped += 1;
      continue;
    }
    // 控制字符会让这一行在 YAML 里变成别的东西。
    if (/\p{Cc}/u.test(target)) {
      dropped += 1;
      continue;
    }
    const isAddress = isIP(target) !== 0;
    const isHostname = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(target);
    if (!isAddress && !isHostname) {
      dropped += 1;
      continue;
    }
    out[key] = target;
  }
  return { hosts: out, dropped };
}

function finish(nodes, format, warnings, hosts = {}) {
  const normalized = [];
  const used = new Set();
  for (const node of nodes) {
    if (normalized.length >= MAX_NODES) {
      warnings.push(`节点数量超过 ${MAX_NODES}，仅保留前 ${MAX_NODES} 个`);
      break;
    }
    const base = cleanName(node.name) || `${node.type} ${node.server}:${node.port}`;
    let name = base;
    let index = 2;
    while (used.has(name)) name = `${base} (${index++})`;
    used.add(name);
    // 标记禁用了证书校验的节点，供前端提示中间人风险。
    // YAML 里写 "true"（带引号）或 yes 时解析出来不是布尔。安全判定不能
    // 依赖"刚好是严格的布尔 true"，否则这条策略可以被订阅方绕开。
    const raw = node['skip-cert-verify'];
    const insecure = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'yes';
    if (insecure) node['skip-cert-verify'] = true;
    normalized.push({ ...node, name, insecure });
  }
  const insecureCount = normalized.filter((node) => node.insecure === true).length;
  if (insecureCount > 0) {
    warnings.push(`${insecureCount} 个节点禁用了证书校验（skip-cert-verify），存在中间人风险`);
  }
  const restricted = restrictHosts(hosts, normalized);
  if (restricted.dropped > 0) {
    warnings.push(`已忽略 ${restricted.dropped} 条指向与节点无关域名的 hosts 映射`);
  }
  return { nodes: normalized, format, warnings, hosts: restricted.hosts };
}

function decodeBase64Text(input) {
  let value = input.trim();
  if (value.startsWith('data:')) {
    const comma = value.indexOf(',');
    if (comma === -1) return null;
    value = value.slice(comma + 1);
  }
  value = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  while (value.length % 4 !== 0) value += '=';
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    if (hasControlChars(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function splitHostPort(value) {
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1) return null;
    const host = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (!rest.startsWith(':')) return null;
    return { host, port: Number(rest.slice(1)) };
  }
  const colon = value.lastIndexOf(':');
  if (colon === -1) return null;
  return { host: value.slice(0, colon), port: Number(value.slice(colon + 1)) };
}

function hostOf(url) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function portOf(url, fallback) {
  return url.port === '' ? fallback : Number(url.port);
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function cleanName(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, 80);
}

function decodeFragment(value) {
  if (value === '') return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
