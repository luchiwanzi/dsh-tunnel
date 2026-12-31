# 贡献指南 · Contributing to DSH Tunnel

感谢你愿意改进 DSH Tunnel。它是一个纯 JavaScript（原生 ESM）的 DeepSeek Harness 插件，**没有构建步骤**：仓库里的 `index.js`、`client.js`、`lib/` 就是实际运行的代码。

本指南说明如何报告问题、搭建本地环境、编写测试，以及提交 Pull Request 时需要守住的边界。参与贡献即表示你同意以 [MIT 许可证](LICENSE) 授权你的贡献。

**语言 / Language：** 简体中文 · [English](CONTRIBUTING.en.md)

## 目录

- [开始之前](#开始之前)
- [报告问题](#报告问题)
- [开发环境](#开发环境)
- [代码结构](#代码结构)
- [必须守住的边界](#必须守住的边界)
- [写测试](#写测试)
- [改动约定](#改动约定)
- [提交与 Pull Request](#提交与-pull-request)
- [许可证](#许可证)
- [提交前自查](#提交前自查)

## 开始之前

- **小改动**（文档错别字、补充测试、明显的 bug 修复）可以直接开 PR。
- **较大的改动**（新增配置项、调整设置页交互、升级内核版本、修改分流规则顺序、改动安全校验）请先开 Issue 说明使用场景和方案，避免方向不对白写一遍。
- **安全相关改动**（SSRF 防护、内核校验、凭据脱敏、重定向策略）请额外谨慎：在 PR 描述里说明威胁模型和为什么改动不会削弱现有防护，并补上对应的回归测试。

## 报告问题

反馈 Bug 前请先搜索已有 Issue。新开 Issue 时请附上：

- DSH 版本、插件版本、操作系统（Windows / macOS / Linux）与 Node 版本；
- 订阅方式与格式（订阅链接 / 粘贴 YAML / Base64 / 节点链接 / v2rayN 链接），**不要贴出真实订阅地址**；
- 复现步骤、期望结果与实际结果；
- 脱敏后的报错信息或日志；
- 相关设置：是否配置过直连名单、是否开启 IPv6、是否允许不安全节点、是否设置了 `DSH_TUNNEL_*` 环境变量，以及是否点过 **测试出口**。

**不知道这些信息怎么写？** 推荐直接用 AI 帮你整理并起草 Issue 或 PR。把下面的提示词复制给你常用的编码助手（能读本机终端和仓库即可），替换尖括号里的内容后发送；它会在本地收集信息、做脱敏自检，再给出可以粘贴的内容。

起草 Issue：

```text
我要给 https://github.com/luchiwanzi/dsh-tunnel 提一个 Bug Issue。请帮我收集信息并起草，全程用中文：
1. 检查本机环境：操作系统（Windows / macOS / Linux）、Node 版本、DSH 版本、已安装的 @wanziya/dsh-tunnel 版本。
2. 读取 ~/.dsh/tunnel/state.json，只提取与排查有关的非敏感字段：节点数量、所选节点是否存在、ipv6 / allowInsecure / autoConnect 是否开启、directHosts 列表。不要输出任何订阅链接、令牌、密码、节点地址或服务器信息。
3. 检查 GeoSite.dat / GeoIP.dat 是否存在，以及是否设置了 DSH_TUNNEL_DATA_DIR、DSH_TUNNEL_CORE_PATH、DSH_TUNNEL_GEODATA_DIR（只回答是否设置及路径）。
4. 在 https://github.com/luchiwanzi/dsh-tunnel/issues 搜索已有 Issue，确认没有重复。
5. 按这些小标题起草正文：环境、问题描述、复现步骤、期望结果、实际结果、已做的排查（是否点过测试出口、是否试过直连名单等）、脱敏后的日志或报错。
6. 交给我之前再自检一遍：正文不得出现任何订阅地址、token、密码、完整节点信息，也不得附上 state.json / config.yaml 原文；不确定的地方写「待补充」，不要编造。
我的问题是：<描述现象、报错信息和大致发生时间，如有截图路径也贴上>
```

起草 PR：

```text
我要给 https://github.com/luchiwanzi/dsh-tunnel 提交一个 Pull Request。请先阅读仓库根目录的 CONTRIBUTING.md，再帮我完成下面几件事，全程用中文：
1. 说明当前改动解决了什么问题，判断是否需要先开 Issue 讨论。
2. 按 CONTRIBUTING.md 的「必须守住的边界」自查是否触碰：系统网络、模型工具注册、凭据脱敏、SSRF 防护、内核与地理库 SHA256 pin、数据目录、连接状态下的配置只读、Windows 兼容。
3. 检查同步点：package.json 的 name 与 cordis.patch.yml、client.js 的 id 是否一致；client.js 新用到的宿主服务是否已加进 dsh.client.inject；用户可见变化是否同步更新 README.md / README.en.md；界面文案是否同步 locale/zh.json 与 locale/en.json；新增的发布文件是否已加入 package.json 的 files。
4. 为改动补充或更新测试：纯逻辑写单元测试（test/<模块名>.test.js），生命周期相关写 test/*.behavior.test.js 并使用 test/helpers/tunnel-harness.js 的 boot()；不要访问真实外网，不要在测试里启动真实 mihomo。
5. 运行 pnpm lint 和 pnpm test，贴出真实结果；失败就修到通过。
6. 不要修改 package.json 的 version，不要改 badges/、downloads-history.csv，不要提交任何订阅、令牌、state.json 或 config.yaml。
7. 起草 PR 标题和描述：改动摘要、关联 Issue、行为与安全影响、测试方式（执行的命令与结果、是否在真实 DSH 中验证、操作系统与 DSH 版本）、界面改动的截图占位。
8. 最后检查 diff：不包含任何凭据，也不包含与本次改动无关的文件。
我的改动：<描述改了什么、为什么改、关联 Issue 编号（如有）>
```

**不要提交以下内容：** 真实订阅链接、令牌、节点密码、`state.json`、`config.yaml` 原文件（后者包含节点凭据和当次内核 API secret）。它们可能被搜索引擎、镜像站或通知机器人长期留存。

### 安全漏洞

**不要为安全漏洞开公开 Issue。** 可以开一个**不含任何利用细节**的 Issue，请维护者提供私下沟通渠道。

重点关注的范围包括但不限于：SSRF 防护绕过（重定向、DNS 重绑定、IPv6、云元数据地址）、内核或地理数据库的 SHA256 校验绕过、凭据脱敏不完整、设置页注入、数据目录越权写入，以及任何会修改系统网络配置的行为。

## 开发环境

需要 **Node.js 22** 与 **pnpm 9**（与 CI 一致）。运行期最低 Node 版本以当前 DSH 的 `engines` 为准；连接路径用到了 `AbortSignal.any` / `AbortSignal.timeout`，不要绕过 DSH 支持矩阵在旧 Node 上加载。CI 在 `ubuntu-latest` 和 `windows-latest` 上都会跑全量测试，两个平台都要能通过。

```bash
git clone https://github.com/luchiwanzi/dsh-tunnel.git
cd dsh-tunnel
pnpm install --frozen-lockfile

pnpm lint   # eslint .
pnpm test   # node --test "test/**/*.test.js"
```

仓库没有 `build`、`typecheck` 或格式化脚本。日常用法：

```bash
# 只跑单个测试文件
node --test test/ssrf-guard.test.js

# 按名称过滤用例
node --test --test-name-pattern "hostname" "test/**/*.test.js"
```

CI 还会对入口与模块逐个做语法检查（`node --check` 一次只接受一个文件）：

```bash
node --check index.js
node --check client.js
for file in lib/*.js; do node --check "$file"; done
```

需要在真实 DSH 里验证界面或连接行为时，建议用独立的 profile 从你的 fork 分支安装，不要影响日常使用的 profile：

```bash
dsh plugin --profile <你的测试 profile> add 'git+https://github.com/<你的账号>/dsh-tunnel.git#<分支名>'
```

尖括号占位符要替换成实际值；单引号是 bash / PowerShell 写法，在 cmd.exe 中请改用双引号。

真实连接需要可用节点，首次还会下载约 27 MB 的规则数据库，所以**不要**把真实连接写进自动化测试。

## 代码结构

| 路径 | 作用 |
|---|---|
| `index.js` | 宿主端：插件入口、管理 API、状态读写、连接 / 断开编排、串行任务队列与生命周期处理 |
| `client.js` | 浏览器端设置页，通过 `__ModuleLoader__.load({ id })` 注册，使用宿主 `locale` 与 `settings` 服务 |
| `lib/mihomo.js` | 生成 mihomo 配置（含直连规则）、分配端口、内核与地理数据库的获取 / 校验 / 启动 / 探活 |
| `lib/subscription.js` | 解析 Clash / mihomo YAML、Base64 或明文节点链接、v2rayN 单节点链接 |
| `lib/ssrf-guard.js`、`lib/pinned-fetch.js`、`lib/redirect-policy.js`、`lib/ip.js` | 订阅下载的 SSRF 防护：目标判定、只拨号已验证的 IP、逐跳重定向策略、IP 分类 |
| `lib/resolve.js` | 解析节点服务器地址，把仅有 AAAA 记录的纯 IPv6 节点固定到 `hosts` |
| `lib/direct-hosts.js` | 直连名单条目的校验与规则生成，设置页与配置生成共用 |
| `lib/atomic-write.js` | 文件原子替换：`rename` 与 Windows 文件被占用时的退避重试 |
| `lib/vless.js`、`lib/notices.js` | VLESS Encryption 参数校验（避免单个坏节点拖垮整份配置）、连接告警按模式去重与追加 |
| `locale/zh.json`、`locale/en.json` | 插件元数据文案（名称与描述）；设置页界面文案内联在 `client.js` 的中英文词典里 |
| `test/` | 单元测试与 `*.behavior.test.js` 行为测试；`test/helpers/` 是 worker 脚手架和假内核 |
| `.github/workflows/ci.yml`、`publish.yml` | CI 与发布流程 |

## 必须守住的边界

改动涉及以下区域时，先读对应测试和实现注释——很多约束是被测试锁住的「可执行的不变量」。

- **不改系统网络。** 不设置系统代理、防火墙、路由表或 DNS，不创建 TUN 网卡。插件只通过 DSH 的进程级代理策略工作，断开后要能恢复连接前的状态。
- **不注册任何模型工具。** 插件不向宿主 `tools` 服务注册内容，`inject` 固定为 `webServer`、`connection`、`subprocess`，由 `test/agent-tool-removed.test.js` 锁定。代理操作只在设置页完成。
- **不泄露用户凭据。** 状态回传前要遮蔽订阅 URL 的查询串、内嵌凭据、长路径段和部分子域令牌；前端不显示节点密码；连接过 WARN 状态（`skip-cert-verify` / `allowInsecure`）的节点默认隐藏。
- **下载订阅走安全路径。** `lib/ssrf-guard.js` 校验通过后，必须直连**刚校验过的 IP**，不能校验完再把域名交回 `fetch` 重新解析（DNS 重绑定）；重定向逐跳校验、限制跳数与环路、禁止 HTTPS 降级到 HTTP；拒绝回环、私有、链路本地、云元数据和保留地址。
- **固定摘要不随意改。** 不要顺手修改 `lib/mihomo.js` 中的 `CORE_VERSION`、`GEODATA_COMMIT`、`GEODATA_SHA256`，也不要放宽校验失败时拒绝启动 / 下载的行为。升级内核或规则数据库是独立改动，要同步 `package.json` 里的 `@pkgship/mihomo*` 精确版本、pin 和测试，并由维护者核对。
- **数据目录是插件独占的。** `~/.dsh/tunnel/`（或 `DSH_TUNNEL_DATA_DIR`）在连接、断开、清空订阅、失败连接和卸载时可能删除其中固定路径的 `config.yaml`。不要把该目录指向共享目录或其他应用的数据目录，也不要把任何运行数据提交进仓库。
- **连接状态下配置只读。** 订阅、直连名单、IPv6、允许不安全节点等改动需要先断开再保存，新增配置项沿用这一模式。旧状态缺字段时按默认值处理，不要假定字段一定存在。
- **Windows 与 Linux 同等重要。** 状态写入、文件占用、`rename` 重试在 Windows 上有独立的失败模式。不要假设 POSIX 路径分隔符、`chmod` 生效或进程退出后文件立刻可删。

## 写测试

测试是行为规范，不只是防回归。

- 使用 Node 内置的 `node:test` 与 `node:assert/strict`，**不要引入测试框架**。风格与相邻文件保持一致（2 空格、单引号、分号、ESM）。
- 测试名可以用中文或英文，跟随所在文件。文件顶部用注释说明这组测试锁定的是什么行为、为什么需要它。
- **纯逻辑模块**（解析、IP 判定、直连规则、重定向策略、原子写）直接对 `lib/` 的导出写单元测试，放在 `test/<模块名>.test.js`。
- **网络依赖必须可注入。** 例如 `assertSafeTarget(url, { lookup })` 允许注入解析器。CI 和受限沙箱里不要访问真实外网；需要 HTTP 服务时在本机回环地址上以端口 `0` 启动（参考 `test/ssrf-guard.test.js`）。
- **涉及插件生命周期的改动**（连接 / 断开、热重载、卸载、取消语义、状态写入竞态、自动连接）写成 `test/*.behavior.test.js`，通过 `test/helpers/tunnel-harness.js` 的 `boot()` 启动：
  - 每个用例在**独立 worker 线程**里运行。`index.js` 的 runtime 和 `lib/mihomo.js` 的 `DATA_DIR` 是模块级状态，同线程起两个实例会互相污染。
  - 用 `fakeCore: true` 的假内核覆盖连接后的路径，不要在测试里启动真实 mihomo 或访问真实网络。
  - 用例结束务必在 `finally` 中 `kill()`，避免残留 worker 拖住测试进程。
  - 竞态优先用 harness 已有的注入项（延迟、失败注入、`egress`、`rawState`、`stateWriteDelays` 等）构造，不要靠 `setTimeout` 赌时序。
- 新增的回归测试应当能证明「修复前会失败」：先让测试在旧代码上挂掉，再验证修复后通过。
- 改动配置生成、打包或前端注入时，先读 `test/packaging.test.js`、`test/mihomo.test.js`、`test/agent-tool-removed.test.js`，它们锁定了文件之间的同步关系。`lib/*.js` 新增文件会自动纳入 CI 语法检查，但**新增需要发布的文件**必须同步更新 `package.json` 的 `files`。

## 改动约定

1. **三处标识保持一致。** `package.json` 的 `name`、`cordis.patch.yml` 里 `insert` 行的 `name`、`client.js` 中 `__ModuleLoader__.load({ id })` 必须是同一个包名（`test/packaging.test.js` 会拦）。
2. **宿主服务声明完整。** `client.js` 新用到的宿主服务要加进 `package.json` 的 `dsh.client.inject`；`exports` 需要保持 `./package.json` 导出。
3. **文档同步。** 用户可见的行为变化要同时更新 `README.md` 和 `README.en.md`；界面文案变更要同时更新 `locale/zh.json` 和 `locale/en.json`。README 里写明的安全行为（SSRF 防护、SHA256 校验、数据目录、直连规则顺序、出口自检）必须与代码一致。
4. **依赖克制。** 运行时依赖只有 `yaml` 和精确固定版本的 `@pkgship/mihomo`（及平台可选包）。新增或升级运行时依赖请在 PR 中说明必要性、许可证与平台支持，并用 pnpm 9 更新 `pnpm-lock.yaml`（CI 使用 `--frozen-lockfile`）。
5. **Lint 干净。** `pnpm lint` 应当零 error；项目自定义规则目前是 warn，请顺手清掉自己引入的 warning。注释用中文，重点写「为什么」和约束，而不是复述代码。
6. **不要改版本号、徽章和数据文件。** PR 中**不要**修改 `package.json` 的 `version`，也不要手改 `badges/`、`downloads-history.csv`——版本号在 `main` 上一变就会触发发布，相关维护由维护者在发布时完成（步骤见 README「下载量徽章维护」）。
7. **不提交个人或运行时数据。** 不提交 `.data/`、`state.json`、`config.yaml`、日志、真实订阅或节点。`.gitignore` 已忽略 `node_modules/`、`.data/`、`.env*` 与日志。

## 提交与 Pull Request

- 从你 fork 的 `main` 切出分支，目标分支为 `main`。分支名建议 `<类型>/<简短描述>`，例如 `fix/ssrf-redirect-loop`、`feat/direct-hosts-import`、`docs/contributing`。
- 一个 PR 聚焦一个主题，不要把重构和行为改动混在一起；顺便的格式化改动请单独提交或避免。
- 提交信息写清改了什么、为什么；PR 描述里请包含：
  - 关联的 Issue（如 `Fixes #123`）；
  - 改动摘要与行为 / 安全影响；
  - 你实际运行过的命令与结果（`pnpm lint`、`pnpm test`），是否在真实 DSH 中手动验证，以及操作系统和 DSH 版本；
  - 界面改动请附截图或录屏。
- CI 会在所有 PR 上运行，需要在 Ubuntu 与 Windows、Node 22 下全部通过。review 期间请及时处理意见并 rebase 解决冲突，保持提交历史可读。
- PR 被合并后会以 merge commit 的形式进入 `main`，并随下一次版本号变更一起发布。

## 许可证

本项目源码采用 [MIT 许可证](LICENSE)，npm 包与仓库同源同许可。提交贡献即视为你同意以 MIT 许可授权你的贡献。

运行依赖的 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) 以 **GPL-3.0-or-later** 独立发布，作为单独进程运行，不在本仓库源码范围内；请勿把 mihomo 源码内联进本仓库。

---

## 提交前自查

- [ ] `pnpm lint` 无新增 error / warning
- [ ] `pnpm test` 全量通过（含 Windows 相关路径时已考虑平台差异）
- [ ] 新增行为有对应测试，且修复类改动有能复现原问题的回归测试
- [ ] 没有修改 `version`、`badges/`、`downloads-history.csv`，没有带入真实订阅、令牌或 `state.json` / `config.yaml`
- [ ] 用户可见变化已同步 `README.md` 与 `README.en.md`；界面文案已同步中英文 locale
- [ ] 新增发布文件已加入 `package.json` 的 `files`；包名 / 插件 id / `inject` 保持一致
- [ ] 没有削弱 SSRF 防护、内核校验、凭据脱敏等安全边界，也没有改动系统网络或重新注册模型工具
