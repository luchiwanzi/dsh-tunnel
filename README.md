# DSH Tunnel · 外网连接

**为 DeepSeek Harness 提供进程级出站代理：遵循 DSH 代理策略的模型请求、联网工具和 MCP 走你选的节点；国内流量默认直连，其他应用不受影响。**

[![npm](https://img.shields.io/npm/v/@wanziya/dsh-tunnel?label=npm&color=blue)](https://www.npmjs.com/package/@wanziya/dsh-tunnel) [![CI](https://github.com/luchiwanzi/dsh-tunnel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/luchiwanzi/dsh-tunnel/actions/workflows/ci.yml) ![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6) ![最近一周](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.npmjs.org%2Fdownloads%2Fpoint%2Flast-week%2F%40wanziya%2Fdsh-tunnel&query=%24.downloads&label=%E6%9C%80%E8%BF%91%E4%B8%80%E5%91%A8&color=orange) ![总共下载](badges/total.svg) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**语言 / Language：** 简体中文 · [English](README.en.md)　｜　[Releases](https://github.com/luchiwanzi/dsh-tunnel/releases) · [npm](https://www.npmjs.com/package/@wanziya/dsh-tunnel) · [Issues](https://github.com/luchiwanzi/dsh-tunnel/issues) · 如果它帮到了你，欢迎 [点个 Star ⭐](https://github.com/luchiwanzi/dsh-tunnel)。

> 模型 API 和网页抓取由 **DSH 进程**发起，不是由你的浏览器发起。浏览器能访问某个网站，并不代表 DSH 的 `web_fetch` 也能访问；服务器上没有系统代理，也不代表你可以直接给 DSH 配一个节点。本插件把节点管理、分流和连通性检查放进 **设置 → 外网连接**，不需要给整台机器套代理。

---

## 解决什么问题？

| 你遇到的情况 | 插件怎么处理 |
|---|---|
| 想让 DSH 调用 OpenAI、Anthropic 等境外模型 API，或让 `web_fetch` 读取 **GitHub、Hugging Face** 等境外站点，但请求超时、连接失败 | 连接后让 DSH 的出站 HTTP(S) 请求走所选节点；能否访问仍取决于节点和服务本身。 |
| 电脑上的浏览器能打开，但服务器上的 DSH 打不开 | 代理作用于 **DSH 进程**，不依赖浏览器或系统代理；桌面版、命令行版和云服务器部署均可使用。 |
| 不想因为 DSH 改掉整台机器的网络配置 | 不修改系统代理、防火墙、路由表或 DNS，不创建 TUN 网卡；机器上的浏览器和其他应用保持原状。 |
| 连订阅地址都打不开，拿不到节点列表 | 可离线粘贴 Clash / mihomo YAML、Base64 或明文节点链接列表，以及 v2rayN 单节点链接，本地解析。 |
| 连接后国内网站绕道境外，慢、耗流量，或部分服务直接失败 | 国内规则命中的流量走 `DIRECT`；覆盖不全或个别服务不兼容时，用 **直连名单** 补充，不用改系统配置。 |
| 界面显示已连接，实际请求仍打不开 | 连接成功后自动测一次出口 IP；失败时降级显示「出口异常」并给出诊断，不把内核已启动当作网络一定可用。 |

**一句话理解：** 没有连接时，DSH 按原来的方式出网；连接后，未被直连规则放行的流量经本地 mihomo 和所选节点出网。需要直连的站点，是在已经连上之后把它排除出节点。

### 能力边界

- 本插件只解决**网络路径**，不提供模型账号、API Key、代理订阅、节点或流量。实际能否打开某个站点，还取决于节点地区、目标站点的访问策略、账号权限和服务条款。
- 这是 DSH 的**进程级 HTTP 代理**，不是 VPN、TUN 或系统代理。它不会自动代理本地浏览器，也不会接管任意外部程序、原始 TCP/UDP 或应用内自建网络栈；从 DSH 启动的子进程是否遵循代理环境取决于其启动方式，不能只看「插件已连接」。
- 对于遵循 DSH 代理策略的 HTTP(S) 请求，按设计覆盖模型请求、`web_fetch`、`web_search` 和 MCP；`web_fetch` 使用 DSH 的全局调度器。工具或 MCP 服务器自行启动的子进程能否继承，取决于其启动方式与网络栈，不能只看「插件已连接」。**`web_search` 也可能由搜索服务代取网页，而不是从本机直连目标站点。**
- 实际可用性受节点、目标站点策略、代理链和 DSH 版本影响；本仓库提供的是实现与安全边界，不保证绕过任何站点的地区限制。请遵守所在地适用法律及相关服务条款。

## 访问 GitHub 等网站：在哪里设置？

插件**没有**「开启 GitHub」「选择要代理的网站」这类开关。**连接成功后，默认走节点的流量已经包括 GitHub、Hugging Face 等未被国内直连规则命中的站点**；通常不需要额外添加 GitHub。GitHub 的仓库页、raw 文件、Git 和 API 是不同地址，要分别检查，不能用一个页面打开就认定全部连通。

| 目标 | 默认路径（已连接且分流生效） | 在哪里处理 |
|---|---|---|
| GitHub、Hugging Face 等境外网站 | 通常不命中 `GEOSITE,cn` / `GEOIP,CN`，由兜底规则 `MATCH` 送到所选节点 | 无需加名单；先检查节点和出口。若分流数据库缺失，本次连接会关闭国内分流，除本地、私有等内置直连外都走节点（见下文）。 |
| GitHub 上打不开的仓库、`raw.githubusercontent.com` 文件、`api.github.com` 请求 | 与普通 HTTPS 目标一样由 DSH 发起出网请求 | 在 DSH 中用 `web_fetch` 等工具访问；若改用插件自己的订阅下载、Git 安装命令或独立终端，需要另行确认它们是否继承了 DSH 的代理环境。 |
| 想让某个国内或混合站点始终直连，例如 `git.example.cn` | 插件把它写成 `DIRECT` 规则，让 mihomo 直接拨号，不经所选节点 | **设置 → 外网连接 → 直连名单**，或插件配置的 `directHosts`。 |
| 想让 WorkBuddy 等指定域名连 mihomo 都不经过 | 插件内置少量精确域名的 `NO_PROXY`，让 DSH 自己直连 | 默认已包含；设置页没有编辑入口，已有的 `NO_PROXY` 环境值会被追加保留。 |

**两个容易混淆的「直连」：** 直连名单里的 `DIRECT` 是**不经过所选节点**，请求仍会经过本地 mihomo；`NO_PROXY` 是连 mihomo 都不进入。`directHosts` 只接受域名、IP 或网段，不支持 `https://...`、URL 路径、通配符或正则。如果你手工把 GitHub 加进了直连名单，要先删掉该条目才会恢复走节点；内置规则没有 GitHub 专门条目，但 `GEOIP,CN` 仍会按解析到的 IP 归属判断。

### 三步使用

1. 打开 **设置 → 外网连接**。在 **订阅链接** 粘贴 Clash / mihomo 订阅地址（或 Base64 节点列表），点 **保存并解析**；订阅地址在当前网络拿不到时，改用 **粘贴 YAML**，导入 Clash / mihomo 配置、节点列表或 v2rayN 单节点链接。
2. 在 **节点** 中选择一个可用节点，点 **连接**。连接会生成并启动本地 mihomo；成功后会自动做一次出口自检，可再用 **测试出口** 主动检查。出口 IP 与你的本地 IP 不同，只说明检测路径经过了一个出口，不代表每个网站都可达。
3. 在 DSH 中验证实际目标，例如让工具用 `web_fetch` 请求 `https://api.github.com/repos/luchiwanzi/dsh-tunnel`；再按需要调整 **直连名单**。不再需要代理时点 **断开**，恢复连接前的直连状态。

- 首次连接通常还要准备约 **27 MB** 的规则数据库 `GeoSite.dat`、`GeoIP.dat`，请预留时间；之后复用缓存。内核随平台 npm 包提供，不需要单独下载（Linux 包不可用时才回退到 GitHub 下载）。
- 连接状态下订阅、直连名单、IPv6 和「允许不安全节点」等配置会被禁用；需要更改时先点 **断开**，保存后再连接。重载或重新导入订阅后，后续连接使用新节点。
- 出口自检依次尝试 `ifconfig.me`、`api.ipify.org`、`ipinfo.io`，最多每个 10 秒；它只检查出口，不逐个验证 GitHub、模型 API 或 MCP 服务器。自检失败只降级提示，不会自动断开连接。若节点握手正常而只有自检失败，可能是本机拦截了检测服务，应以实际目标的请求结果为准。

### 国内直连与直连名单

连接后默认启用两条国内直连规则 `GEOSITE,cn`、`GEOIP,CN`，并在它们之后应用你的直连名单，最后才是 `MATCH → 所选节点`。所以 **域名/IP 命中直连规则的走 `DIRECT`，未命中的（包括绝大多数境外站点）走节点**。数据库不可用时，本次连接仍会启动，但国内分流被关闭：**除本地、私有等内置直连外，其余流量都走节点**，设置页会明确提示；这不是 GitHub 访问失败或需要给 GitHub 加名单的证据。

首次下载数据库时，插件从 jsDelivr 和 GitHub 对应的固定 commit 拉取，多个源依次尝试，每个文件最多等待 180 秒；下载或已缓存文件都按内置 SHA256 校验。数据库不会自动更新，需要更新时由维护者同步修改 [`lib/mihomo.js`](lib/mihomo.js) 中的 `GEODATA_COMMIT` 与 `GEODATA_SHA256`。

**离线 / 内网部署：** 在启动 DSH 前设置 `DSH_TUNNEL_GEODATA_DIR`，把 `GeoSite.dat`、`GeoIP.dat` 放进该目录。插件只检查大小并把文件复制到数据目录，不检查其来源和摘要；文件来源与时效由部署方负责。`GeoSite.dat` 至少 1 MB，`GeoIP.dat` 也有相同下限。

```powershell
$env:DSH_TUNNEL_GEODATA_DIR = "D:\my-geodata"   # 在启动 DSH 的同一环境中设置
```

在设置页的 **直连名单** 输入一条并点 **添加**，保存后下次连接生效；删除条目同样需要先断开。界面与部署方配置的 `directHosts` 会合并，部署方条目在前。条目上限为 200 条（界面保存的名单），`/0` 网段会被拒绝。也可以把部署方名单写入当前 profile 的用户补丁层（例如 `~/.dsh/profiles/desktop/cordis.patch.yml`）；**不要修改已安装包中的 `cordis.patch.yml`，升级会覆盖它**。该层按条目整段替换 `config`，如已有同名条目的其它配置请一并保留：

```yaml
- id: dsh-tunnel
  name: '@wanziya/dsh-tunnel'
  config:
    directHosts:
      - git.example.cn
      - 10.20.30.0/24
```

## 安装与升级

### 方式一：在 DSH 界面「添加插件」（复制包名，不填终端命令）

打开 **设置 → 插件市场**（或 **插件管理 → 添加插件**），在 **包名或地址** 输入框只填下面这一行，然后确认安装：

```text
@wanziya/dsh-tunnel
```

「安装源」保持 **npm 官方源**。**不要**把 `dsh plugin --profile ... add ...` 粘贴到这个输入框，那是终端里的命令；整条命令在这里会被当作包名或地址校验，界面会报「无法识别这个包名或地址」。

如果改用 **GitHub 仓库地址**，输入框里应填仓库 URL，而不是终端用的 `git+https://...` 前缀：

```text
https://github.com/luchiwanzi/dsh-tunnel
```

仓库方式需能访问 GitHub；它跟踪 `main`，可能领先于 npm 已发布版本。界面安装完成后，打开 **设置 → 外网连接**；若入口未出现，刷新或重启 DSH。

### 方式二：在终端运行命令

把下面的命令粘贴到 **终端 / PowerShell**，**不要**放进上面的插件输入框。把 `<profile>` 换成实际 profile 名，桌面版通常为 `desktop`，命令行版通常为 `web`。下面以 `desktop` 为例：

```bash
# 推荐：在终端从 npm 安装已发布的包
dsh plugin --profile desktop add @wanziya/dsh-tunnel

# 或在终端从 GitHub main 分支安装，需已安装 Git
dsh plugin --profile desktop add 'git+https://github.com/luchiwanzi/dsh-tunnel.git'
```

上面的 `git+https://...` 是 **终端命令行** 写法，不是界面输入框的示例。npm 的 `latest` 只在发布新版本时推进；Git 安装跟随 `main`，**可能早于下一次 npm 发布**，而且拉取 GitHub 本身也需要网络。生产环境优先使用 npm 版本。命令由 DSH 转发给 profile 内的 pnpm。

**升级到 DSH 0.3：** 如设置页没有显示原来的节点，重新进入 **设置 → 外网连接**，粘贴订阅链接并点 **保存并解析**，或用 **粘贴 YAML** 重新导入，确认节点出现后选择并连接。DSH 0.3 的插件宿主与旧版不同，旧状态可能没有迁移过来；项目记录该插件已在 DSH 0.3.0-rc.1 验证。若已正常显示并能连接，不必重复导入。

**卸载：** 先断开，再运行下面对应来源的命令。订阅令牌和节点凭据保存在数据目录，卸载前请备份需要保留的配置；仓库本身不包含任何个人订阅或节点凭据。

```bash
dsh plugin --profile desktop remove @wanziya/dsh-tunnel
```

如果该命令提示找不到包，请查看 profile 的 `package.json` 中 `dependencies` 的实际键名，再用它执行 `remove`。

## 主要功能

- **导入与节点切换**：Clash / mihomo YAML（保留内联 `proxies`）、Base64 或明文节点链接列表、v2rayN 单节点链接。YAML 的 `proxies` 支持 `ss`、`ssr`、`vmess`、`vless`（含 Reality）、`trojan`、`hysteria`、`hysteria2`、`tuic`、`snell`、`socks5`、`http`、`wireguard`、`ssh`、`mieru`、`anytls` 等内核支持的类型；链接列表支持 `ss`、`vmess`、`vless`、`trojan`、`hysteria2`、`tuic`、`socks5`、`http` 等。不支持的条目会被跳过并给出提示，最多保留 500 个节点。
- **本地 mihomo 编排**：用生成的规则配置启动 mihomo v1.19.33，提供本地 HTTP/SOCKS 混合代理和仅回环的管理接口；不采用订阅自带的代理组和分流规则，只创建一个 `select` 组。
- **连接与诊断**：连接前用内核检查生成的配置；连接后做后台出口自检，可手动 **测试出口**；节点列表的 **测速全部** 是本地到节点的握手延迟，不等同于访问任意网站的速度。
- **国内直连与自定义直连**：默认 `GEOSITE,cn` / `GEOIP,CN`，另有自定义域名、IP、CIDR 直连名单。内置规则还会把 localhost、回环、私有网段和链路本地地址（`169.254.0.0/16`）放行直连，规则顺序见 [`buildConfig()`](lib/mihomo.js)。
- **纯 IPv6 节点与 IPv6 开关**：连接前把仅有 AAAA 解析结果的节点服务器钉入 `hosts`；字面量 IPv6 节点及普通域名的 AAAA 解析由 **启用 IPv6** 开关控制（默认关闭，全局生效）。
- **自动连接**：**测试出口** 下方的 **自动连接**，默认关闭；开启后下次打开 DSH 自动用当前节点连接。只由用户改开关，连接、断开、失败都不会改写它；启动后延迟约 1.2 秒再连接，无可用节点时跳过。
- **安全控制**：默认隐藏 `skip-cert-verify` / `allowInsecure` 节点，可手动允许；订阅凭据不原样回传前端；连接后不会修改系统网络。
- **不注册模型工具**：插件不向模型注册任何智能体工具，模型请求的 `tools` 列表不再包含该插件曾注册的工具及其定义；代理操作仍在设置页完成。

### 粘贴配置与自动连接

- **订阅链接** 接受 HTTP(S) 地址，也接受直接粘贴单节点 URI；远程订阅响应不超过 6 MB，拒绝 HTML 页面和 HTTPS 到 HTTP 的降级重定向。抓取订阅是**独立于 DSH 进程代理**的安全下载路径，不受 `directHosts` 或所选节点控制；当前网络访问不到订阅时，请用 **粘贴 YAML**。
- **粘贴 YAML** 可接受完整 Clash / mihomo YAML、Base64 或明文 URI 列表，以及 `vless://`、`vmess://`、`ss://`、`trojan://` 等单节点链接；内容同样不超过 6 MB。需先断开，导入成功后原始输入被清空，只保留解析出的节点与有限的 `hosts` 映射（仅保留指向节点 `server` 的映射）。导入配置后原订阅 URL 清空，更新时需要重新导入或填写订阅 URL；没有订阅 URL 的已导入配置也可用 **删除** 清除。
- **自动连接** 只决定下次启动是否连接，不改变当前连接。启动时没有节点或节点均被隐藏会跳过；失败不会关闭开关，下次启动仍会尝试。旧版本没有该字段的状态按关闭处理。与手动操作共用串行队列，不会同时启动两个内核。

## 数据与安全

运行数据默认在 `~/.dsh/tunnel/`，可在启动 DSH 前用 `DSH_TUNNEL_DATA_DIR` 指向自定义位置。下表以默认目录为基准：

| 路径 | 用途 |
|---|---|
| `state.json` | 订阅 URL、解析后的节点、所选节点、配额信息、`directHosts`、`ipv6`、`allowInsecure`、`autoConnect` 等。 |
| `config.yaml` | 连接时生成的 mihomo 配置，含节点凭据和本次内核 API secret。 |
| `GeoSite.dat`、`GeoIP.dat` | 直连规则数据库，默认首次连接下载；也可从 `DSH_TUNNEL_GEODATA_DIR` 提供。 |
| `mihomo` | Linux 回退下载的内核缓存（其他平台主要使用 npm 平台包）。 |

- **把这些目录当作本插件独占：** 启动/重载、断开、清空订阅、失败连接和卸载流程会删除数据目录内固定路径的 `config.yaml`，即使那是你手动放的同名文件。不会递归或按通配符清理，也不会动 `state.json`、规则数据库或内核文件。不要把 `DSH_TUNNEL_DATA_DIR` 指到共享目录或其他应用的数据目录。
- Linux/macOS 上数据目录尝试设为 `0700`、状态和配置为 `0600`；Windows 依赖用户目录 ACL。数据可能包含订阅令牌和节点密码，**不要提交到 Git、贴到 Issue 或发给不可信的日志工具**。从 1.1.4 及更早版本升级时，旧包内 `.data/` 的已存在数据会复制到新目录（不覆盖目标已有文件）。
- **订阅下载防 SSRF：** 链接导入会拒绝回环、私有、链路本地、云元数据等内网目标；解析后逐跳校验并直接连到刚校验过的 IP，防止 DNS 重绑定；重定向逐跳校验，限制跳数与环路，拒绝 HTTPS 降级到 HTTP。
- **内核来源校验：** 启动前校验 mihomo 可执行文件或 Linux 回退压缩包的固定 SHA256（版本 v1.19.33），不匹配拒绝启动。`corePath` 优先于 `DSH_TUNNEL_CORE_PATH`；两者都用于指定自定义内核，此时跳过内置 pin 校验并由使用者负责该二进制，设置页不会标成「已通过校验」。
- **凭据与证书：** 状态回传会遮蔽订阅 URL 的查询串、内嵌凭据、长路径段和部分子域令牌；前端不显示密码。证书校验关闭的节点默认隐藏，**允许不安全节点** 可恢复显示，存在中间人风险，修改需先断开。

### 内核与平台

内核是 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) v1.19.33，由 [`@pkgship/mihomo`](https://www.npmjs.com/package/@pkgship/mihomo) 及其平台可选依赖提供，覆盖 Linux、Windows、macOS 的 x64/arm64 与 Android arm64；Linux 包不可用时尝试从 GitHub 下载 Linux 内核（有 SHA256 校验）。插件不单独声明 Node 版本，以当前 DSH 的 `engines` 为准；连接路径使用 `AbortSignal.any` / `AbortSignal.timeout`，不要绕过 DSH 支持矩阵在旧 Node 上加载。1.1.4 及更早遗留的旧缓存内核若校验失败，按错误给出的路径移除后重连会重新获取正确内核。

```bash
# 自定义内核：路径必须真实存在，设置后重启 DSH
export DSH_TUNNEL_CORE_PATH=/absolute/path/to/mihomo
```

固定 pin 防的是缓存被篡改或包内容被单独替换，不能阻止能同时改源码和 pin 的人；高要求场景请提供自己校验过的内核。

## 排障

| 现象 | 优先检查 |
|---|---|
| `web_fetch` 打不开 GitHub，但浏览器能打开 | 确认 DSH 已连接且节点可用；先 **测试出口**，再在 DSH 内请求 `https://api.github.com/repos/luchiwanzi/dsh-tunnel` 或 `https://raw.githubusercontent.com/luchiwanzi/dsh-tunnel/main/README.md`。检查是否在直连名单误加了 GitHub 或它的父域；DSH 的进程代理不会自动覆盖浏览器或独立终端。 |
| 国内网站变慢，或国内服务连接失败 | 看设置页是否提示分流数据库缺失并回退为全局代理；有提示就补齐规则数据库或配置 `DSH_TUNNEL_GEODATA_DIR`，否则该次连接会关闭国内分流，国内流量也会走节点。个别服务仍失败可先断开，再把其精确域名加入直连名单测试。 |
| 显示「已连接，但出口不通 / 出口异常」 | 先读状态中的诊断：节点是否可达、是否需要 IPv6、出口检测服务是否被拦。出口自检只验证三个 IP 回显服务，不代表所有网站都通。 |
| 连接超时、启动慢 | 首次连接需下载约 27 MB 数据库，耗时取决于到镜像的网络；检查节点是否被地区限制，以及 **IPv6** 开关。私有、本地或内网目标会被直接拒绝。 |
| 订阅链接更新失败 | 链接导入不沿用所选节点；确认当前直连或已有的 DSH 代理能访问订阅地址。也可以改用 **粘贴 YAML**；链接不能内嵌用户名和密码，也不接受 HTTPS 到 HTTP 的降级。 |
| 设置入口或按钮不可用 | 安装/升级后刷新或重启 DSH；连接时很多设置会禁用，先 **断开** 再改。若重载后出现取消或操作作废，重新操作即可。 |

如果问题仍存在，到 [Issues](https://github.com/luchiwanzi/dsh-tunnel/issues) 附上 DSH 版本、插件版本、复现步骤和脱敏后的错误信息；**不要附真实订阅链接、令牌、密码或 `state.json` / `config.yaml` 原文件**。

## 开发与发布

需要 Node.js 和 pnpm，安装依赖后跑静态检查、lint 与全量行为测试：

```bash
pnpm install
pnpm lint
pnpm test
```

测试命令为 `node --test "test/**/*.test.js"`；CI 在 Linux、Windows 上使用 Node 22 跑语法检查、ESLint 和测试。实现主要位于 [`index.js`](index.js)、[`client.js`](client.js)、[`lib/`](lib) 和 [`test/`](test)。

发布由 `.github/workflows/publish.yml` 在 `main` 推进新版本时执行；npm 包名 `@wanziya/dsh-tunnel`，本地发布需要具有 publish 权限的 npm 账号和令牌。版本号、发布与 GitHub Release 应一起核对。

### 下载量徽章维护

README 顶部的下载量徽章由 `npm-download-badge` 工具生成，数据来自 npm 官方下载统计：

- **最近一周**：shields.io 动态徽章，实时读取 npm `last-week` 接口，自动更新，无需维护。
- **总共下载**：静态 SVG（`badges/total.svg`；英文版 `badges/en/total.svg`），由本地表格 `downloads-history.csv` 中该包最新一行生成。npm 没有历史总量接口，需要手动更新。在 `npm-download-badge` 工具目录下执行 `node bin/npm-dl-badge.mjs @wanziya/dsh-tunnel --record downloads-history.csv --svg-dir badges --note "手动更新"` 查询并写表、重画中文徽章；再用 `--from-csv downloads-history.csv --svg-dir badges/en --week-label "last week" --total-label "total downloads"` 重画英文徽章，最后提交 `downloads-history.csv` 与 `badges/`。只改表格不重新生成 SVG，徽章数字不会变化。

`package.json` 的 `files` 已包含 `badges/*.svg`、`badges/en/*.svg`，让 npm 包内的相对路径下载徽章 `badges/total.svg` 也能被加载。

## 许可证与致谢

本插件源码采用 [MIT 许可证](LICENSE)。npm 包与本仓库同源同许可。运行依赖的 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) 使用 **GPL-3.0-or-later**，与本插件许可证相互独立。

本项目由 [DimonHo/dsh-vpn](https://github.com/DimonHo/dsh-vpn) 删改、重构而来，并做了安全加固（SSRF 防护、内核 SHA256 校验、订阅凭据脱敏、证书校验风险提示等）和工程修复，特此致谢原作者。
