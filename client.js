window.__ModuleLoader__.load({
  id: '@wanziya/dsh-tunnel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useState } = React;

    const NS = 'dsh-tunnel';
    const API = '/dsh-tunnel/api';

    const en = {
      nav: 'External Network',
      title: 'External Network',
      subtitle: 'Route Harness traffic through a subscription node. The system proxy and OS routing table are never changed.',
      statusIdle: 'Not connected',
      statusDownloading: 'Preparing core…',
      statusPreparing: 'Preparing…',
      statusPreparingFirst: 'Preparing… the first connection downloads the routing database; allow up to about 3 minutes.',
      statusStartingFirst: 'Starting core… the first connection can take up to about 3 minutes.',
      statusStarting: 'Starting core…',
      statusConnected: 'Connected',
      statusConnectedDegraded: 'Connected, but egress is failing',
      statusStopping: 'Disconnecting…',
      statusError: 'Needs attention',
      badgeOn: 'On',
      badgeOff: 'Off',
      badgeBusy: 'Working',
      badgeError: 'Error',
      badgeEgressFailed: 'Egress problem',
      egressWarningTitle: 'Egress problem',
      connection: 'Connection',
      connect: 'Connect',
      disconnect: 'Disconnect',
      connecting: 'Connecting…',
      stopping: 'Stopping…',
      cancel: 'Cancel',
      subscriptionTitle: 'Subscription',
      subscriptionHint: 'Paste a Clash / mihomo subscription URL, or a base64 node list. Nodes are parsed locally.',
      subscriptionPlaceholder: 'https://example.com/api/v1/client/subscribe?token=…',
      subscriptionSavedHint: 'Saved. Type a new URL to replace:',
      urlMode: 'Subscription URL',
      yamlMode: 'Paste YAML',
      yamlHint: 'Paste a Clash / mihomo YAML, or a single v2rayN node link (vless://, vmess://, ss://, trojan://, …). It is parsed locally.',
      yamlPlaceholder: 'hosts:\n  "fake.example": "real.example"\nproxies:\n  - name: Example\n    type: ss\n    server: fake.example\n    port: 443\n    cipher: aes-128-gcm\n    password: …',
      importYaml: 'Import config',
      importing: 'Importing…',
      yamlRequired: 'Paste a YAML config first.',
      configImported: 'Config imported.',
      yamlPrivacy: 'The raw text is cleared after import; only parsed nodes and hosts are saved.',
      saveSubscription: 'Save & parse',
      updating: 'Parsing…',
      clearSubscription: 'Remove',
      clearConfirm: 'Remove the saved subscription and all nodes?',
      urlRequired: 'Enter a subscription URL first.',
      subscriptionSaved: 'Subscription parsed.',
      subscriptionCleared: 'Subscription removed.',
      nodeSelected: 'Node selected:',
      nodes: 'nodes',
      updatedAt: 'Updated',
      expiresAt: 'Expires',
      traffic: 'Traffic',
      unlimited: 'Unlimited',
      unknown: 'Unknown',
      nodeTitle: 'Nodes',
      nodeHint: 'Pick the egress node. “Test all” measures the local core’s TCP handshake to the node.',
      searchPlaceholder: 'Filter nodes…',
      testAll: 'Test all',
      testing: 'Testing…',
      noNodes: 'No nodes yet',
      noNodesHint: 'Add a subscription above. The first connection downloads the mihomo core (about 22 MB).',
      selectNode: 'Select',
      testExit: 'Test exit',
      testingExit: 'Testing…',
      exitIp: 'Exit IP',
      endpoint: 'Local endpoint',
      coreVersion: 'Core',
      connectedNotice: 'Connected. Harness traffic now uses the selected node.',
      disconnectedNotice: 'Disconnected. Direct access restored.',
      exitResult: 'Exit IP:',
      latencyDone: 'Latency test finished.',
      scopeTitle: 'Scope',
      scopeBody: 'Only the current Harness process: model requests, web_search / web_fetch, MCP, and subprocesses started afterwards. No system proxy, no TUN, no OS network changes.',
      securityNote: 'Subscription and node credentials are stored in your user data directory (~/.dsh/tunnel).',
      firstRunNote: 'First connection downloads a pinned mihomo core (about 22 MB) from GitHub. Later connections reuse it.',
      coreVerifyFailed: 'The mihomo core failed its integrity check. Delete it and reconnect to re-download.',
      coreUnverified: 'Using a custom core from corePath / DSH_TUNNEL_CORE_PATH. Its bytes are not verified by the plugin — you are responsible for that binary.',
      coreVerifiedNote: 'Core integrity verified (SHA256 pin).',
      errorTitle: 'Operation failed',
      noticeTitle: 'Done',
      dismiss: 'Dismiss',
      loading: 'Reading tunnel state…',
      filterEmpty: 'No matching nodes.',
      subscriptionUrlLabel: 'Subscription URL',
      directHostLabel: 'Direct-connection host',
      retry: 'Retry',
      clearNeedsDisconnect: 'Disconnect before removing the subscription.',
      updateNeedsDisconnect: 'Disconnect before updating the subscription.',
      startHint: 'Add a subscription, then connect.',
      directHint: 'Traffic currently goes direct.',
      proxyHint: 'Local mixed proxy is active.',
      egressHint: 'The local proxy is active, but outbound traffic could not be confirmed. Check the node or the exit-check services.',
      firstStep: 'Paste a subscription',
      secondStep: 'Choose a node',
      thirdStep: 'Connect and test the exit IP',
      insecureNode: 'Certificate verification disabled',
      allowInsecure: 'Allow insecure nodes',
      allowInsecureHint: 'Reject nodes with skip-cert-verify by default (recommended). Enable only if you trust the subscription and accept the man-in-the-middle risk.',
      allowInsecureOn: 'Insecure nodes are now allowed.',
      allowInsecureOff: 'Insecure nodes are now hidden. Re-enable to restore them.',
      ipv6: 'Enable IPv6',
      ipv6Hint: 'Enables AAAA resolution for every domain, not only IPv6 nodes. Turn it on only when your network can actually reach IPv6. Takes effect on the next connection.',
      ipv6On: 'IPv6 enabled. Takes effect on the next connection.',
      ipv6Off: 'IPv6 disabled. Takes effect on the next connection.',
      nodeHidden: 'Hidden: this node disables certificate verification. Enable “Allow insecure nodes” to use it.',
      directListTitle: 'Direct domains',
      directListHint: 'Domestic traffic already goes direct. Add sites that should too — a hostname, a domain suffix, an IP, or a CIDR block.',
      directPlaceholder: 'example.com, corp.internal, 10.20.30.0/24',
      directAdd: 'Add',
      directEmpty: 'No extra direct sites. Domestic traffic goes direct automatically.',
      directRemove: 'Remove',
      directInvalid: 'That is neither a hostname nor an IP address.',
      directDuplicate: 'Already in the list.',
      directLimit: 'The direct list is full.',
      directSaved: 'Direct list updated.',
      directNeedsDisconnect: 'Disconnect before changing the direct list.',
      directNote: 'Changes apply on the next connection.',
      autoConnect: 'Auto-connect',
      autoConnectHint: 'When on, DSH reconnects with the selected node every time it starts. This switch is yours alone: connecting or disconnecting does not change it.',
      autoConnectOn: 'Auto-connect enabled. DSH will connect on the next start.',
      autoConnectOff: 'Auto-connect disabled. DSH will start disconnected next time.',
      autoConnectNote: 'Off by default. When on, DSH connects automatically at every start; connecting or disconnecting now does not change this switch.',
    };

    const zh = {
      nav: '外网连接',
      title: '外网连接',
      subtitle: '通过订阅节点转发 Harness 的网络流量。不会修改系统代理或操作系统路由表。',
      statusIdle: '未连接',
      statusDownloading: '正在准备内核…',
      statusPreparing: '正在准备…',
      statusPreparingFirst: '正在准备…首次连接需下载分流数据库，最长约 3 分钟。',
      statusStartingFirst: '正在启动内核…首次连接最长约 3 分钟。',
      statusStarting: '正在启动内核…',
      statusConnected: '已连接',
      statusConnectedDegraded: '已连接，但出口异常',
      statusStopping: '正在断开…',
      statusError: '需要处理',
      badgeOn: '已开启',
      badgeOff: '未开启',
      badgeBusy: '处理中',
      badgeError: '异常',
      badgeEgressFailed: '出口异常',
      egressWarningTitle: '出口异常',
      connection: '连接状态',
      connect: '连接',
      disconnect: '断开',
      connecting: '正在连接…',
      stopping: '正在断开…',
      cancel: '取消',
      subscriptionTitle: '订阅',
      subscriptionHint: '粘贴 Clash / mihomo 订阅链接，或 Base64 节点列表。节点在本地解析。',
      subscriptionPlaceholder: 'https://example.com/api/v1/client/subscribe?token=…',
      subscriptionSavedHint: '已保存，重新填写可更换：',
      urlMode: '订阅链接',
      yamlMode: '粘贴 YAML',
      yamlHint: '粘贴 Clash / mihomo YAML 配置，或 v2rayN 的单节点链接（vless://、vmess://、ss://、trojan:// 等），节点在本地解析。',
      yamlPlaceholder: 'hosts:\n  "fake.example": "real.example"\nproxies:\n  - name: 示例节点\n    type: ss\n    server: fake.example\n    port: 443\n    cipher: aes-128-gcm\n    password: …',
      importYaml: '导入配置',
      importing: '导入中…',
      yamlRequired: '请先粘贴 YAML 配置。',
      configImported: '配置已导入。',
      yamlPrivacy: '导入成功后原始文本会清空，只保存解析后的节点和 hosts 映射。',
      saveSubscription: '保存并解析',
      updating: '解析中…',
      clearSubscription: '删除',
      clearConfirm: '删除已保存的订阅和全部节点？',
      urlRequired: '请先填写订阅链接。',
      subscriptionSaved: '订阅解析完成。',
      subscriptionCleared: '订阅已删除。',
      nodeSelected: '已选择节点：',
      nodes: '个节点',
      updatedAt: '更新于',
      expiresAt: '到期',
      traffic: '流量',
      unlimited: '不限量',
      unknown: '未知',
      nodeTitle: '节点',
      nodeHint: '选择出口节点。“测速全部”通过本地内核测量到节点的握手延迟。',
      searchPlaceholder: '筛选节点…',
      testAll: '测速全部',
      testing: '测速中…',
      noNodes: '还没有节点',
      noNodesHint: '先在上方添加订阅。首次连接会下载约 22 MB 的 mihomo 内核。',
      selectNode: '选择',
      testExit: '测试出口',
      testingExit: '测试中…',
      exitIp: '出口 IP',
      endpoint: '本地端口',
      coreVersion: '内核',
      connectedNotice: '已连接。Harness 流量现在走选中的节点。',
      disconnectedNotice: '已断开，已恢复直连。',
      exitResult: '出口 IP：',
      latencyDone: '测速完成。',
      scopeTitle: '作用范围',
      scopeBody: '仅影响当前 Harness 进程：模型请求、web_search / web_fetch、MCP，以及之后启动的子进程。不设置系统代理，不创建 TUN，不修改操作系统网络。',
      securityNote: '订阅和节点凭据保存在用户数据目录（~/.dsh/tunnel）。',
      firstRunNote: '首次连接会从 GitHub 下载固定版本的 mihomo 内核（约 22 MB），后续连接直接复用。',
      errorTitle: '操作失败',
      noticeTitle: '完成',
      dismiss: '关闭',
      loading: '正在读取隧道状态…',
      filterEmpty: '没有匹配的节点。',
      subscriptionUrlLabel: '订阅链接',
      directHostLabel: '直连域名',
      retry: '重试',
      clearNeedsDisconnect: '请先断开连接，再删除订阅。',
      updateNeedsDisconnect: '请先断开连接，再更新订阅。',
      startHint: '添加订阅后即可连接。',
      directHint: '当前为直连。',
      proxyHint: '本地混合代理已生效。',
      egressHint: '本地代理已生效，但未能确认出口流量；请检查节点或出口检测服务。',
      firstStep: '粘贴订阅',
      secondStep: '选择节点',
      thirdStep: '连接并测试出口 IP',
      insecureNode: '未校验证书',
      allowInsecure: '允许不安全节点',
      allowInsecureHint: '默认拒绝 skip-cert-verify（关闭证书校验）节点，存在中间人风险。仅在信任该订阅并接受风险时开启。',
      allowInsecureOn: '已允许不安全节点。',
      allowInsecureOff: '已隐藏不安全节点，重新开启即可恢复。',
      ipv6: '启用 IPv6',
      ipv6Hint: '打开后所有域名的 AAAA 解析都会启用，不只是 IPv6 节点；只有网络能正常访问 IPv6 时才开启。下次连接生效。',
      ipv6On: '已启用 IPv6，下次连接生效。',
      ipv6Off: '已关闭 IPv6，下次连接生效。',
      coreVerifyFailed: '内核完整性校验失败。删除该内核文件后重新连接即可重新下载。',
      coreUnverified: '正在使用 corePath / DSH_TUNNEL_CORE_PATH 指定的自定义内核，插件未校验其字节，这份二进制由你负责。',
      coreVerifiedNote: '内核完整性已通过 SHA256 校验。',
      nodeHidden: '已隐藏：该节点关闭了证书校验。开启「允许不安全节点」后可用。',
      directListTitle: '直连名单',
      directListHint: '国内流量已默认直连。这里补充需要直连的站点：可填域名、域名后缀、IP 或网段。',
      directPlaceholder: 'example.com、corp.internal、10.20.30.0/24',
      directAdd: '添加',
      directEmpty: '暂无额外直连站点。国内流量已自动直连。',
      directRemove: '删除',
      directInvalid: '既不是域名也不是 IP 地址。',
      directDuplicate: '已在列表中。',
      directLimit: '直连名单已满。',
      directSaved: '直连名单已更新。',
      directNeedsDisconnect: '请先断开连接，再修改直连名单。',
      directNote: '下次连接时生效。',
      autoConnect: '自动连接',
      autoConnectHint: '开启后，每次打开 DSH 都会用当前节点自动连接。这个开关只由你手动控制，连接或断开都不会改变它。',
      autoConnectOn: '已开启自动连接，下次打开 DSH 会自动连接。',
      autoConnectOff: '已关闭自动连接，下次打开 DSH 为未连接状态。',
      autoConnectNote: '默认关闭。开启后每次打开 DSH 都会自动连接；手动连接或断开不会改变这个开关。',
    };

    const CSS = `
.dshtunnel-root{max-width:820px;margin:0 auto;padding:18px 2px 48px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.dshtunnel-root *{box-sizing:border-box}
.dshtunnel-head{display:flex;align-items:flex-start;gap:14px;margin:0 0 18px}
.dshtunnel-mark{width:46px;height:46px;flex:none;display:grid;place-items:center;border-radius:14px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}
.dshtunnel-head-copy{min-width:0;flex:1}
.dshtunnel-title{margin:0;font-size:20px;line-height:1.25;font-weight:650;letter-spacing:-.01em}
.dshtunnel-subtitle{margin:5px 0 0;color:var(--dsw-alias-label-secondary);max-width:620px}
.dshtunnel-badge{flex:none;display:inline-flex;align-items:center;gap:7px;height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;white-space:nowrap}
.dshtunnel-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.dshtunnel-badge.on{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.dshtunnel-badge.on .dshtunnel-dot{background:var(--dsw-alias-state-success-primary)}
.dshtunnel-badge.busy{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.dshtunnel-badge.busy .dshtunnel-dot{background:var(--dsw-alias-state-warn-primary);animation:dshtunnel-pulse 1.2s ease-in-out infinite}
.dshtunnel-badge.error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.dshtunnel-badge.error .dshtunnel-dot{background:var(--dsw-alias-state-error-primary)}
.dshtunnel-badge.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.dshtunnel-badge.warn .dshtunnel-dot{background:var(--dsw-alias-state-warn-primary)}
@keyframes dshtunnel-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}
.dshtunnel-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;padding:18px;margin-top:14px}
.dshtunnel-hero{display:flex;flex-wrap:wrap;gap:18px;align-items:stretch;justify-content:space-between;background:var(--dsw-alias-bg-layer-1)}
.dshtunnel-hero-copy{min-width:0;flex:1 1 260px}
.dshtunnel-hero-copy .dshtunnel-eyebrow{white-space:nowrap}
.dshtunnel-eyebrow{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
.dshtunnel-hero-line{display:flex;align-items:flex-start;gap:9px;margin-top:7px;font-size:18px;font-weight:650;letter-spacing:-.01em;overflow-wrap:anywhere}
.dshtunnel-hero-line .dshtunnel-orb{margin-top:7px}
.dshtunnel-orb{width:10px;height:10px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.dshtunnel-orb.on{background:var(--dsw-alias-state-success-primary)}
.dshtunnel-orb.busy{background:var(--dsw-alias-state-warn-primary);animation:dshtunnel-pulse 1.2s ease-in-out infinite}
.dshtunnel-orb.error{background:var(--dsw-alias-state-error-primary)}
.dshtunnel-orb.warn{background:var(--dsw-alias-state-warn-primary)}
.dshtunnel-muted{margin:6px 0 0;color:var(--dsw-alias-label-secondary)}
.dshtunnel-facts{display:flex;flex-wrap:wrap;gap:8px 22px;margin-top:16px}
.dshtunnel-fact{min-width:110px}
.dshtunnel-fact-label{font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:2px}
.dshtunnel-fact-value{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.dshtunnel-hero-actions{display:flex;flex-direction:column;justify-content:center;gap:8px;width:132px;flex:none}
.dshtunnel-hero-actions .dshtunnel-btn{white-space:nowrap;width:100%}
.dshtunnel-autoconnect{display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;font-size:12px;color:var(--dsw-alias-label-primary);user-select:none;white-space:nowrap}
.dshtunnel-autoconnect input{width:14px;height:14px;flex:none;accent-color:var(--dsw-alias-brand-primary);cursor:pointer;margin:0}
.dshtunnel-autoconnect input:disabled{cursor:not-allowed;opacity:.55}
.dshtunnel-autoconnect-label{font-weight:600}
.dshtunnel-autoconnect-note{flex:0 0 100%;margin:0;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5}
.dshtunnel-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);height:36px;padding:0 14px;border-radius:10px;font:inherit;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:7px;cursor:pointer;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.dshtunnel-btn:hover:not(:disabled){background:var(--dsw-alias-bg-overlay)}
.dshtunnel-btn:disabled{opacity:1;cursor:not-allowed;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.dshtunnel-root .dshtunnel-btn.primary{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.dshtunnel-root .dshtunnel-btn.primary:hover:not(:disabled){background:var(--dsw-alias-bg-overlay)}
.dshtunnel-root .dshtunnel-btn.primary:disabled{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2)}
.dshtunnel-root .dshtunnel-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dshtunnel-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);background:transparent}
.dshtunnel-btn.danger:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.dshtunnel-btn.link{height:auto;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-weight:500}
.dshtunnel-btn.link:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:transparent}
.dshtunnel-card-head{display:flex;align-items:flex-start;gap:14px;justify-content:space-between;margin-bottom:12px}
.dshtunnel-card-head h2{margin:0;font-size:14px;font-weight:650}
.dshtunnel-card-head p{margin:3px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshtunnel-inputrow{display:flex;gap:8px;align-items:center}
.dshtunnel-input{flex:1;min-width:0;height:38px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:0 12px;font:inherit;outline:none}
.dshtunnel-input::placeholder{color:var(--dsw-alias-label-secondary)}
.dshtunnel-input:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}
.dshtunnel-input:disabled{opacity:.6}
.dshtunnel-directlist{flex-wrap:wrap;gap:8px}
.dshtunnel-directlist .dshtunnel-step{gap:6px}
.dshtunnel-directlist code{font-size:12px}
.dshtunnel-meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin-top:10px;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshtunnel-meta b{color:var(--dsw-alias-label-primary);font-weight:600}
.dshtunnel-warn{margin:10px 0 0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);font-size:12px}
.dshtunnel-list{margin-top:10px;max-height:310px;overflow:auto;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px}
.dshtunnel-node{width:100%;display:flex;align-items:center;gap:10px;padding:9px 10px;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}
.dshtunnel-node:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.dshtunnel-node:disabled{opacity:.6;cursor:not-allowed}
.dshtunnel-node.hidden{opacity:.45;cursor:not-allowed}
.dshtunnel-node.hidden .dshtunnel-node-name{text-decoration:line-through}
.dshtunnel-node.selected{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
.dshtunnel-radio{width:14px;height:14px;flex:none;border-radius:50%;border:1.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}
.dshtunnel-node.selected .dshtunnel-radio{border-color:var(--dsw-alias-brand-primary);box-shadow:inset 0 0 0 3px var(--dsw-alias-brand-primary)}
.dshtunnel-node-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}
.dshtunnel-type{flex:none;font-size:10px;line-height:1;padding:4px 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);text-transform:uppercase;letter-spacing:.03em}
.dshtunnel-insecure{flex:none;width:16px;height:16px;line-height:16px;text-align:center;font-size:11px;font-weight:700;border-radius:50%;color:#fff;background:var(--dsw-alias-state-warning-primary,#d97706);cursor:help}
.dshtunnel-delay{flex:none;width:56px;text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dshtunnel-delay.good{color:var(--dsw-alias-state-success-primary)}
.dshtunnel-delay.warn{color:var(--dsw-alias-state-warn-primary)}
.dshtunnel-delay.bad{color:var(--dsw-alias-state-error-primary)}
.dshtunnel-empty{border:1px dashed var(--dsw-alias-border-l2);border-radius:12px;padding:20px;text-align:center;margin-top:8px}
.dshtunnel-empty strong{display:block;font-size:13px;margin-bottom:4px}
.dshtunnel-empty p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshtunnel-steps{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:12px;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshtunnel-step{display:inline-flex;align-items:center;gap:6px}
.dshtunnel-step i{display:grid;place-items:center;width:17px;height:17px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);font-style:normal;font-size:10px;color:var(--dsw-alias-label-secondary)}
.dshtunnel-alert{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:10px;margin-top:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:12px}
.dshtunnel-alert.error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dshtunnel-alert.notice{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dshtunnel-alert.warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.dshtunnel-alert span{flex:1;min-width:0;overflow-wrap:anywhere}
.dshtunnel-alert button{appearance:none;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;opacity:.7;padding:0}
.dshtunnel-scope{display:flex;gap:12px;margin-top:18px;padding:14px 4px 0;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:12px}
.dshtunnel-scope svg{flex:none;margin-top:1px}
.dshtunnel-scope strong{display:block;color:var(--dsw-alias-label-primary);margin-bottom:3px;font-size:12px}
.dshtunnel-scope p{margin:0 0 4px}
.dshtunnel-loading{display:flex;align-items:center;justify-content:center;min-height:220px;color:var(--dsw-alias-label-secondary)}
.dshtunnel-sep{height:1px;background:var(--dsw-alias-border-l1);margin:12px 0}
.dshtunnel-allowinsecure,.dshtunnel-ipv6{flex-direction:column;align-items:stretch;gap:6px}
.dshtunnel-switch{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;color:var(--dsw-alias-label-primary)}
.dshtunnel-switch input{width:15px;height:15px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dshtunnel-switch-label{font-weight:600}
@media (max-width:640px){
  .dshtunnel-hero{flex-direction:column;align-items:stretch}
  /* 纵向布局里 flex:1 是「纵向拉伸」，会把文案区撑满整张卡片、把按钮挤到底部。 */
  .dshtunnel-hero-copy{flex:none}
  .dshtunnel-hero-actions{flex-direction:row;flex-wrap:wrap;width:100%;flex:none;gap:8px}
  .dshtunnel-hero-actions .dshtunnel-btn{flex:1 1 0;width:auto;min-width:0;padding:0 8px}
  .dshtunnel-autoconnect{flex:1 1 100%;justify-content:flex-start;order:3}
  .dshtunnel-inputrow{flex-direction:column;align-items:stretch}
  .dshtunnel-inputrow .dshtunnel-btn{width:100%}
  .dshtunnel-facts{gap:10px 16px}
}
`;

    function request(action, payload = {}) {
      return fetch(API, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...payload }),
      }).then(async (response) => {
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          const failure = new Error(data?.error?.message || `HTTP ${response.status}`);
          // 保留后端错误码：取消（tunnel-cancelled）与真正的故障要分开处理。
          failure.code = data?.error?.code;
          throw failure;
        }
        if (data === null || data.ok !== true) {
          const failure = new Error(data?.error?.message || '请求失败');
          failure.code = data?.error?.code;
          throw failure;
        }
        return data;
      });
    }

    function formatBytes(value) {
      if (!Number.isFinite(value) || value <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let size = value;
      let unit = 0;
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit += 1;
      }
      return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
    }

    function formatDate(value) {
      if (!value) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '—';
      return date.toLocaleString();
    }

    function formatExpiry(value) {
      if (!Number.isFinite(value) || value <= 0) return '—';
      return new Date(value * 1000).toLocaleDateString();
    }

    const CONNECTING_PHASES = ['preparing', 'downloading', 'starting'];
    const BUSY_PHASES = [...CONNECTING_PHASES, 'stopping'];

    /** 根据连接阶段与出口探测结果决定状态色调。 */
    function connectionTone(phase, connected, egressFailed) {
      if (connected) return egressFailed ? 'warn' : 'on';
      if (phase === 'error') return 'error';
      if (BUSY_PHASES.includes(phase)) return 'busy';
      return 'off';
    }

    /** 当前连接状态的主文案。 */
    function connectionStatus(phase, connected, egressFailed, firstRun, t) {
      if (connected) return t(egressFailed ? 'statusConnectedDegraded' : 'statusConnected');
      if (phase === 'error') return t('statusError');
      if (phase === 'downloading') return t('statusDownloading');
      if (phase === 'preparing') return t(firstRun ? 'statusPreparingFirst' : 'statusPreparing');
      if (phase === 'starting') return t(firstRun ? 'statusStartingFirst' : 'statusStarting');
      if (phase === 'stopping') return t('statusStopping');
      return t('statusIdle');
    }

    /** 右上角徽标文案。 */
    function connectionBadge(phase, connected, egressFailed, tone, t) {
      if (connected) return t(egressFailed ? 'badgeEgressFailed' : 'badgeOn');
      if (phase === 'error') return t('badgeError');
      if (tone === 'busy') return t('badgeBusy');
      return t('badgeOff');
    }

    /** 状态行下方的说明：已连接时解释出口/代理状态，否则给出下一步提示或错误。 */
    function connectionDetail(phase, connected, egressFailed, lastError, hasNodes, t) {
      if (connected) return t(egressFailed ? 'egressHint' : 'proxyHint');
      if (phase === 'error' && lastError) return lastError;
      if (!hasNodes) return t('startHint');
      return t('directHint');
    }

    /**
     * 流量用量文案。只有服务端明确给了 total（含 0=不限量）才能断言配额；
     * 少一个字段就说「不限量」等于替服务端做计费承诺（B4）。
     */
    function trafficSummary(userinfo, t) {
      if (!userinfo) return t('unknown');
      const used = formatBytes((userinfo.upload || 0) + (userinfo.download || 0));
      if (!Object.prototype.hasOwnProperty.call(userinfo, 'total')) return `${used} / ${t('unknown')}`;
      if (Number.isFinite(userinfo.total) && userinfo.total > 0) return `${used} / ${formatBytes(userinfo.total)}`;
      return `${used} / ${t('unlimited')}`;
    }

    /** 节点延迟的配色分档。 */
    function delayClass(value) {
      if (!Number.isFinite(value)) return '';
      if (value < 350) return 'good';
      if (value < 900) return 'warn';
      return 'bad';
    }

    /** 节点延迟的展示文本。 */
    function formatDelay(value) {
      if (!Number.isFinite(value)) return '—';
      return `${value} ms`;
    }

    function ToneIcon() {
      return h(
        'svg',
        { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 8.3, stroke: 'var(--dsw-alias-brand-primary)', strokeWidth: 1.7 }),
        h('path', { d: 'M3.7 12h16.6M12 3.7c2.3 2.4 3.5 5.2 3.5 8.3s-1.2 5.9-3.5 8.3c-2.3-2.4-3.5-5.2-3.5-8.3S9.7 6.1 12 3.7Z', stroke: 'var(--dsw-alias-brand-primary)', strokeWidth: 1.5, strokeLinecap: 'round' }),
      );
    }

    function Fact({ label, value }) {
      return h(
        'div',
        { className: 'dshtunnel-fact' },
        h('div', { className: 'dshtunnel-fact-label' }, label),
        h('div', { className: 'dshtunnel-fact-value', title: value }, value),
      );
    }

    function PageHeader({ t, tone, badge }) {
      return h(
        'div',
        { className: 'dshtunnel-head' },
        h('div', { className: 'dshtunnel-mark' }, h(ToneIcon)),
        h(
          'div',
          { className: 'dshtunnel-head-copy' },
          h('h1', { className: 'dshtunnel-title' }, t('title')),
          h('p', { className: 'dshtunnel-subtitle' }, t('subtitle')),
        ),
        h('span', { className: `dshtunnel-badge ${tone}` }, h('span', { className: 'dshtunnel-dot' }), badge),
      );
    }

    function ConnectionCard({
      t,
      snapshot,
      connected,
      tone,
      status,
      detail,
      busy,
      backendConnecting,
      working,
      nodeCount,
      onDisconnect,
      onConnect,
      onTestExit,
      onToggleAutoConnect,
    }) {
      const actions = [];
      // 自动连接进行中 connected 还是 false、busy 也是空的，但后端已经
      // 支持取消（disconnect 会递增断开代号，随时能中止这次连接）。
      // 这里不给「取消」入口，用户就只能再点一次「连接」去排队等它跑完。
      if (connected || busy === 'connect' || backendConnecting) {
        const label = busy === 'disconnect'
          ? t('stopping')
          : busy === 'connect' || backendConnecting
            ? t('cancel')
            : t('disconnect');
        actions.push(h(
          'button',
          {
            key: 'primary-action',
            type: 'button',
            className: 'dshtunnel-btn danger',
            disabled: false,
            onClick: onDisconnect,
          },
          label,
        ));
      } else {
        actions.push(h(
          'button',
          {
            key: 'primary-action',
            type: 'button',
            className: 'dshtunnel-btn primary',
            disabled: working || nodeCount === 0,
            onClick: onConnect,
          },
          busy === 'connect' ? t('connecting') : t('connect'),
        ));
      }
      actions.push(h(
        'button',
        {
          key: 'test',
          type: 'button',
          className: 'dshtunnel-btn',
          disabled: working || !connected,
          onClick: onTestExit,
        },
        busy === 'test' ? t('testingExit') : t('testExit'),
      ));
      // 自动连接开关：只由用户手动控制，连接/断开都不会改写它。
      // 放在测试出口下面，因为它是「要不要连」这件事，不是订阅配置。
      actions.push(h(
        'label',
        {
          className: 'dshtunnel-autoconnect',
          key: 'auto-connect',
          title: t('autoConnectHint'),
        },
        h('input', {
          type: 'checkbox',
          checked: snapshot.subscription.autoConnect === true,
          // 没有可用节点时后端 scheduleAutoConnect 会直接跳过；但已经勾上
          // 的用户必须还能关掉（否则删订阅后 autoConnect=true 会变成
          // 勾着且点不动的死开关）。只有「关着且无节点」才禁用。
          disabled: working
            || ((snapshot.subscription.nodeCount ?? 0) === 0 && snapshot.subscription.autoConnect !== true),
          onChange: (event) => onToggleAutoConnect(event.target.checked),
          'aria-label': t('autoConnect'),
        }),
        h('span', { className: 'dshtunnel-autoconnect-label' }, t('autoConnect')),
      ));

      return h(
        'section',
        { className: 'dshtunnel-card dshtunnel-hero' },
        h(
          'div',
          { className: 'dshtunnel-hero-copy' },
          h('div', { className: 'dshtunnel-eyebrow' }, t('connection')),
          h(
            'div',
            { className: 'dshtunnel-hero-line', role: 'status', 'aria-live': 'polite' },
            h('span', { className: `dshtunnel-orb ${tone}` }),
            status,
          ),
          h('p', { className: 'dshtunnel-muted' }, detail),
          h(
            'div',
            { className: 'dshtunnel-facts' },
            h(Fact, {
              key: 'endpoint',
              label: t('endpoint'),
              value: connected && snapshot.port ? `127.0.0.1:${snapshot.port}` : '—',
            }),
            h(Fact, { key: 'exit', label: t('exitIp'), value: snapshot.exitIp || '—' }),
            h(Fact, { key: 'core', label: t('coreVersion'), value: snapshot.coreVersion || '—' }),
          ),
        ),
        h('div', { className: 'dshtunnel-hero-actions' }, ...actions),
        // 说明文字放在整张卡片底部、横跨整行：塞进上面那列会把按钮一起
        // 撑宽（列宽由最宽的子元素决定），用户看到的就是两个巨大的按钮。
        h('p', { className: 'dshtunnel-autoconnect-note' }, t('autoConnectNote')),
      );
    }

    function Alerts({
      t,
      error,
      notice,
      egress,
      egressFailed,
      dismissedEgress,
      onDismissEgress,
      onDismissError,
      onDismissNotice,
    }) {
      return [
        // 已连接但出口检测失败：连接状态保留（内核确实起来了），但必须让用户
        // 看到「流量可能出不去」。自动连接场景下用户不在设置页，这条提示是
        // 他打开设置页后唯一能发现「绿灯但打不开网页」的地方。
        // 允许关闭：文案本身就说「可忽略本提示」，不能给一个关不掉、又必然
        // 无法通过「测试出口」消除的黄条。
        egressFailed && dismissedEgress !== (egress.message ?? '')
          ? h(
              'div',
              { className: 'dshtunnel-alert warn', key: 'egress', role: 'status', 'aria-live': 'polite' },
              h('span', null, h('b', null, `${t('egressWarningTitle')}: `), egress.message),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => onDismissEgress(egress.message ?? ''),
                  'aria-label': t('dismiss'),
                },
                '×',
              ),
            )
          : null,
        error
          ? h(
              'div',
              { className: 'dshtunnel-alert error', key: 'error', role: 'alert' },
              h('span', null, h('b', null, `${t('errorTitle')}: `), error),
              h('button', { type: 'button', onClick: onDismissError, 'aria-label': t('dismiss') }, '×'),
            )
          : null,
        notice
          ? h(
              'div',
              { className: 'dshtunnel-alert notice', key: 'notice', role: 'status', 'aria-live': 'polite' },
              h('span', null, h('b', null, `${t('noticeTitle')}: `), notice),
              h('button', { type: 'button', onClick: onDismissNotice, 'aria-label': t('dismiss') }, '×'),
            )
          : null,
      ];
    }

    function SubscriptionCard({
      t,
      snapshot,
      inputMode,
      urlDraft,
      yamlDraft,
      busy,
      working,
      connected,
      userinfo,
      traffic,
      onModeChange,
      onUrlDraftChange,
      onYamlDraftChange,
      onSaveSubscription,
      onImportYaml,
      onClearSubscription,
      onToggleAllowInsecure,
      onToggleIpv6,
    }) {
      return h(
        'section',
        { className: 'dshtunnel-card' },
        h(
          'div',
          { className: 'dshtunnel-card-head' },
          h(
            'div',
            null,
            h('h2', null, t('subscriptionTitle')),
            h('p', null, t(inputMode === 'yaml' ? 'yamlHint' : 'subscriptionHint')),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, marginBottom: 12 } },
          ...['url', 'yaml'].map((mode) => h('button', {
            key: mode,
            type: 'button',
            'aria-pressed': inputMode === mode,
            className: `dshtunnel-btn${inputMode === mode ? ' primary' : ''}`,
            disabled: working,
            onClick: () => onModeChange(mode),
          }, t(mode === 'yaml' ? 'yamlMode' : 'urlMode'))),
        ),
        inputMode === 'yaml' ? h(
          'div',
          null,
          h('textarea', {
            className: 'dshtunnel-input',
            rows: 12,
            style: { width: '100%', height: 240, padding: 12, resize: 'vertical', fontFamily: 'monospace' },
            'aria-label': t('yamlMode'),
            placeholder: t('yamlPlaceholder'),
            spellCheck: false,
            autoComplete: 'off',
            value: yamlDraft,
            disabled: connected || working,
            onChange: (event) => onYamlDraftChange(event.target.value),
          }),
          h('p', { className: 'dshtunnel-muted' }, t('yamlPrivacy')),
          h(
            'button',
            {
              type: 'button',
              className: 'dshtunnel-btn primary',
              style: { marginTop: 10 },
              disabled: connected || working || !yamlDraft.trim(),
              onClick: onImportYaml,
            },
            t(busy === 'import' ? 'importing' : 'importYaml'),
          ),
        ) : h(
          'div',
          { className: 'dshtunnel-inputrow' },
          h('input', {
            className: 'dshtunnel-input',
            type: 'url',
            inputMode: 'url',
            'aria-label': t('subscriptionUrlLabel'),
            autoComplete: 'off',
            spellCheck: false,
            // 输入框现在是空的，用户需要知道订阅其实已经保存了。
            placeholder: snapshot?.subscription?.hasSubscription
              ? `${t('subscriptionSavedHint')} ${snapshot.subscription.url}`
              : t('subscriptionPlaceholder'),
            value: urlDraft,
            disabled: connected || working,
            onChange: (event) => onUrlDraftChange(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') onSaveSubscription();
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dshtunnel-btn primary',
              disabled: connected || working || urlDraft.trim() === '',
              onClick: onSaveSubscription,
            },
            busy === 'subscribe' ? t('updating') : t('saveSubscription'),
          ),
        ),
        h(
          'div',
          { className: 'dshtunnel-meta' },
          h('span', null, h('b', null, String(snapshot.subscription.nodeCount)), ` ${t('nodes')}`),
          snapshot.subscription.updatedAt
            ? h('span', null, `${t('updatedAt')} `, h('b', null, formatDate(snapshot.subscription.updatedAt)))
            : null,
          userinfo?.expire ? h('span', null, `${t('expiresAt')} `, h('b', null, formatExpiry(userinfo.expire))) : null,
          h('span', null, `${t('traffic')} `, h('b', null, traffic)),
          snapshot.subscription.nodeCount > 0 && !connected
            ? h(
                'button',
                { type: 'button', className: 'dshtunnel-btn link', disabled: working, onClick: onClearSubscription },
                t('clearSubscription'),
              )
            : null,
        ),
        h(
          'div',
          { className: 'dshtunnel-meta dshtunnel-allowinsecure' },
          h(
            'label',
            { className: 'dshtunnel-switch' },
            h('input', {
              type: 'checkbox',
              checked: snapshot.subscription.allowInsecure === true,
              disabled: connected || working,
              onChange: (event) => onToggleAllowInsecure(event.target.checked),
            }),
            h('span', { className: 'dshtunnel-switch-label' }, t('allowInsecure')),
          ),
          h('span', { className: 'dshtunnel-muted' }, t('allowInsecureHint')),
        ),
        // IPv6 是全局开关：打开后普通域名的 AAAA 解析也会启用。让用户自己
        // 决定，而不是由订阅里是否存在 IPv6 节点替他决定。
        h(
          'div',
          { className: 'dshtunnel-meta dshtunnel-ipv6' },
          h(
            'label',
            { className: 'dshtunnel-switch' },
            h('input', {
              type: 'checkbox',
              checked: snapshot.subscription.ipv6 === true,
              disabled: connected || working,
              onChange: (event) => onToggleIpv6(event.target.checked),
            }),
            h('span', { className: 'dshtunnel-switch-label' }, t('ipv6')),
          ),
          h('span', { className: 'dshtunnel-muted' }, t('ipv6Hint')),
        ),
        snapshot.subscription.warnings?.length
          ? h(
              'div',
              { className: 'dshtunnel-warn' },
              snapshot.subscription.warnings.map((warning) => h('div', { key: warning }, warning)),
            )
          : null,
        !snapshot.coreAvailable
          ? h('div', { className: 'dshtunnel-meta' }, h('span', null, t('firstRunNote')))
          : null,
        // coreAvailable 只说明文件在。校验失败 / 自定义内核未校验这两种情况
        // 必须显式说明，否则「文件存在」会被读成「内核可用」，而真正的原因
        // （校验没过）要等用户点连接才以一条报错出现。
        snapshot.coreVerified === false
          ? h(
              'div',
              { className: 'dshtunnel-warn', key: 'core-verify-failed' },
              h('span', null, t('coreVerifyFailed')),
            )
          : snapshot.coreVerified === null && snapshot.coreCustom === true
            ? h(
                'div',
                { className: 'dshtunnel-meta', key: 'core-unverified' },
                h('span', null, t('coreUnverified')),
              )
            : snapshot.coreVerified === true
              ? h(
                  'div',
                  { className: 'dshtunnel-meta', key: 'core-verified' },
                  h('span', null, t('coreVerifiedNote')),
                )
              : null,
      );
    }

    function NodesCard({
      t,
      snapshot,
      nodes,
      visibleNodes,
      connected,
      working,
      busy,
      filter,
      delays,
      onFilterChange,
      onSelectNode,
      onLatencyAll,
      onLatencyOne,
    }) {
      return h(
        'section',
        { className: 'dshtunnel-card' },
        h(
          'div',
          { className: 'dshtunnel-card-head' },
          h('div', null, h('h2', null, t('nodeTitle')), h('p', null, t('nodeHint'))),
          nodes.length > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dshtunnel-btn',
                  disabled: working || !connected,
                  onClick: onLatencyAll,
                },
                busy === 'latency:all' ? t('testing') : t('testAll'),
              )
            : null,
        ),
        nodes.length === 0
          ? h(
              'div',
              { className: 'dshtunnel-empty' },
              h('strong', null, t('noNodes')),
              h('p', null, t('noNodesHint')),
              h(
                'div',
                { className: 'dshtunnel-steps' },
                [t('firstStep'), t('secondStep'), t('thirdStep')].map((label, index) =>
                  h('span', { className: 'dshtunnel-step', key: label }, h('i', null, String(index + 1)), label),
                ),
              ),
            )
          : h(
              'div',
              null,
              h('input', {
                className: 'dshtunnel-input',
                type: 'search',
                placeholder: t('searchPlaceholder'),
                value: filter,
                onChange: (event) => onFilterChange(event.target.value),
                'aria-label': t('searchPlaceholder'),
              }),
              h(
                'div',
                { className: 'dshtunnel-list' },
                visibleNodes.length === 0
                  ? h('p', { className: 'dshtunnel-muted' }, t('filterEmpty'))
                  : visibleNodes.map((node) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        key: node.name,
                        className: [
                          'dshtunnel-node',
                          node.name === snapshot.selected ? 'selected' : '',
                          node.hidden ? 'hidden' : '',
                        ].filter(Boolean).join(' '),
                        disabled: working || node.hidden === true,
                        onClick: () => onSelectNode(node),
                        onDoubleClick: () => onLatencyOne(node),
                        title: node.hidden ? t('nodeHidden') : `${node.name} — ${t('selectNode')}`,
                        'aria-pressed': node.name === snapshot.selected,
                      },
                      h('span', { className: 'dshtunnel-radio' }),
                      h('span', { className: 'dshtunnel-node-name' }, node.name),
                      h('span', { className: 'dshtunnel-type' }, node.type),
                      node.insecure
                        ? h('span', { className: 'dshtunnel-insecure', title: t('insecureNode') }, '!')
                        : null,
                      h(
                        'span',
                        { className: `dshtunnel-delay ${delayClass(delays[node.name])}` },
                        busy === `latency:${node.name}` ? '…' : formatDelay(delays[node.name]),
                      ),
                    ),
                  ),
              ),
            ),
      );
    }

    function DirectHostsCard({
      t,
      snapshot,
      directDraft,
      connected,
      working,
      busy,
      onDirectDraftChange,
      onAddDirectHost,
      onRemoveDirectHost,
    }) {
      return h(
        'section',
        { className: 'dshtunnel-card' },
        h(
          'div',
          { className: 'dshtunnel-card-head' },
          h(
            'div',
            null,
            h('h2', null, t('directListTitle')),
            h('p', null, t('directListHint')),
          ),
        ),
        h(
          'div',
          { className: 'dshtunnel-inputrow' },
          h('input', {
            className: 'dshtunnel-input',
            type: 'text',
            autoComplete: 'off',
            spellCheck: false,
            'aria-label': t('directHostLabel'),
            placeholder: t('directPlaceholder'),
            value: directDraft,
            disabled: connected || working,
            onChange: (event) => onDirectDraftChange(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') onAddDirectHost();
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dshtunnel-btn primary',
              disabled: connected || working || directDraft.trim() === '',
              onClick: onAddDirectHost,
            },
            busy === 'direct' ? t('updating') : t('directAdd'),
          ),
        ),
        (snapshot.directHosts ?? []).length === 0
          ? h('p', { className: 'dshtunnel-muted' }, t('directEmpty'))
          : h(
              'div',
              { className: 'dshtunnel-meta dshtunnel-directlist' },
              ...(snapshot.directHosts ?? []).map((entry) =>
                h(
                  'span',
                  { className: 'dshtunnel-step', key: entry },
                  h('code', null, entry),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dshtunnel-btn link',
                      disabled: connected || working,
                      onClick: () => onRemoveDirectHost(entry),
                      'aria-label': t('directRemove'),
                    },
                    '×',
                  ),
                ),
              ),
            ),
        h('p', { className: 'dshtunnel-muted' }, t('directNote')),
      );
    }

    function ScopeFooter({ t }) {
      return h(
        'div',
        { className: 'dshtunnel-scope' },
        h(
          'svg',
          { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'M12 3.5 5.5 6v5.4c0 4.1 2.7 7.7 6.5 9.1 3.8-1.4 6.5-5 6.5-9.1V6L12 3.5Z', stroke: 'var(--dsw-alias-label-secondary)', strokeWidth: 1.6, strokeLinejoin: 'round' }),
          h('path', { d: 'm9.2 12 1.9 1.9 3.8-4.2', stroke: 'var(--dsw-alias-state-success-primary)', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        ),
        h(
          'div',
          null,
          h('strong', null, t('scopeTitle')),
          h('p', null, t('scopeBody')),
          h('p', null, t('securityNote')),
        ),
      );
    }

    function Section(props) {
      const [snapshot, setSnapshot] = useState(null);
      const [urlDraft, setUrlDraft] = useState('');
      const [inputMode, setInputMode] = useState('url');
      const [yamlDraft, setYamlDraft] = useState('');
      const [busy, setBusy] = useState('');
      // busy 只存 label 不够：两次同名 connect 无法区分，旧回包会把新请求的
      // busy 清掉（取消后立刻重连就是这个场景，B1）。每次操作再带一个自增 token。
      const [busyTicket] = useState(() => ({ current: 0 }));
      // 首次加载错误与操作错误分开：前者在拿到任意快照后必须清掉，
      // 否则页面已正常、顶部还挂着「操作失败」（B2）。
      const [loadingError, setLoadingError] = useState('');
      // 完成提示要记录来源：连接成功/断开提示必须随后端状态变化失效（B2）。
      const [noticeMeta] = useState(() => ({ kind: '' }));
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [filter, setFilter] = useState('');
      const [delays, setDelays] = useState({});
      const [directDraft, setDirectDraft] = useState('');
      // 出口失败横幅的关闭状态：记住被关掉的那条 message，探测结果变化后
      // （message 变了）重新出现；连接恢复后清空。
      const [dismissedEgress, setDismissedEgress] = useState('');
      const getLocale = props.locale?.get;
      const subscribeLocale = props.locale?.subscribe;
      const [activeLocale, setActiveLocale] = useState(() => getLocale?.().active ?? 'zh');

      useEffect(() => {
        if (typeof subscribeLocale !== 'function' || typeof getLocale !== 'function') return undefined;
        return subscribeLocale(() => setActiveLocale(getLocale().active));
      }, [getLocale, subscribeLocale]);

      const t = (key) => {
        const table = activeLocale === 'en' ? en : zh;
        return table[key] ?? en[key] ?? key;
      };

      useEffect(() => {
        let alive = true;
        request('state')
          .then((data) => {
            if (!alive) return;
            setSnapshot(data.state);
            // 这个值是脱敏后的展示值，不能当真实地址回填：拿它去请求必然失败，
            // 而用户手里那份真链接会被这把假值顶掉。
            setUrlDraft('');
          })
          .catch((reason) => {
            if (alive) setLoadingError(reason.message);
          });
        return () => {
          alive = false;
        };
      }, []);

      const phase = snapshot?.phase || 'idle';
      const connected = snapshot?.connected === true;
      // 连接建立后后端会补一次出口探测：内核和代理组就绪不代表节点真的能
      // 把流量带出去（IPv6 字面量节点 + 未开 IPv6 就是「绿灯但全 502」）。
      // 失败不改变 connected，只把界面从「已连接」降级成「出口异常」。
      const egress = snapshot?.egress || {};
      const egressFailed = connected && egress.status === 'failed';
      const egressChecking = connected && egress.status === 'checking';
      useEffect(() => {
        if (snapshot === null) return;
        // 后端自己变化（崩溃、自动连接）时，旧的「完成」提示可能和
        // 当前状态相反：绿色「已连接」不能挂在「需要处理」旁边（B2）。
        // 已断开提示在后台自动进入连接阶段（preparing/downloading/starting）时
        // 必须失效，否则旧的「已断开」会与「正在准备…」同屏（R-10）。
        const reconnecting = CONNECTING_PHASES.includes(snapshot.phase);
        if ((noticeMeta.kind === 'connected' && snapshot.connected !== true)
          || (noticeMeta.kind === 'disconnected' && (snapshot.connected === true || reconnecting))
          || snapshot.phase === 'error') {
          noticeMeta.kind = '';
          setNotice('');
        }
      }, [snapshot?.phase, snapshot?.connected]);

      useEffect(() => {
        // 连接/探测恢复后清空关闭状态：下一次失败即使文案相同也要重新出现。
        if (!egressFailed) setDismissedEgress('');
      }, [egressFailed]);
      // 自动连接是**后端**发起的：busy 一直是空的，但后端确实在 preparing /
      // downloading / starting。只看 busy 决定要不要轮询，会让设置页停在打开
      // 那一刻的进度文案上 —— 首次连接要 1~2 分钟，用户会以为卡死。
      const backendConnecting = CONNECTING_PHASES.includes(phase);

      useEffect(() => {
        // 页面必须能发现「后端自己变了」：其他页面调用 connect/disconnect、内核崩溃、
        // 自动连接在 1.2s 延迟窗口内完成 —— 这些都不会改变本组件的 busy，也不能
        // 指望上一份快照里已经出现 preparing。所以始终保留心跳；忙态/探测中加快。
        const fast = busy === 'connect' || busy === 'disconnect' || backendConnecting || egressChecking;
        const intervalMs = fast ? 700 : 2000;
        const timer = setInterval(() => {
          request('state')
            .then((data) => { setSnapshot(data.state); setLoadingError(''); })
            .catch(() => {});
        }, intervalMs);
        return () => clearInterval(timer);
      }, [busy, backendConnecting, egressChecking]);

      const working = busy !== '';
      // 首次连接需要先准备路由数据库（多达几十 MB），
      // 内核在那之后才能启动，所以它会合理地停留在 `preparing` 状态
      // 一段时间。提前把这一点说清楚，对盯着加载动画的人来说，就是“正在工作”
      // 与“卡住了”的区别。
      const firstRun = snapshot?.geodataReady === false;
      const status = connectionStatus(phase, connected, egressFailed, firstRun, t);
      const tone = connectionTone(phase, connected, egressFailed);
      const badge = connectionBadge(phase, connected, egressFailed, tone, t);

      const nodes = snapshot?.nodes || [];
      const visibleNodes = useMemo(() => {
        const query = filter.trim().toLowerCase();
        if (query === '') return nodes;
        return nodes.filter((node) => (
          node.name.toLowerCase().includes(query) || node.type.toLowerCase().includes(query)
        ));
      }, [nodes, filter]);

      function showNotice(text, kind = '') {
        noticeMeta.kind = text === '' ? '' : kind;
        setNotice(text);
      }

      async function perform(label, operation) {
        const ticket = ++busyTicket.current;
        setBusy(label);
        setError('');
        showNotice('');
        try {
          const data = await operation();
          if (data?.state) setSnapshot(data.state);
          return data;
        } catch (reason) {
          // 用户取消不是操作失败：后端已把 phase 置 idle、lastError 清空，
          // 前端只应保留「已断开」的绿色提示，不能再弹红色错误条。
          const code = reason instanceof Error ? reason.code : undefined;
          if (code !== 'tunnel-cancelled') {
            setError(reason instanceof Error ? reason.message : String(reason));
          }
          return null;
        } finally {
          // 只有「发起它的那次操作仍是最后一次操作」才清 busy：同名 connect
          // 的旧回包不能把新 connect 的按钮状态清掉。
          setBusy((current) => (busyTicket.current === ticket && current === label ? '' : current));
        }
      }

      async function saveSubscription() {
        if (urlDraft.trim() === '') {
          setError(t('urlRequired'));
          return;
        }
        if (connected) {
          setError(t('updateNeedsDisconnect'));
          return;
        }
        const data = await perform('subscribe', () => request('subscribe', { url: urlDraft.trim() }));
        if (data) {
          setUrlDraft('');
          showNotice(`${t('subscriptionSaved')} ${data.state.subscription.nodeCount} ${t('nodes')}`);
        }
      }

      async function importYaml() {
        if (!yamlDraft.trim()) { setError(t('yamlRequired')); return; }
        if (connected || working) return;
        const data = await perform('import', () => request('import', { content: yamlDraft }));
        if (data) {
          setYamlDraft('');
          setUrlDraft('');
          setDelays({});
          showNotice(`${t('configImported')} ${data.state.subscription.nodeCount} ${t('nodes')}`);
        }
      }

      async function connect() {
        const data = await perform('connect', () => request('connect'));
        if (!data) return;
        showNotice(t('connectedNotice'), 'connected');
        // 出口检测由后端在 connect 成功后的 startEgressProbe() 负责：前端不能再
        // 额外 request('test')。两次检测会互相作废（testEgress 一进来就递增
        // egressEpoch），外网请求翻倍（全失败时 6 次请求、最坏 60s），而且前端
        // 的 test 会把 busy 置成「测试中」、失败时再弹一条与黄色降级提示矛盾的
        // 红色「操作失败」。后端探测结果随下一次状态轮询进入本组件。
      }

      async function disconnect() {
        const data = await perform('disconnect', () => request('disconnect'));
        if (data) showNotice(t('disconnectedNotice'), 'disconnected');
      }

      async function selectNode(node) {
        const data = await perform(`select:${node.name}`, () => request('select', { name: node.name }));
        if (data) showNotice(`${t('nodeSelected')} ${node.name}`);
      }

      async function testExit() {
        const data = await perform('test', () => request('test'));
        if (data) showNotice(`${t('exitResult')} ${data.ip}`);
      }

      async function latencyAll() {
        const data = await perform('latency:all', () => request('latency'));
        if (data) {
          setDelays((current) => ({ ...current, ...data.results }));
          showNotice(t('latencyDone'));
        }
      }

      async function latencyOne(node) {
        const data = await perform(`latency:${node.name}`, () => request('latency', { name: node.name }));
        if (data) setDelays((current) => ({ ...current, ...data.results }));
      }

      async function clearSubscription() {
        if (connected) {
          setError(t('clearNeedsDisconnect'));
          return;
        }
        if (!window.confirm(t('clearConfirm'))) return;
        const data = await perform('clear', () => request('clear'));
        if (data) {
          setUrlDraft('');
          setYamlDraft('');
          setDelays({});
          showNotice(t('subscriptionCleared'));
        }
      }

      async function addDirectHost() {
        const raw = directDraft.trim();
        if (raw === '') return;
        if (connected) {
          setError(t('directNeedsDisconnect'));
          return;
        }
        const current = snapshot?.directHosts ?? [];
        // 宿主负责判断什么样的条目才有效，浏览器不会
        // 抢先做猜测。
        //
        // 早先的版本在这里用自己的一套正则又实现了一遍校验，
        // 两者很快就出现了偏差："999.1.1.1" 和 "1.2.3.4/99"
        // 能通过浏览器，却被宿主丢弃（用户看到“已添加”，
        // 实际上什么也没出现），而 "2001:db8::1" —— 一个完全合法的裸
        // IPv6 地址 —— 还没到宿主就被浏览器拒绝了。
        // 同一条规则有两份实现，就有两次出错的机会；
        // 把校验集中在一处，才是防止问题重演的办法。
        //
        // 所以请求会带上候选列表，由宿主过滤，
        // 返回的回复才是事实。如果条目没有被保留，就直说，
        // 而不是报告成功。
        const data = await perform('direct', () =>
          request('setDirectHosts', { directHosts: [...current, raw], entry: raw }),
        );
        if (!data) return;
        const result = data.directResult;
        if (result !== undefined) {
          if (result?.reason === 'duplicate') {
            setError(t('directDuplicate'));
            return;
          }
          if (result?.reason === 'invalid') {
            setError(t('directInvalid'));
            return;
          }
          if (result?.reason === 'limit') {
            setError(t('directLimit'));
            return;
          }
          if (result?.reason !== 'added') {
            setError(t('directInvalid'));
            return;
          }
          setDirectDraft('');
          showNotice(t('directSaved'));
          return;
        }
        // 旧后端不返回 directResult：按返回的最终名单兜底，让正常添加、重复与
        // 前导点归一化保持正确；旧后端无法区分“已满”和“格式无效”。
        const accepted = Array.isArray(data.state?.directHosts) ? data.state.directHosts : [];
        const normalized = raw.replace(/^\./, '');
        if (!accepted.includes(normalized)) {
          setError(t('directInvalid'));
          return;
        }
        const alreadyListed = current.some(
          (item) => typeof item === 'string' && item.trim().replace(/^\./, '') === normalized,
        );
        if (alreadyListed) {
          setError(t('directDuplicate'));
          return;
        }
        setDirectDraft('');
        showNotice(t('directSaved'));
      }

      async function removeDirectHost(entry) {
        if (connected) {
          setError(t('directNeedsDisconnect'));
          return;
        }
        const current = snapshot?.directHosts ?? [];
        const data = await perform('direct', () =>
          request('setDirectHosts', { directHosts: current.filter((item) => item !== entry) }),
        );
        if (data) showNotice(t('directSaved'));
      }

      async function toggleIpv6(next) {
        if (connected) {
          setError(t('updateNeedsDisconnect'));
          return;
        }
        const data = await perform('ipv6', () => request('setIpv6', { ipv6: next }));
        if (data) showNotice(next ? t('ipv6On') : t('ipv6Off'));
      }

      async function toggleAutoConnect(next) {
        const data = await perform('autoConnect', () => request('setAutoConnect', { autoConnect: next }));
        if (data) showNotice(next ? t('autoConnectOn') : t('autoConnectOff'));
      }

      async function toggleAllowInsecure(next) {
        if (connected) {
          setError(t('updateNeedsDisconnect'));
          return;
        }
        const data = await perform('setAllowInsecure', () => request('setAllowInsecure', { allowInsecure: next }));
        if (data) showNotice(next ? t('allowInsecureOn') : t('allowInsecureOff'));
      }

      // 首次 state 失败时不要只剩一句错误：后端可能只是还没起来/瞬时失败，
      // 给一个重试入口，用户不必关掉设置页再打开。
      async function reloadSnapshot() {
        setError('');
        try {
          const data = await request('state');
          setSnapshot(data.state);
          // 重试成功也必须清掉首次加载错误（ISSUE-09.4）：它虽然已随加载页隐藏，
          // 但残留在状态里，未来 snapshot 回到 null 或复用 loadingError 时会显示旧错。
          setLoadingError('');
        } catch (reason) {
          // 加载页的重试失败属于加载错误，不能写进操作错误条：否则后续心跳
          // 成功只清 loadingError，正常页面会长期残留红色「操作失败」（R-09）。
          setLoadingError(reason instanceof Error ? reason.message : String(reason));
        }
      }

      const shell = (children) => h(
        'div',
        { className: 'dshtunnel-root' },
        h('style', { key: 'style' }, CSS),
        children,
      );

      if (snapshot === null) {
        return shell(
          h(
            'div',
            { className: 'dshtunnel-loading' },
            h('span', null, error || loadingError || t('loading')),
            (error || loadingError)
              ? h('button', { type: 'button', className: 'dshtunnel-btn', onClick: reloadSnapshot }, t('retry'))
              : null,
          ),
        );
      }

      const userinfo = snapshot.subscription.userinfo;
      const traffic = trafficSummary(userinfo, t);
      const detail = connectionDetail(phase, connected, egressFailed, snapshot.lastError, nodes.length > 0, t);

      return shell([
        h(PageHeader, { key: 'head', t, tone, badge }),
        h(ConnectionCard, {
          key: 'hero',
          t,
          snapshot,
          connected,
          tone,
          status,
          detail,
          busy,
          backendConnecting,
          working,
          nodeCount: nodes.length,
          onDisconnect: disconnect,
          onConnect: connect,
          onTestExit: testExit,
          onToggleAutoConnect: toggleAutoConnect,
        }),
        h(Alerts, {
          key: 'alerts',
          t,
          error,
          notice,
          egress,
          egressFailed,
          dismissedEgress,
          onDismissEgress: setDismissedEgress,
          onDismissError: () => setError(''),
          onDismissNotice: () => showNotice(''),
        }),
        h(SubscriptionCard, {
          key: 'subscription',
          t,
          snapshot,
          inputMode,
          urlDraft,
          yamlDraft,
          busy,
          working,
          connected,
          userinfo,
          traffic,
          onModeChange: setInputMode,
          onUrlDraftChange: setUrlDraft,
          onYamlDraftChange: setYamlDraft,
          onSaveSubscription: saveSubscription,
          onImportYaml: importYaml,
          onClearSubscription: clearSubscription,
          onToggleAllowInsecure: toggleAllowInsecure,
          onToggleIpv6: toggleIpv6,
        }),
        h(NodesCard, {
          key: 'nodes',
          t,
          snapshot,
          nodes,
          visibleNodes,
          connected,
          working,
          busy,
          filter,
          delays,
          onFilterChange: setFilter,
          onSelectNode: selectNode,
          onLatencyAll: latencyAll,
          onLatencyOne: latencyOne,
        }),
        h(DirectHostsCard, {
          key: 'direct',
          t,
          snapshot,
          directDraft,
          connected,
          working,
          busy,
          onDirectDraftChange: setDirectDraft,
          onAddDirectHost: addDirectHost,
          onRemoveDirectHost: removeDirectHost,
        }),
        h(ScopeFooter, { key: 'scope', t }),
      ]);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () =>
            ctx.locale.register(NS, {
              en,
              zh,
            }),
          'tunnel: dictionaries',
        );
        const t = ctx.locale.bind(NS);
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'tunnel-connect',
                  order: 17,
                  label: () => t('nav'),
                  locale: NS,
                  inject: () => ({
                    locale: {
                      get: () => ctx.locale.getSnapshot(),
                      subscribe: (listener) => ctx.locale.subscribe(listener),
                    },
                  }),
                },
                Section,
              ),
            ),
          'tunnel: settings section',
        );
      },
    };
  },
});
