# DSH Tunnel · External Network

**A process-scoped outbound proxy for DeepSeek Harness: model requests, web tools and MCP traffic that follow the DSH proxy policy use the node you pick; domestic traffic stays direct and other applications are unaffected.**

![badges](badges/en/row.svg)

**Language:** [简体中文](README.md) · English　｜　[Releases](https://github.com/luchiwanzi/dsh-tunnel/releases) · [npm](https://www.npmjs.com/package/@wanziya/dsh-tunnel) · [Issues](https://github.com/luchiwanzi/dsh-tunnel/issues) · If this helps you, please [star the repository ⭐](https://github.com/luchiwanzi/dsh-tunnel).

> Model API calls and page fetches are issued by the **DSH process**, not by your browser. Your browser being able to open a site does not mean DSH's `web_fetch` can reach it; and having no system proxy on a server does not give DSH a node to use. This plugin puts node management, split routing and connectivity checks in **Settings → External Network**, without putting the whole machine behind a proxy.

---

## What problem does it solve?

| What you are facing | What the plugin does |
|---|---|
| You want DSH to call overseas model APIs such as OpenAI or Anthropic, or use `web_fetch` on **GitHub, Hugging Face** and other sites, but requests time out or fail | After connecting, outbound HTTP(S) traffic from DSH uses the selected node. Reachability still depends on the node and the service itself. |
| The browser on your PC can open a site, but DSH on the server cannot | The proxy applies to the **DSH process**, not to a browser or the system proxy. It works on desktop, CLI and cloud-server deployments. |
| You do not want to change machine-wide networking just for DSH | It does not change the system proxy, firewall, routing table or DNS, and does not create a TUN adapter. Browsers and other apps on the machine are left alone. |
| You cannot even reach the subscription URL to fetch nodes | Paste Clash / mihomo YAML, a Base64 or plaintext node-link list, or a v2rayN single-node link and parse it locally. |
| With a global proxy, domestic sites detour abroad, get slow, consume traffic, or fail | Rules for domestic traffic use `DIRECT`. When coverage is incomplete or a service is incompatible, add it to **Direct domains** instead of changing system settings. |
| The UI says "Connected" but requests still fail | A background exit check runs after connecting. On failure the badge drops to "Exit failing" with a diagnosis; starting the core is not treated as proof that every request works. |

**In one sentence:** when disconnected, DSH uses its original network path; once connected, traffic not exempted by a direct rule goes through the local mihomo core and the selected node. To force a site to go direct, exclude it after connecting.

### Scope and limits

- This plugin solves **network routing only**. It does not provide model accounts, API keys, subscriptions, nodes or quota. Whether a particular site opens also depends on the node's region, the site's access policy, account permissions and terms of service.
- It is a **process-level HTTP proxy for DSH**, not a VPN, TUN device or system proxy. It does not proxy your browser automatically, nor arbitrary external programs, raw TCP/UDP or an application's own network stack. Whether a subprocess started from DSH follows the proxy environment depends on how it is spawned; "Connected" in the plugin alone does not guarantee it.
- For HTTP(S) requests that follow the DSH proxy policy, this covers model requests, `web_fetch`, `web_search` and MCP by design; `web_fetch` uses DSH's global dispatcher. Whether a child process started by a tool or MCP server inherits the proxy depends on how it is spawned and its network stack; "Connected" in the plugin alone does not guarantee it. **`web_search` may also have pages fetched by the search service rather than directly from this machine.**
- Real-world availability depends on the node, target-site policy, proxy chain and DSH version. This repository describes its implementation and security boundaries; it does not guarantee bypassing any site's regional restrictions. Follow applicable local laws and the relevant terms of service.

## Reaching GitHub and other sites: where is it configured?

There is **no** "enable GitHub" or "choose which sites to proxy" switch. **After connecting, traffic that goes to the node already includes GitHub, Hugging Face and other sites not matched by a domestic direct rule.** You normally do not need to add GitHub anywhere. GitHub's web pages, raw files, Git and API use different hosts, so check them separately: opening the website does not prove every one of them works.

| Target | Default path (connected, with split routing active) | Where to handle it |
|---|---|---|
| Overseas sites such as GitHub and Hugging Face | Normally not matched by `GEOSITE,cn` / `GEOIP,CN`; the fallback `MATCH` sends them to the selected node | Nothing to add; check the node and exit first. If the rule databases are missing, that connection disables domestic split routing and sends traffic to the node except for built-in local/private direct rules (see below). |
| A GitHub repository, `raw.githubusercontent.com` file or `api.github.com` request that fails | Like any other HTTPS target, it is fetched by DSH | Use `web_fetch` or another DSH tool. If you use the plugin's own subscription download, a Git install command or a separate terminal, verify separately whether it inherits DSH's proxy environment. |
| A domestic or mixed site that should always go direct, such as `git.example.cn` | The plugin writes a `DIRECT` rule so mihomo dials it directly without the selected node | **Settings → External Network → Direct domains**, or the plugin's `directHosts` configuration. |
| Domains such as the WorkBuddy endpoints that should not even enter mihomo | A short built-in `NO_PROXY` list lets DSH dial them directly | Included by default; there is no settings-page editor, and existing `NO_PROXY` environment entries are kept and appended to. |

**Two meanings of "direct":** `DIRECT` in the direct list means **the selected node is skipped**, but the request still passes through local mihomo. `NO_PROXY` means mihomo is not entered at all. `directHosts` accepts only domains, IP addresses or CIDR blocks — not `https://...`, URL paths, wildcards or regular expressions. If you manually added GitHub to the direct list, remove that entry to route it through the node again. There is no dedicated built-in GitHub rule, but `GEOIP,CN` still classifies by the resolved IP address.

### Three steps

1. Open **Settings → External Network**. Under **Subscription URL**, paste a Clash / mihomo subscription URL (or a Base64 node list) and click **Save & parse**. If the subscription URL is unreachable on your current network, switch to **Paste YAML** and import a Clash / mihomo config, node list or v2rayN single-node link.
2. Pick a usable node under **Nodes** and click **Connect**. The plugin generates a config and starts local mihomo; a background exit check runs on success, and you can check again with **Test exit**. An exit IP different from your local IP only proves that the check took an exit path, not that every site is reachable.
3. Test the actual target in DSH, for example ask a tool to `web_fetch` `https://api.github.com/repos/luchiwanzi/dsh-tunnel`, then adjust **Direct domains** as needed. Click **Disconnect** when you no longer want the proxy to restore the previous direct state.

- The first connection usually also prepares about **27 MB** of rule databases, `GeoSite.dat` and `GeoIP.dat`; allow time for it, and later connections reuse the cache. The core comes from platform npm packages and needs no separate download (only when a Linux package is unavailable does it fall back to a GitHub download).
- While connected, the subscription, direct list, IPv6 and "Allow insecure nodes" settings are disabled. **Disconnect**, change them, then connect again. A reload or re-import uses the new nodes on the next connection.
- The background exit check tries `ifconfig.me`, `api.ipify.org` and `ipinfo.io`, up to 10 seconds each. It checks the exit, not GitHub, a model API or an MCP server individually. A failed check only downgrades the status; it does not disconnect automatically. If the node handshake works and only the check fails, your network may be blocking the check services; rely on requests to the actual target.

### Domestic-direct routing and the direct list

Connecting enables two domestic direct rules by default: `GEOSITE,cn` and `GEOIP,CN`. Your direct list follows them, and `MATCH → selected node` is last. Thus **traffic matched by a direct rule goes `DIRECT`; unmatched traffic (including most overseas sites) goes to the node**. If the databases are unavailable, the connection still starts but domestic split routing is disabled: **except for built-in local/private direct rules, all traffic goes to the node**, and the settings page says so. That is not evidence that GitHub failed or needs to be added to the list.

On the first download, the plugin fetches the databases from jsDelivr and GitHub at a pinned commit, trying sources in order with a 180-second budget per file; downloads and cached files are checked against the built-in SHA256. Databases do not update automatically. A maintainer updates [`lib/mihomo.js`](lib/mihomo.js) by changing `GEODATA_COMMIT` and `GEODATA_SHA256` together.

**Offline / intranet deployment:** before starting DSH, set `DSH_TUNNEL_GEODATA_DIR` and put `GeoSite.dat` and `GeoIP.dat` there. The plugin checks only file size and copies them into the data directory; it does not check their provenance or digest. You are responsible for their source and freshness. `GeoSite.dat` must be at least 1 MB, and `GeoIP.dat` has the same minimum.

```powershell
$env:DSH_TUNNEL_GEODATA_DIR = "D:\my-geodata"   # set in the environment that launches DSH
```

In **Direct domains**, enter an entry and click **Add**; the change applies on the next connection. Removing an entry also requires disconnecting first. Entries from the UI and a deployer's `directHosts` config are merged, with the configured entries first. The UI stores at most 200 entries; `/0` blocks are rejected. Deployers can also put the list in the current profile's user patch layer (for example `~/.dsh/profiles/desktop/cordis.patch.yml`). **Do not edit the installed package's `cordis.patch.yml`; an upgrade overwrites it.** A patch replaces the whole `config` for that entry, so keep any other fields if the entry already exists:

```yaml
- id: dsh-tunnel
  name: '@wanziya/dsh-tunnel'
  config:
    directHosts:
      - git.example.cn
      - 10.20.30.0/24
```

## Install and upgrade

### Option 1: DSH's "Add plugin" screen (copy the package name, not a terminal command)

Open **Settings → Plugin Marketplace** (or **Plugin Management → Add Plugin**). In the **package name or address** field, enter only this line and confirm the installation:

```text
@wanziya/dsh-tunnel
```

Leave **Install source** on **official npm registry**. Do **not** paste `dsh plugin --profile ... add ...` into this field: that is a terminal command, and the screen validates its input as a package name or address, so it reports that it cannot recognize the package name or address.

If you choose a **GitHub repository address** instead, enter the repository URL — not the `git+https://...` prefix used by the CLI:

```text
https://github.com/luchiwanzi/dsh-tunnel
```

The repository option needs access to GitHub and follows `main`, which may be ahead of the latest npm release. After installing in the UI, open **Settings → External Network**. If the entry does not appear, refresh or restart DSH.

### Option 2: Run a command in a terminal

Paste the following into a **terminal / PowerShell**, **not** the plugin input field above. Replace `<profile>` with your actual profile name — usually `desktop` for the desktop app or `web` for the CLI. The example uses `desktop`:

```bash
# Recommended: install a published npm package from a terminal
dsh plugin --profile desktop add @wanziya/dsh-tunnel

# Or track the GitHub main branch from a terminal (requires Git)
dsh plugin --profile desktop add 'git+https://github.com/luchiwanzi/dsh-tunnel.git'
```

The `git+https://...` form above is **for the terminal**, not an example for the UI input. npm's `latest` only advances when a new version is published. A Git install follows `main`, **may be ahead of the next npm release**, and fetching GitHub itself needs network access. Prefer a released npm version for production. DSH forwards the command to pnpm inside the profile.

**Upgrading to DSH 0.3:** if the settings page does not show your existing nodes, reopen **Settings → External Network**, paste the subscription URL and click **Save & parse**, or re-import with **Paste YAML**; once nodes appear, select one and connect. DSH 0.3 changed the plugin host, and old state may not have migrated. The project records verification on DSH 0.3.0-rc.1. If nodes already appear and connect normally, there is nothing to re-import.

**Uninstall:** disconnect first, then run the command for the install source. Subscription tokens and node credentials live in the data directory; back up anything you need before uninstalling. The repository contains no personal subscriptions or node credentials.

```bash
dsh plugin --profile desktop remove @wanziya/dsh-tunnel
```

If the command says the package is not found, inspect the actual dependency key under `dependencies` in the profile's `package.json` and pass that key to `remove`.

## Features

- **Import and switch nodes:** Clash / mihomo YAML with an inline `proxies` list, Base64 or plaintext node-link lists, and v2rayN single-node links. YAML `proxies` accepts node types supported by the bundled mihomo, including `ss`, `ssr`, `vmess`, `vless` (including Reality), `trojan`, `hysteria`, `hysteria2`, `tuic`, `snell`, `socks5`, `http`, `wireguard`, `ssh`, `mieru` and `anytls`. URI lists support `ss`, `vmess`, `vless`, `trojan`, `hysteria2`, `tuic`, `socks5`, `http` and similar links. Unsupported entries are skipped with a warning; at most 500 nodes are kept.
- **Local mihomo orchestration:** generates a rules config and starts mihomo v1.19.33 with a loopback-only HTTP/SOCKS mixed proxy and management API. Subscription proxy groups and rules are not reused; the plugin creates one `select` group.
- **Connection diagnostics:** the core checks the generated config before startup; a background exit self-check runs after connecting, and **Test exit** is available on demand. **Test all** in the node list measures the local core's TCP handshake to each node, not how fast every website loads.
- **Domestic direct routing and custom direct entries:** `GEOSITE,cn` / `GEOIP,CN` by default, plus custom domains, IPs and CIDR blocks. Built-in rules also send localhost, loopback, private ranges and the link-local range (`169.254.0.0/16`) direct; see [`buildConfig()`](lib/mihomo.js) for rule order.
- **IPv6-only nodes and the IPv6 switch:** before connecting, a proxy server that resolves to IPv6 only is pinned in `hosts`. Literal IPv6 servers and AAAA resolution for ordinary domains are controlled by **Enable IPv6** (off by default, global when enabled).
- **Auto-connect:** the **Auto-connect** switch below **Test exit** is off by default. When on, DSH automatically connects with the current node on the next start. Only you change the switch; connect, disconnect and failures do not. Startup waits about 1.2 seconds before connecting and skips the attempt when no usable node exists.
- **Security controls:** nodes with `skip-cert-verify` / `allowInsecure` are hidden by default and can be allowed manually. Subscription credentials are masked in data returned to the front end. System networking is never changed.
- **No model tools:** the plugin registers no agent tools, so the tool it previously registered and its definition no longer appear in the model request's `tools` list; proxy operations remain available on the settings page.

### Pasting configs and auto-connect

- **Subscription URL** accepts HTTP(S) addresses and also a directly pasted single-node URI. A remote subscription response may be at most 6 MB; HTML pages and HTTPS-to-HTTP downgrade redirects are rejected. Subscription fetching is a **separate safe download path, independent of the DSH process proxy**: it is not controlled by `directHosts` or the selected node. If your current network cannot reach the subscription, use **Paste YAML**.
- **Paste YAML** accepts a complete Clash / mihomo YAML, a Base64 or plaintext URI list, or a single-node link such as `vless://`, `vmess://`, `ss://` or `trojan://`; the content limit is also 6 MB. Disconnect first. After a successful import the raw input is cleared, and only parsed nodes and a restricted `hosts` mapping are kept (only entries pointing at a node `server`). Importing a config clears the old subscription URL; updating later requires another import or a subscription URL. An imported config without a URL can also be removed with **Remove**.
- **Auto-connect** decides only whether the next start connects; it does not affect the current connection. Startup skips the attempt with no nodes or when all nodes are hidden. A failure leaves the switch on so the next start tries again. State from older versions without this field counts as off. It shares the serial queue with manual operations, so two cores are never started at once.

## Data and security

Runtime data is in `~/.dsh/tunnel/` by default. Set `DSH_TUNNEL_DATA_DIR` before starting DSH to use another directory. Paths below are relative to the default directory:

| Path | Purpose |
|---|---|
| `state.json` | Subscription URL, parsed nodes, selected node, quota info, `directHosts`, `ipv6`, `allowInsecure`, `autoConnect` and related state. |
| `config.yaml` | Generated mihomo config, containing node credentials and this run's core API secret. |
| `GeoSite.dat`, `GeoIP.dat` | Direct-routing rule databases, downloaded on first connection by default or provided through `DSH_TUNNEL_GEODATA_DIR`. |
| `mihomo` | Cached Linux fallback core (other platforms mainly use npm platform packages). |

- **Treat these directories as owned exclusively by this plugin.** On startup/reload, disconnect, clearing the subscription, a failed connection and unload, the plugin removes the fixed `config.yaml` path inside the data directory, even if you placed a same-named file there manually. It does not clean recursively or by wildcard, and leaves `state.json`, the rule databases and core files alone. Do not point `DSH_TUNNEL_DATA_DIR` at a shared directory or another application's data directory.
- On Linux/macOS the data directory is attempted as `0700`, and state/config as `0600`; Windows relies on the user-directory ACL. Data may contain subscription tokens and node passwords: **do not commit it to Git, post it to an Issue or send it to untrusted logging tools**. When upgrading from 1.1.4 or earlier, existing data under the old in-package `.data/` is copied to the new directory without overwriting files already there.
- **SSRF protection for subscription downloads:** link imports reject loopback, private, link-local, cloud-metadata and other internal targets. Every resolved address is checked and the request connects to the address just validated, preventing DNS rebinding. Redirects are checked hop by hop, with hop and loop limits, and HTTPS-to-HTTP downgrades are refused.
- **Core provenance verification:** before launch the plugin checks the fixed SHA256 of the mihomo executable or Linux fallback archive (version v1.19.33) and refuses a mismatch. `corePath` wins over `DSH_TUNNEL_CORE_PATH`; both select a custom core, which skips the built-in pin check and is the user's responsibility. The settings page does not label it "verified".
- **Credentials and certificates:** state returned to the front end masks subscription URL query strings, embedded credentials, long path segments and some subdomain tokens; passwords are not shown in the front end. Nodes with certificate verification disabled are hidden by default. **Allow insecure nodes** restores them at the cost of man-in-the-middle risk, and changing the switch requires disconnecting first.

### Core and platforms

The core is [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) v1.19.33, provided through [`@pkgship/mihomo`](https://www.npmjs.com/package/@pkgship/mihomo) and its platform optional dependencies for Linux, Windows and macOS x64/arm64 plus Android arm64. If a Linux package is unavailable, it tries a SHA256-verified GitHub Linux download. The plugin does not declare its own Node range; the current DSH's `engines` applies. The connection path uses `AbortSignal.any` / `AbortSignal.timeout`, so do not bypass DSH's support matrix on older Node versions. If a legacy cached core from 1.1.4 or earlier fails verification, remove the path named by the error and reconnect to fetch the correct one.

```bash
# Custom core: the path must exist; restart DSH after setting this
export DSH_TUNNEL_CORE_PATH=/absolute/path/to/mihomo
```

The fixed pins defend against a tampered cache or a package whose contents were replaced on its own; they cannot stop someone who can change both source and pins. For stronger guarantees, supply a core you verified yourself.

## Troubleshooting

| Symptom | Check first |
|---|---|
| `web_fetch` cannot open GitHub, but the browser can | Confirm DSH is connected and the node works: run **Test exit**, then request `https://api.github.com/repos/luchiwanzi/dsh-tunnel` or `https://raw.githubusercontent.com/luchiwanzi/dsh-tunnel/main/README.md` from DSH. Check whether GitHub or a parent domain was added to the direct list. The DSH process proxy does not automatically cover browsers or standalone terminals. |
| Domestic sites are slow or domestic services fail | Check whether the settings page says the rule databases are missing and routing fell back to a global proxy. If so, provide the databases or set `DSH_TUNNEL_GEODATA_DIR`; otherwise domestic split routing is disabled on that connection and domestic traffic also goes through the node. If one service still fails, disconnect and add its exact hostname to the direct list to test. |
| "Connected, but the exit is unreachable / Exit failing" | Read the diagnosis: node reachability, whether IPv6 is needed, or blocked exit-check services. The self-check tests only three IP-echo services, not every website. |
| Connection times out or startup is slow | The first connection may download about 27 MB of databases; time depends on the mirrors. Check whether the node is region-restricted and whether **Enable IPv6** is needed. Private, local and intranet targets are refused. |
| Updating the subscription URL fails | URL imports do not reuse the selected node. Confirm that direct access or an already configured DSH proxy can reach the subscription URL, or use **Paste YAML**. URLs with embedded credentials are not accepted, nor are HTTPS-to-HTTP downgrades. |
| The settings entry or a button is unavailable | Refresh or restart DSH after installing/upgrading. Many settings are disabled while connected; click **Disconnect** first. If a reload reports a cancelled or stale operation, try again. |

If the problem persists, open an [Issue](https://github.com/luchiwanzi/dsh-tunnel/issues) with your DSH version, plugin version, reproduction steps and redacted error text. **Never attach real subscription URLs, tokens, passwords or raw `state.json` / `config.yaml` files.**

## Development and publishing

Install dependencies with Node.js and pnpm, then run static checks, lint and the full behavior suite:

```bash
pnpm install
pnpm lint
pnpm test
```

The test command is `node --test "test/**/*.test.js"`. CI runs syntax checks, ESLint and tests on Linux and Windows with Node 22. The main implementation is in [`index.js`](index.js), [`client.js`](client.js), [`lib/`](lib) and [`test/`](test).

Publishing is handled by `.github/workflows/publish.yml` when `main` advances to a new version. The npm package is `@wanziya/dsh-tunnel`; publishing locally needs an npm account and a token with publish permission. Check the version, npm release and GitHub Release together. Run the full checks after changing source code.

### Download badges

The badges at the top of the README are a single merged image, `badges/en/row.svg` (`badges/row.svg` for Chinese), generated by `scripts/build-badge-row.mjs`: it fetches the shields.io / GitHub Actions badges for the npm version, CI status, platform, last-week downloads and license, reads `badges/en/total.svg` (`badges/total.svg` for Chinese), and lays them out in one row. They are merged into one image because the Markdown renderer on the DSH plugin overview page treats every image as a block element, so separate badge images each take their own line.

- **last week**: uses the same shields.io dynamic badge URL as `npm-download-badge`, but once merged into `row.svg` it is a snapshot from generation time and no longer refreshes automatically; re-run the script below to refresh it.
- **total downloads**: a static SVG (`badges/en/total.svg` for English; `badges/total.svg` for Chinese), rendered from the latest row for this package in the local ledger `downloads-history.csv`. npm has no all-time total endpoint, so this is updated manually: from the `npm-download-badge` tool directory run `node bin/npm-dl-badge.mjs @wanziya/dsh-tunnel --record downloads-history.csv --svg-dir badges --note "manual update"` to query npm, write the ledger and redraw the Chinese badge, then redraw the English one with `--from-csv downloads-history.csv --svg-dir badges/en --week-label "last week" --total-label "total downloads"`. These commands also write `week.svg` files that the README does not use; do not commit them.
- After updating the numbers, run `node scripts/build-badge-row.mjs` from the repository root to regenerate `badges/row.svg` and `badges/en/row.svg` (needs network access to shields.io and GitHub), then commit `downloads-history.csv`, `badges/` and both READMEs together. Editing the ledger or redrawing `total.svg` without rerunning the script leaves the numbers inside the merged badges unchanged.

The `files` list in `package.json` includes `badges/*.svg` and `badges/en/*.svg`; otherwise the npm package lacks the relative badge files and the badges fail to load in the plugin overview page.

## License and credits

The plugin source is under the [MIT License](LICENSE). The npm package has the same source and license. The [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) core it uses at runtime is licensed **GPL-3.0-or-later**, independently of this plugin's license.

This project was cut down and refactored from [DimonHo/dsh-vpn](https://github.com/DimonHo/dsh-vpn), with security hardening (SSRF protection, core SHA256 verification, subscription credential masking, certificate-risk warnings and more) and engineering fixes. Thanks to the original author.
