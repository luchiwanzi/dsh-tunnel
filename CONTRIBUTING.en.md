# Contributing to DSH Tunnel

Thanks for your interest in improving DSH Tunnel. It is a plain JavaScript (native ESM) plugin for DeepSeek Harness with **no build step**: `index.js`, `client.js` and `lib/` in this repository are the code that actually runs.

This guide covers how to report problems, set up a local environment, write tests, and the boundaries you need to respect when opening a Pull Request. By contributing, you agree to license your contribution under the [MIT License](LICENSE).

**Language:** [简体中文](CONTRIBUTING.md) · English

## Contents

- [Before you start](#before-you-start)
- [Reporting issues](#reporting-issues)
- [Development setup](#development-setup)
- [Repository layout](#repository-layout)
- [Boundaries you must not cross](#boundaries-you-must-not-cross)
- [Writing tests](#writing-tests)
- [Change conventions](#change-conventions)
- [Commits and pull requests](#commits-and-pull-requests)
- [License](#license)
- [Pre-submit checklist](#pre-submit-checklist)

## Before you start

- **Small changes** (typos in docs, extra tests, obvious bug fixes) can go straight to a PR.
- **Larger changes** (new config options, settings-page interaction changes, upgrading the core, reordering routing rules, changes to security checks) — please open an Issue first describing the use case and your plan, so you don't write something that has to be thrown away.
- **Security-related changes** (SSRF guard, core verification, credential redaction, redirect policy) need extra care: explain the threat model in the PR description and why the change does not weaken existing protection, and add regression tests.

## Reporting issues

Search existing issues before filing a new one. When opening an issue, include:

- DSH version, plugin version, OS (Windows / macOS / Linux) and Node version;
- how the subscription was provided and in what format (subscription URL / pasted YAML / Base64 / node links / v2rayN link) — **never paste a real subscription URL**;
- reproduction steps, expected result and actual result;
- sanitized error output or logs;
- relevant settings: whether you configured direct hosts, enabled IPv6, allowed insecure nodes, set any `DSH_TUNNEL_*` environment variables, and whether you tried **Test exit**.

**Not sure how to write all this?** The easiest path is to let an AI collect it and draft the issue or PR for you. Copy the prompt below into your coding assistant (it only needs access to your local terminal and repository), replace the angle-bracket placeholders, and send it. It will gather the details locally, run a redaction self-check, and hand back something you can paste as-is.

Draft an issue:

```text
I want to file a bug issue for https://github.com/luchiwanzi/dsh-tunnel. Please gather the information and draft it for me, in English:
1. Check my local environment: OS (Windows / macOS / Linux), Node version, DSH version, installed @wanziya/dsh-tunnel version.
2. Read ~/.dsh/tunnel/state.json and extract only non-sensitive fields relevant to troubleshooting: number of nodes, whether the selected node exists, whether ipv6 / allowInsecure / autoConnect are enabled, and the directHosts list. Do not output any subscription URL, token, password, node address or server information.
3. Check whether GeoSite.dat / GeoIP.dat exist, and whether DSH_TUNNEL_DATA_DIR, DSH_TUNNEL_CORE_PATH or DSH_TUNNEL_GEODATA_DIR are set (answer only whether they are set and their paths).
4. Search existing issues at https://github.com/luchiwanzi/dsh-tunnel/issues to confirm this is not a duplicate.
5. Draft the body under these headings: Environment, Problem description, Steps to reproduce, Expected result, Actual result, Troubleshooting already tried (Test exit, direct hosts, etc.), Sanitized logs or errors.
6. Before giving it to me, self-check: the text must not contain any subscription URL, token, password or full node details, nor raw state.json / config.yaml. Write "to be filled in" for anything uncertain; do not invent facts.
My problem: <describe the symptom, error messages and roughly when it started; include screenshot paths if any>
```

Draft a PR:

```text
I want to open a Pull Request for https://github.com/luchiwanzi/dsh-tunnel. First read CONTRIBUTING.md and CONTRIBUTING.en.md at the repository root, then help me with the following, in English:
1. Explain what problem the change solves and whether an issue should be opened for discussion first.
2. Self-check against "Boundaries you must not cross" in CONTRIBUTING.en.md: system networking, model tool registration, credential redaction, SSRF protection, core and geodata SHA256 pins, the data directory, read-only config while connected, Windows compatibility.
3. Check the synchronization points: package.json name stays consistent with cordis.patch.yml and the id in client.js; any new host service used by client.js is added to dsh.client.inject; user-visible changes update README.md / README.en.md; UI strings update locale/zh.json and locale/en.json; any new published file is added to files in package.json.
4. Add or update tests: unit tests (test/<module>.test.js) for pure logic, test/*.behavior.test.js using boot() from test/helpers/tunnel-harness.js for lifecycle behavior. Never access the real internet or start a real mihomo in tests.
5. Run pnpm lint and pnpm test and paste the real output; fix failures until they pass.
6. Do not modify version in package.json, do not touch badges/ or downloads-history.csv, and do not commit any subscription, token, state.json or config.yaml.
7. Draft the PR title and description: summary of changes, related issue, behavioral and security impact, how it was tested (commands run and results, whether it was verified in a real DSH, OS and DSH version), placeholder for UI screenshots.
8. Finally check the diff: no credentials, and no files unrelated to this change.
My change: <describe what changed, why, and the related issue number if any>
```

**Do not post any of the following:** real subscription URLs, tokens, node passwords, raw `state.json` or `config.yaml` (the latter contains node credentials and the current core API secret). They can be retained indefinitely by search engines, mirrors, or notification bots.

### Security vulnerabilities

**Do not open a public issue for a security vulnerability.** Open an issue that contains **no exploit details** and ask the maintainers for a private channel.

Areas of particular interest include, but are not limited to: bypasses of the SSRF guard (redirects, DNS rebinding, IPv6, cloud metadata addresses), bypasses of the SHA256 verification for the core or geodata, incomplete credential redaction, injection in the settings page, unauthorized writes to the data directory, and any behavior that modifies system network settings.

## Development setup

You need **Node.js 22** and **pnpm 9** (matching CI). The minimum Node version at runtime is governed by the current DSH `engines`; the connection path uses `AbortSignal.any` / `AbortSignal.timeout`, so do not load it on older Node versions outside DSH's support matrix. CI runs the full test suite on both `ubuntu-latest` and `windows-latest`; both platforms must pass.

```bash
git clone https://github.com/luchiwanzi/dsh-tunnel.git
cd dsh-tunnel
pnpm install --frozen-lockfile

pnpm lint   # eslint .
pnpm test   # node --test "test/**/*.test.js"
```

There are no `build`, `typecheck` or formatting scripts. Everyday commands:

```bash
# run a single test file
node --test test/ssrf-guard.test.js

# filter tests by name
node --test --test-name-pattern "hostname" "test/**/*.test.js"
```

CI also runs a syntax check on each entry point and module (`node --check` accepts only one file at a time):

```bash
node --check index.js
node --check client.js
for file in lib/*.js; do node --check "$file"; done
```

To verify UI or connection behavior in a real DSH, install from your fork's branch into a dedicated profile so your daily profile is unaffected:

```bash
dsh plugin --profile <your-test-profile> add 'git+https://github.com/<your-account>/dsh-tunnel.git#<branch>'
```

Replace the angle-bracket placeholders with real values; single quotes are for bash / PowerShell — in cmd.exe use double quotes instead.

A real connection needs a working node and downloads roughly 27 MB of geodata on first connect, so **do not** put real connection tests into the automated suite.

## Repository layout

| Path | Purpose |
|---|---|
| `index.js` | Host side: plugin entry, management API, state read/write, connect/disconnect orchestration, serial task queue and lifecycle handling |
| `client.js` | Browser-side settings page, registered via `__ModuleLoader__.load({ id })`, using host `locale` and `settings` services |
| `lib/mihomo.js` | Generates the mihomo config (including direct rules), allocates ports, fetches / verifies / starts / probes the core and geodata |
| `lib/subscription.js` | Parses Clash / mihomo YAML, Base64 or plaintext node-link lists, and v2rayN single-node links |
| `lib/ssrf-guard.js`, `lib/pinned-fetch.js`, `lib/redirect-policy.js`, `lib/ip.js` | SSRF protection for subscription downloads: target checks, dialing only validated IPs, hop-by-hop redirect policy, IP classification |
| `lib/resolve.js` | Resolves proxy server addresses and pins AAAA-only IPv6 nodes into `hosts` |
| `lib/direct-hosts.js` | Validation and rule generation for direct-host entries, shared by the settings page and config generation |
| `lib/atomic-write.js` | Atomic file replacement: `rename` with retry backoff when the file is busy on Windows |
| `lib/vless.js`, `lib/notices.js` | VLESS Encryption parameter validation (so one bad node cannot break the whole config), connect-notice dedupe and append by pattern |
| `locale/zh.json`, `locale/en.json` | Plugin metadata strings (title and description); settings-page UI strings live inline in the en/zh dictionaries in `client.js` |
| `test/` | Unit tests and `*.behavior.test.js` behavior tests; `test/helpers/` holds the worker harness and fake core |
| `.github/workflows/ci.yml`, `publish.yml` | CI and release workflows |

## Boundaries you must not cross

Before changing any of the following, read the corresponding tests and implementation comments — many of these constraints are locked in by tests as executable invariants.

- **Do not touch system networking.** No system proxy, firewall, routing table or DNS changes, and no TUN adapter. The plugin works solely through DSH's process-level proxy policy and must restore the pre-connect state on disconnect.
- **Do not register model tools.** The plugin registers nothing with the host `tools` service; `inject` is fixed to `webServer`, `connection`, `subprocess`, locked by `test/agent-tool-removed.test.js`. Proxy operations live in the settings page only.
- **Do not leak user credentials.** State returned to the frontend must redact subscription URL query strings, embedded credentials, long path segments and some subdomain tokens; the frontend never shows node passwords; nodes with `skip-cert-verify` / `allowInsecure` (which produce a connect WARN) are hidden by default.
- **Subscription downloads use the safe path.** Once `lib/ssrf-guard.js` has validated a target, the request must dial the **validated IP**, never hand the hostname back to `fetch` for re-resolution (DNS rebinding); redirects are validated hop by hop with limits on hops and loops, and HTTPS → HTTP downgrades are rejected; loopback, private, link-local, cloud metadata and reserved addresses are refused.
- **Do not change pinned digests casually.** Do not edit `CORE_VERSION`, `GEODATA_COMMIT` or `GEODATA_SHA256` in `lib/mihomo.js` as a drive-by, and do not relax the refusal to start / download on verification failure. Upgrading the core or geodata is a standalone change that must update the exact `@pkgship/mihomo*` versions in `package.json`, the pins and the tests, and must be checked by a maintainer.
- **The data directory belongs to the plugin alone.** `~/.dsh/tunnel/` (or `DSH_TUNNEL_DATA_DIR`) may have its fixed-path `config.yaml` deleted on connect, disconnect, subscription clear, failed connect and uninstall. Never point it at a shared directory or another app's data directory, and never commit runtime data to the repository.
- **Configuration is read-only while connected.** Subscription, direct hosts, IPv6 and allow-insecure changes require disconnecting first; new options should follow the same pattern. Older state files may lack fields — treat missing fields as defaults rather than assuming they exist.
- **Windows matters as much as Linux.** Atomic state writes, file locking and `rename` retries have their own failure modes on Windows. Do not assume POSIX path separators, that `chmod` takes effect, or that an exited process releases its files immediately.

## Writing tests

Tests are the behavioral specification, not just regression protection.

- Use Node's built-in `node:test` and `node:assert/strict`. **Do not add a test framework.** Match the style of neighboring files (2-space indent, single quotes, semicolons, ESM).
- Test names may be Chinese or English; follow the file you are editing. Start each file with a comment explaining what behavior the tests lock in and why.
- **Pure logic modules** (parsing, IP checks, direct-host rules, redirect policy, atomic writes) get unit tests directly against the `lib/` exports, in `test/<module>.test.js`.
- **Network dependencies must be injectable.** For example `assertSafeTarget(url, { lookup })` lets tests inject the resolver. Never hit the real internet from tests; when you need an HTTP server, start one on loopback with port `0` (see `test/ssrf-guard.test.js`).
- **Changes touching the plugin lifecycle** (connect / disconnect, hot reload, unload, cancellation semantics, state-write races, auto-connect) belong in `test/*.behavior.test.js` and start the plugin through `boot()` in `test/helpers/tunnel-harness.js`:
  - Every case runs in its **own worker thread**. `index.js`'s runtime and `lib/mihomo.js`'s `DATA_DIR` are module-level state; two instances in one thread contaminate each other.
  - Cover post-connect paths with `fakeCore: true` (the fake core); do not start a real mihomo or hit the real network in tests.
  - Always `kill()` in a `finally` block so no worker is left behind holding the test process open.
  - Build races from the harness's existing injection knobs (delays, failure injection, `egress`, `rawState`, `stateWriteDelays`, …) rather than gambling on `setTimeout` timing.
- New regression tests should be able to fail on the old code: watch the test fail before the fix, then pass after it.
- Before changing config generation, packaging or frontend injection, read `test/packaging.test.js`, `test/mihomo.test.js` and `test/agent-tool-removed.test.js` — they lock the synchronization between files. New `lib/*.js` files are picked up by CI's syntax check automatically, but **any new file that must be published** has to be added to `files` in `package.json`.

## Change conventions

1. **Keep the identity in sync in three places.** `package.json`'s `name`, the `name` in `cordis.patch.yml`'s `insert` row, and `__ModuleLoader__.load({ id })` in `client.js` must all be the same package name (enforced by `test/packaging.test.js`).
2. **Declare host services completely.** Any host service newly used by `client.js` must be added to `dsh.client.inject` in `package.json`; keep the `./package.json` export in `exports`.
3. **Keep docs in sync.** User-visible behavior changes update both `README.md` and `README.en.md`; UI string changes update both `locale/zh.json` and `locale/en.json`. Security behaviors documented in the READMEs (SSRF protection, SHA256 verification, data directory, routing rule order, exit self-check) must match the code.
4. **Be restrained with dependencies.** Runtime dependencies are only `yaml` and the exactly pinned `@pkgship/mihomo` (plus platform optional packages). Adding or upgrading a runtime dependency requires explaining necessity, license and platform support in the PR, and updating `pnpm-lock.yaml` with pnpm 9 (CI uses `--frozen-lockfile`).
5. **Keep lint clean.** `pnpm lint` should report zero errors; the project's custom rules are currently warnings — please clear the ones you introduce. Write comments in Chinese (the codebase convention), focusing on "why" and constraints rather than restating the code.
6. **Do not touch the version, badges or data files.** Do not modify `version` in `package.json` in a PR, and do not hand-edit `badges/` or `downloads-history.csv` — a version change on `main` triggers the release, and that maintenance happens at release time (see "Download badge maintenance" in the README for the steps).
7. **Do not commit personal or runtime data.** No `.data/`, `state.json`, `config.yaml`, logs, real subscriptions or nodes. `.gitignore` already ignores `node_modules/`, `.data/`, `.env*` and logs.

## Commits and pull requests

- Branch off `main` in your fork; the target branch is `main`. Suggested branch names follow `<type>/<short-description>`, e.g. `fix/ssrf-redirect-loop`, `feat/direct-hosts-import`, `docs/contributing`.
- One PR, one topic. Do not mix refactoring with behavior changes; drive-by formatting belongs in its own commit or should be left out.
- Commit messages should say what changed and why. A PR description should include:
  - the related issue (e.g. `Fixes #123`);
  - a summary of the change and its behavioral / security impact;
  - the commands you actually ran and their results (`pnpm lint`, `pnpm test`), whether you verified in a real DSH, plus your OS and DSH version;
  - screenshots or recordings for UI changes.
- CI runs on every PR and must be green on Ubuntu and Windows with Node 22. Address review comments promptly and rebase to resolve conflicts, keeping history readable.
- Once merged, a PR lands on `main` as a merge commit and ships with the next version change.

## License

Source code in this project is under the [MIT License](LICENSE); the npm package shares the same source and license. By submitting a contribution you agree to license it under MIT.

The runtime dependency [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo) is independently released under **GPL-3.0-or-later** and runs as a separate process; it is not part of this repository's source. Do not inline mihomo source code into this repository.

---

## Pre-submit checklist

- [ ] `pnpm lint` reports no new errors or warnings
- [ ] `pnpm test` passes in full (Windows-specific paths have been considered where relevant)
- [ ] New behavior has tests, and every fix comes with a regression test that reproduces the original problem
- [ ] No changes to `version`, `badges/`, `downloads-history.csv`; no real subscriptions, tokens, `state.json` or `config.yaml` included
- [ ] User-visible changes update both `README.md` and `README.en.md`; UI strings update both locales
- [ ] New published files are added to `files` in `package.json`; package name / plugin id / `inject` stay consistent
- [ ] Security boundaries (SSRF protection, core verification, credential redaction) are not weakened; no system networking changes and no model tool is registered again
