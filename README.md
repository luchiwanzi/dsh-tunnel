# DSH Tunnel · 外网连接

**为 DeepSeek Harness 提供一条可控的出站网络：让模型请求、联网工具和 MCP 走你选的代理节点，并让国内流量保持直连。**

[![npm](https://img.shields.io/npm/v/@wanziya/dsh-tunnel?label=npm&color=blue)](https://www.npmjs.com/package/@wanziya/dsh-tunnel) [![CI](https://github.com/luchiwanzi/dsh-tunnel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/luchiwanzi/dsh-tunnel/actions/workflows/ci.yml) ![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

您的 [**Star ⭐ ↗**](https://github.com/luchiwanzi/dsh-tunnel) 就是我更新的动力，球球了，这对我很重要！如有问题，欢迎去 [**提 Issue ↗**](https://github.com/luchiwanzi/dsh-tunnel/issues/new)，**您来许愿，我来实现！**

**语言 / Language:** 简体中文 · [English](README.en.md)

[Releases](https://github.com/luchiwanzi/dsh-tunnel/releases) · [npm](https://www.npmjs.com/package/@wanziya/dsh-tunnel) · [Issues](https://github.com/luchiwanzi/dsh-tunnel/issues)

模型请求由 **DSH 进程** 发出，不是由浏览器发出。所以「页面能打开」不代表模型接口能连上，「浏览器能访问国外网站」也不代表 DSH 能访问——尤其在国内云服务器上部署时，出站受限是常态。插件把这件事放进 DSH 的设置页：不用改系统代理、不动路由表，也不需要给整台机器套全局代理。

桌面版和云服务器部署都适用。典型流程是 **导入订阅或粘贴 YAML → 选择节点 → 连接 → 测试出口 IP**。

## 解决什么问题？

| 常见痛点 | 本插件提供的能力 |
|---|---|
| DSH 已部署成功，但调用 OpenAI、Anthropic 等国外模型接口时连接失败或超时 | 为 DSH 模型请求配置代理出口，解决网络可达性问题。 |
| 本地电脑能访问国外服务，但服务器上的 DSH 仍然无法连接 | 代理作用于 DSH 进程本身，而不是只作用于浏览器。 |
| 不想修改整台机器的网络配置，影响其他应用 | 仅为 DSH 及其后续启动的子进程提供代理，不修改系统代理、防火墙或路由表。 |
| 连订阅地址都无法访问，无法拉取节点 | 支持直接粘贴 Clash / mihomo YAML 或节点列表，在本地解析。 |
| 模型可用，但联网搜索、网页抓取等工具仍受网络限制 | 通过 DSH 进程级代理策略覆盖 `web_search` / `web_fetch`、MCP 等支持该策略的请求。 |
| 全局代理后国内服务也绕道境外，变慢甚至失败 | 国内直连分流：国内流量不经过节点，只有其余流量走代理；覆盖不全时可用直连名单补充。 |

> **能力边界：本插件解决的是网络连接问题，不提供模型账号、API Key、订阅额度或代理节点。** 需要自行准备可用节点和相应模型凭据；实际可用性取决于节点质量、服务商支持地区、账号权限及服务条款，不能保证所有国外模型均可使用。
>
> 本插件不是系统级代理或 TUN 工具，不修改系统网络配置，也不会自动代理你本地浏览器中的登录授权页面。请遵守所在地适用法律及相关服务条款。

## 包含的组件

共 1 个 · 1 运行中

| 组件 | 说明 | 状态 |
|---|---|---|
| `dsh-tunnel` | 外网连接插件本体：订阅解析、节点管理、本地 mihomo 内核编排与进程级代理注入 | ● 运行中 |
| `mihomo`（内置内核） | [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) v1.19.33，按平台从 npm 包分发，启动前做 SHA256 字节级校验 | ● 随插件启动 |

## 安装

> **升级到 DSH 0.3 后必读**
>
> 请重新录入一次订阅再连接：打开 **设置 → 外网连接**，在「订阅」中粘贴 **Clash / mihomo 订阅链接** 或 **Base64 节点列表**，也可以点「粘贴 YAML」粘贴完整配置，然后点 **保存并解析**，确认节点出现后再点 **连接**。
>
> DSH 0.3 更换了插件宿主；旧版设置页里的订阅/节点可能不会被新宿主直接读入，重新录入一次可以避免连接时提示未配置订阅或节点为空。详细步骤见下方「从 DSH 0.2 升级到 DSH 0.3」。

### 方式一：官方插件市场（最简单）

在目标 DSH 应用的 **设置 → 插件市场**（或 **插件管理 → 添加插件**）里搜索并安装：

```text
@wanziya/dsh-tunnel
```

在「添加插件」输入框直接输入上面的 npm 包名即可，来源保持 **npm 官方源**。

安装后刷新 DSH 页面，在 **设置 → 外网连接** 中使用。若未出现，重启 DSH。

### 方式二：命令行安装

**从 npm 安装（推荐，版本可控）**

```bash
dsh plugin --profile <profile> add @wanziya/dsh-tunnel
```

**从 GitHub 安装（跟随 main 分支，始终最新）**

需要已安装 Git：

```bash
dsh plugin --profile <profile> add 'git+https://github.com/luchiwanzi/dsh-tunnel.git'
```

`<profile>` 换成你实际使用的 profile 名：桌面版默认是 `desktop`，命令行版默认是 `web`。不确定的话看 `~/.dsh/profiles/` 下的目录名。

> 两种来源的区别：npm 包的 `latest` 只在你发布新版本时推进，版本可锁定、可回滚；GitHub 方式取 main 分支最新提交，推送即生效，适合跟踪开发进度。两者内容在发版后一致。

### 卸载

```bash
dsh plugin --profile <profile> remove @wanziya/dsh-tunnel
```

从 GitHub 方式安装的，卸载时用：

```bash
dsh plugin --profile <profile> remove dsh-tunnel
```

卸载前建议先断开连接；需要保留订阅配置时，请提前妥善备份运行数据。

### 从 DSH 0.2 升级到 DSH 0.3

DSH 0.3 更换了插件宿主与设置页加载方式。升级后即使旧版已经保存过订阅，也请**重新录入一次再连接**：

1. 打开 **设置 → 外网连接**；
2. 在「订阅」输入框重新粘贴 **Clash / mihomo 订阅链接**，或 **Base64 节点列表**；也可以点「粘贴 YAML」直接粘贴完整配置；
3. 点 **保存并解析**，确认节点列表出现；
4. 选择节点后点 **连接**。

这样可确保 DSH 0.3 当前 profile 读取到的订阅、节点与内核配置一致。若设置页已经显示节点且能正常连接，则无需重复操作。本版本已在 **DSH 0.3.0-rc.1** 上验证。

## 主要功能

- **订阅导入**：支持 Clash / mihomo YAML 订阅、Base64 编码或明文节点链接列表，以及 v2rayN 的单节点链接（`vless://`、`vmess://`、`ss://`、`trojan://` 等）。
- **节点切换**：在设置页面选择节点、连接或断开代理。
- **出口测试**：检查当前公网出口 IP。
- **连接后出口自检**：连接成功后在后台走代理请求一次出口 IP（与「测试出口」同一条检测路径）。失败时状态行与徽标会从「已连接」降级为「出口异常」并给出可执行原因（节点不可达 / IPv6 未启用 / 检测服务被拦），**但不会把已经建立的连接判为失败**；结果只存在内存里，不写入 `state.json`。这样即使开着自动连接、用户不在设置页，也不会出现「显示已连接、实际什么都打不开」而无处可查的情况。
- **DSH 范围代理**：连接后应用 DSH 进程级 HTTP 代理策略，供模型请求、`web_search` / `web_fetch`、MCP 和后续启动的子进程使用。
- **本地监听**：HTTP/SOCKS 混合代理仅绑定 `127.0.0.1` 的随机端口，管理接口复用现有 DSH Web 服务。
- **纯 IPv6 节点支持**：连接前自动解析各代理服务器域名，将「仅解析出 IPv6 地址」的节点钉进 `hosts`，使只有 AAAA 记录的纯 IPv6 节点也能连接；有 IPv4 答案或解析失败的节点保持原有解析路径，不影响连接。
- **IPv6 开关（默认关闭）**：节点 `server` 是 IPv6 字面量（如 `[2001:db8::1]`）时，内核在 `ipv6: false` 下会拒绝拨号。这类节点需要在设置页打开「启用 IPv6」。注意它是全局开关：打开后普通域名的 AAAA 解析也会启用，只有网络能正常访问 IPv6 时才应开启。
- **国内直连分流**：`GEOSITE,cn` 与 `GEOIP,CN` 命中的流量直连，其余流量才走所选节点。规则数据库（`GeoSite.dat` / `GeoIP.dat`，约 27 MB）在首次连接时自动下载并校验 SHA256；也可用 `DSH_TUNNEL_GEODATA_DIR` 指定本地目录离线提供。数据库不可用时回退为全局代理，并在设置页明确提示。
- **直连名单**：国内分流覆盖不全时，可在设置页手动补充需要直连的域名、IP 或网段。
- **自动连接（1.1.7 新增）**：设置页「测试出口」下方的 **自动连接** 开关（默认关闭）。开启后每次打开 DSH 都会用当前节点自动连接。开关只由你手动控制——手动连接或断开都不会改变它。
- **智能体工具**：提供 `tunnel_connection`，支持查询状态、导入订阅、连接、断开、切换节点和测试出口。

## 使用方法

1. 打开侧边栏底部的 **设置 → 外网连接**。
2. 粘贴订阅地址，点击 **保存并解析**。
3. 选择一个节点，点击 **连接**。连接成功后会自动做一次出口自检，异常会显示在同一个状态区。
4. 点击 **测试出口**，检查公网 IP。
5. 不再需要代理时点击 **断开**，恢复直接连接，并移除后续子进程的代理环境配置。
6. 需要每次打开 DSH 都自动连接，就勾选 **测试出口** 下方的 **自动连接**（默认关闭，只由你手动控制）。

在其他 DSH 安装本插件后，需要重新填写订阅；仓库不包含个人订阅、节点凭据或运行配置。

### 国内直连分流与直连名单

连接后默认启用国内直连：`GEOSITE,cn` 与 `GEOIP,CN` 命中的流量不经过节点，其余流量仍走所选节点。访问国内服务不绕路、也不消耗订阅流量。

首次连接会下载规则数据库 `GeoSite.dat` 与 `GeoIP.dat`（约 27 MB，多个镜像依次尝试，SHA256 校验），之后命中缓存。下载失败时自动关闭分流、回退为全局代理，连接不受影响——**此时设置页会给出明确提示**，不会静默降级。

数据库按**固定 commit** 寻址（而非 `release` 这类滚动标签），三个镜像返回同一份字节，因此 SHA256 校验是精确的。代价是数据库不会自动跟上游更新；需要更新时由维护者同时改动 `lib/mihomo.js` 里的三处：

```js
const GEODATA_COMMIT = '3914c5cf…';   // 新的 commit
const GEODATA_SHA256 = {
  'GeoSite.dat': '…',                 // 该 commit 实测的 SHA256
  'GeoIP.dat': '…',
};
```

**离线 / 内网部署**：设置环境变量 `DSH_TUNNEL_GEODATA_DIR` 指向一个目录，并把 `GeoSite.dat`、`GeoIP.dat` 放进去，插件就不再下载、也不做 SHA256 校验，直接使用这两个文件（文件由你自行负责其来源与时效）。缺文件时会明确报告缺哪一个。

```powershell
$env:DSH_TUNNEL_GEODATA_DIR = "D:\my-geodata"   # 启动 DSH 前设置
```

`GEOSITE,cn` 覆盖不全时，可在 **设置 → 外网连接 → 直连名单** 手动补充。支持三种写法：

| 写法 | 例子 | 作用 |
|---|---|---|
| 域名后缀 | `example.com` | 该域名及其子域直连 |
| IP 地址 | `192.168.1.5`、`2001:db8::1` | 该地址直连 |
| 网段 | `10.20.30.0/24` | 该网段直连 |

改动前需先断开连接（已连接时内核仍按旧配置运行），改动在下次连接时生效。

部署方也可以通过插件配置预置固定的直连名单，与界面条目合并（配置在前，不会被界面覆盖）：

```yaml
# cordis.patch.yml 或 profile 配置
- id: dsh-tunnel
  name: '@wanziya/dsh-tunnel'
  config:
    directHosts:
      - example.com
      - 10.20.30.0/24
```

### 自动连接

设置页 **测试出口** 下方有一个 **自动连接** 开关，**默认关闭**：

| 开关 | 下次打开 DSH 时 |
|---|---|
| 勾选 | 自动连接（沿用当前选中的节点） |
| 取消 | 不自动连接，启动后为未连接状态 |

几个刻意为之的细节：

- **只由你手动控制**：手动点 **连接** 不会替你勾上，点 **断开** 也不会替你取消。否则你分不清这个开关是谁打开的，也没法用「不勾选」表达「这次手动连、下次别连」。
- **失败不会关掉开关**：自动连接失败（例如开机时网络还没就绪）只会在状态页留下一条错误，不会把开关改成关闭——否则一次失败就再也等不到下次重连。下次启动仍会重试。
- **没有可用节点就不连**：订阅为空或被安全策略全部隐藏时，启动阶段直接跳过，不会弹一条「请先填写订阅」。
- **升级安全**：1.1.6 及更早版本的 `state.json` 没有这个字段，读不到时一律按**关闭**处理，升级后打开 DSH 不会突然被连上代理。
- **不影响当前连接**：开关只决定「下次启动连不连」，切换它不会断开或建立当前连接。

自动连接与手动点击走同一条串行队列，不会同时拉起两个内核；启动时延后约 1 秒再连，给宿主注册服务留出时间。

### 直接粘贴配置（无需访问订阅地址）

如果当前网络无法访问订阅地址，可切换到 **粘贴 YAML**，粘贴完整 Clash / mihomo 配置，然后点击 **导入配置**。也支持 Base64 编码或明文节点链接列表，以及 v2rayN 的单节点链接（`vless://`、`vmess://`、`ss://`、`trojan://` 等）。

- 导入前需先断开连接；配置内容最大为 6 MB。
- 配置在 DSH 服务端本地解析，不向订阅地址发起请求，并保留节点与 `hosts` 映射。
- 导入成功后清空输入框和原订阅地址，后续连接使用保存的节点；更新时需要重新导入或填写订阅地址。
- 没有订阅地址的已导入配置也可以通过 **删除** 清除。
- 智能体可通过 `tunnel_connection` 的 `import` 操作及 `content` 参数执行相同导入；含密码或令牌的配置不要直接粘贴到聊天中，建议使用设置页面。

### 支持的订阅格式

- 包含内联 `proxies` 列表的 Clash / Clash.Meta / mihomo YAML 文档。
- Base64 编码或明文 URI 列表，支持 `ss`、`vmess`、`trojan`、`vless`（含 Reality）、`hysteria2`、`tuic`、`socks5` 和 `http` 节点。
- v2rayN 的单节点链接（`vless://`、`vmess://`、`ss://`、`trojan://` 等），可直接粘贴到订阅框或「粘贴 YAML」中，在本地解析。

插件不沿用订阅中的代理组和分流规则，而是创建一个固定的 `select` 代理组。默认启用国内直连分流：`GEOSITE,cn` 与 `GEOIP,CN` 命中的流量直连，其余流量才走所选节点。本地、回环和 RFC1918 私有地址始终直连。规则数据库缺失时会自动回退为全局代理。

订阅中的 Clash `hosts` 映射会保留，以兼容在节点 `server` 中使用特殊域名、再通过 `hosts` 映射到真实 CDN 地址的订阅。连接时插件会额外解析每个代理服务器：对「只返回 IPv6 地址」的纯 IPv6 节点自动固定 AAAA 地址，避免这类节点的域名解析不到地址；解析失败会静默降级，绝不阻断连接。

## 数据与安全

运行数据保存在用户目录下的 `~/.dsh/tunnel/` 中（可通过 `DSH_TUNNEL_DATA_DIR` 环境变量覆盖到自定义位置）：

| 相对路径 | 用途 |
|---|---|
| `~/.dsh/tunnel/state.json` | 订阅地址、解析后的节点、所选节点、配额信息及自动连接开关。 |
| `~/.dsh/tunnel/config.yaml` | 连接时生成的 mihomo 配置；卸载、重载、清空订阅、断开及失败连接都会清理它。 |
| `~/.dsh/tunnel/GeoSite.dat` | 国内域名路由数据库。首次连接自动下载并校验 SHA256；设置了 `DSH_TUNNEL_GEODATA_DIR` 时改从该目录读取。 |
| `~/.dsh/tunnel/GeoIP.dat` | IP 归属数据库。同上。 |
| `~/.dsh/tunnel/mihomo` | 打包内核不可用时下载的备用内核。 |

Linux/macOS 下 `state.json`、`config.yaml` 权限为 `0600`、数据目录为 `0700`；Windows 无 Unix 权限位，安全性依赖用户目录 ACL（默认仅本人可读写）。移除订阅会删除保存的订阅状态。

**请把 `DSH_TUNNEL_DATA_DIR`（以及默认的 `~/.dsh/tunnel/`）视为本插件独占的数据目录。** 启动/重载、清空或删除订阅、断开以及失败的连接都会删除其中固定路径的 `config.yaml`（包括你手动放置的同名文件），因为它可能含节点凭据或旧 API secret。清理只针对这个固定文件，不递归、不按通配符删除，不会动 `state.json`、GeoSite/GeoIP 或内核文件。不要把该目录指向共享目录或其他程序的数据目录；也不需要手工放置 `config.yaml`，配置由插件生成。

升级自 1.1.4 及更早版本时，旧的 `.data/state.json` 会在首次启动时自动复制到新目录（保留原件，可手动删除）。

**这些数据可能包含订阅令牌和节点密码，请勿公开或提交到 Git。** 仓库已通过 `.gitignore` 排除依赖目录和环境变量文件。卸载后若仍有残留数据，可在确认不再需要后手动删除；不要依赖卸载保留数据。

### 安全加固

- **订阅地址防护（防 SSRF）**：通过链接导入订阅时，插件会拒绝指向回环、私有、链路本地、保留及云元数据地址的 URL，并在解析域名后逐条校验，防止 DNS 重绑定；重定向会逐跳校验，禁止跳转到内网地址。
- **内核校验**：所有平台的内核在启动前都会做 SHA256 字节级校验（固定版本 v1.19.33），不匹配即拒绝启动。校验按「文件来源」分工：Linux 的下载回退路径校验压缩包（`CORE_SHA256`），落盘后的裸二进制查 `DOWNLOADED_CORE_SHA256`，npm 平台包查 `PACKAGED_CORE_SHA256`。非 Linux 平台的缓存内核查不到 `DOWNLOADED_CORE_SHA256` 时会回落到 `PACKAGED_CORE_SHA256`（它们那份二进制只可能是 npm 包的副本）。Linux 下载分支在**落盘前**还会用 `DOWNLOADED_CORE_SHA256` 校验解压出的裸二进制——只钉压缩包不够，否则两张表一旦不同步，就会出现「下载成功→下次连接校验失败→删掉重下→又失败」的循环。
- **校验状态可见**：设置页会区分「已通过校验」「校验失败」「使用自定义内核（未校验）」三种状态，不再只凭「文件存在」就显示内核已就绪。
- **订阅 URL 脱敏**：返回给前端的状态不会暴露订阅链接中的令牌/密码（内嵌凭据会以 `***` 替换）。
- **证书校验提示**：订阅中声明禁用证书校验（`skip-cert-verify` / `allowInsecure`）的节点会在节点列表中标记 `!` 徽标，提示存在中间人风险。
- **默认隐藏不安全节点**：默认情况下会隐藏 `skip-cert-verify` 节点（关闭证书校验，存在中间人嗅探风险），节点仍保留在订阅里、只是不参与连接。如需使用，可在设置页开启「允许不安全节点」开关，开关可逆、无需重新导入；修改前需先断开连接。

## 内核与平台

插件通过 [`@pkgship/mihomo`](https://www.npmjs.com/package/@pkgship/mihomo) 使用版本为 `1.19.33` 的 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) 内核。内核按平台分发为独立的 npm 包，安装时由 `@pkgship/mihomo` 自动选择对应的可选依赖：

插件运行在 DSH 宿主内，不单独声明 Node 版本，以所使用的 DSH 的 `engines` 为准（例如 DSH 0.3.0-rc.3 要求 Node.js `^24.22.3 || >=26.13.1`）。连接路径使用了 `AbortSignal.any` 与 `AbortSignal.timeout`；如果绕过 DSH 支持矩阵，在缺少 `AbortSignal.any` 的旧 Node 上加载（如 18.17 之前或 20.0–20.2），连接会失败并提示 `AbortSignal.any is not a function`。请使用 DSH 支持的 Node 版本。

| 平台 | 内核包 |
|---|---|
| Linux x64 / arm64 | `@pkgship/mihomo-linux-amd64` / `-arm64` |
| Windows x64 / arm64 | `@pkgship/mihomo-windows-amd64` / `-arm64` |
| macOS x64 / arm64 | `@pkgship/mihomo-darwin-amd64` / `-arm64` |
| Android arm64 | `@pkgship/mihomo-android-arm64` |

以上平台都不需要单独下载内核。只有当对应平台包不可用时，插件才会退回「从 GitHub 下载 Linux 内核」这条路径（仅 Linux，含 SHA256 校验）。

> **从 1.1.4 升级上来时**：旧版本可能把内核留在 `~/.dsh/tunnel/mihomo`，若它与当前 pin 不符，首次连接会提示校验失败。按错误信息里给的路径删掉该文件再点连接，插件会重新下载一份正确的内核。

也可以用环境变量或插件配置指定自己准备的 mihomo（配置项 `corePath` 优先，环境变量兜底）：

```bash
export DSH_TUNNEL_CORE_PATH=/absolute/path/to/mihomo
```

请在启动 DSH 前设置该变量。自定义内核会跳过 pin 校验（由你自己对这份二进制负责），但路径必须真实存在，否则连接时会明确报错。使用自定义内核时，设置页会标注「插件未校验其字节」，不会显示成已通过校验。

> **信任边界说明**：各平台的二进制都由对应的 npm 包（`@pkgship/mihomo-*`）提供，插件在启动前会对二进制做 SHA256 字节级校验（pin 值取自官方 GitHub release 对应 asset 解压后的二进制，逐字节核对一致后填入）。校验失败会拒绝启动，并提示用 `DSH_TUNNEL_CORE_PATH` 指定可信内核兜底。
>
> **pin 的边界**：pin 值写在源码里，能同时改二进制和 pin 的人自然能绕过它。这层校验防的是「npm 包内容被换、或缓存文件被篡改」这类改动单一环节的攻击，不是万能防护。
>
> 若对内核供应链有更高要求，可通过 `DSH_TUNNEL_CORE_PATH` 指定一个你自己校验过的 mihomo 可执行文件。

mihomo 使用 **GPL-3.0-or-later** 许可证，与本插件源码的 MIT 许可相互独立（详见下节）。

## 使用限制

- 代理范围仅限 DSH 进程树，不影响机器上的其他应用。
- 不提供 TUN、系统级 DNS 修改或系统代理切换。
- 通过链接导入订阅时，订阅地址必须能通过当前直连网络或 DSH 已配置的代理访问；无法访问时可改用 **粘贴 YAML** 直接导入。
- 如果所选节点无法访问 DSH 依赖的服务，连接期间对应请求会失败；断开代理可恢复直连。
- 国内直连分流依赖规则数据库。数据库不可用（下载失败且未配置 `DSH_TUNNEL_GEODATA_DIR`）时，本次连接自动回退为全局代理，设置页会明确提示，国内流量也会走节点。
- 数据库按固定 commit 打包，不会自动跟进上游更新；国内站点若有遗漏，用直连名单补充。
- 管理页面通过 React 插槽集成到现有 DSH Web 界面，不替换应用根节点、不使用 iframe，也不读取其他插件的 DOM。

## 许可证

本插件的源码采用 [MIT 许可证](LICENSE)。

```text
MIT License

Copyright (c) 2026 luchiwanzi
```

npm 包 `@wanziya/dsh-tunnel` 与本仓库同源同许可证，`package.json` 的 `license` 字段为 `MIT`。MIT 允许自由使用、修改、再分发与商用，唯一要求是保留上述版权声明与许可声明。

> 说明：MIT 仅适用于本仓库的插件源码。插件运行时依赖的 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) 内核采用 **GPL-3.0-or-later** 许可证，二者相互独立，本插件的 MIT 声明不会改变内核的许可证。

## 来源与致谢

本项目由 [DimonHo/dsh-vpn](https://github.com/DimonHo/dsh-vpn) 删改、重构并重新编译而来，在其基础上进行了安全加固（SSRF 防护、内核 SHA256 校验、订阅凭据脱敏、证书校验风险提示等）与工程修复。特此致谢原作者的贡献。

## 开发

安装依赖后，跑完整检查（语法、lint、单元测试）：

```bash
pnpm install
pnpm lint     # eslint.config.js
pnpm test     # test/ 下的 ip / resolve / subscription 三组用例
```

只做语法检查时：

```bash
node --check index.js
node --check client.js
node --check lib/subscription.js
node --check lib/mihomo.js
node --check lib/resolve.js
node --check lib/ip.js
```

CI（`.github/workflows/ci.yml`）跑的就是上面这套；提交前本地跑一遍即可。

### 发布到 npm

包名 `@wanziya/dsh-tunnel`，发布需要 npm 账号且 token 具有 `publish` 权限（并勾选 Bypass 2FA）：

```bash
pnpm publish --access public
```

发布后同步更新 `package.json` 的 `version`，并推回本仓库，保持 npm 与 GitHub 一致。

Host 端使用原生 ESM；Client 端采用延迟执行的 `window.__ModuleLoader__` 工厂，并仅从浏览器模块表导入 `react`。
