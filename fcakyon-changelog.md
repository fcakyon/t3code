# t3code-fcakyon changelog

Active fork-only features, fixes, and release infrastructure on `nightly` (relative to `upstream/main`):

## Release & fork

- feat: Dispatch-only nightly builds on OpenShip Actions (`akyon-5090-ci` and `m5max`), `fcakyon/t3code` update feeds, and unsigned macOS `.zip` update swap in `ElectronUpdater` ([`2f3beb5f72`](https://github.com/fcakyon/t3code/commit/2f3beb5f72), [`aa3e7435e4`](https://github.com/fcakyon/t3code/commit/aa3e7435e4)).
- docs: Remove the root `CLAUDE.md` shim.

## Antigravity

- fix: Mirror machine `allowNonWorkspaceAccess` into `antigravity-acp/settings.json` (stripping CLI mode flags `enableTerminalSandbox` and `toolPermission` and ignored `permissions` and `sandboxProxy`), mirror machine permission grants from `~/.gemini/antigravity-cli/settings.json` and `~/.gemini/config/config.json` into `<profile>/config/config.json` (`userSettings.globalPermissionGrants`), and seed the default ACP profile from a file-backed Google sign-in on first setup ([PR #45154](https://github.com/pingdotgg/t3code/pull/45154), [#48159](https://github.com/pingdotgg/t3code/issues/48159), [#40896](https://github.com/pingdotgg/t3code/issues/40896), [#51189](https://github.com/pingdotgg/t3code/issues/51189)).
- fix: Derive Antigravity Auto's T3 MCP allowlist from registered server toolkits and accept, auto-approve, and unwrap PascalCase Name/Arguments and stringified call_mcp_tool Arguments on tool_call ([#47765](https://github.com/pingdotgg/t3code/issues/47765), [PR #47772](https://github.com/pingdotgg/t3code/pull/47772), related [#47766](https://github.com/pingdotgg/t3code/issues/47766), [PR #47775](https://github.com/pingdotgg/t3code/pull/47775)).
- fix: Grant access to verified linked Git worktrees (including subdirectories) by passing the common `.git` directory via `--add-dir`, checking registration, pinning inodes, and using bounded no-follow reads ([#39076](https://github.com/pingdotgg/t3code/issues/39076), [PR #39078](https://github.com/pingdotgg/t3code/pull/39078)).
- fix: Link enabled global plugins from `~/.gemini/config/plugins` into each profile, accept `null` and UTF-8 BOM plugin preferences in `config.json` for discovery and MCP startup, and guard text generation when plugin hooks or MCP servers are configured ([PR #39082](https://github.com/pingdotgg/t3code/pull/39082), [PR #44785](https://github.com/pingdotgg/t3code/pull/44785)).
- fix: Evaluate enabled Antigravity plugin `PreToolUse` command hooks before T3 MCP tools or `tool_call` invocations using the provider driver recorded on the MCP credential ([`b550035b1c`](https://github.com/fcakyon/t3code/commit/b550035b1c)).
- fix: Hold the first prompt only for plugin MCP servers agy starts, skipping plugins without a manifest or shipping `"disabled": true` unless `config.json` enables them (related [#51158](https://github.com/pingdotgg/t3code/issues/51158), [PR #51392](https://github.com/pingdotgg/t3code/pull/51392)).
- fix: Use resume-first attachment with `session/load` fallback on initial attach to saved sessions, matching reactivation ([`18265feecd`](https://github.com/fcakyon/t3code/commit/18265feecd), upstream [#39930](https://github.com/pingdotgg/t3code/pull/39930) covers reactivation only).
- fix: Allow read-only Antigravity requests without prompting in Auto ([#40127](https://github.com/pingdotgg/t3code/issues/40127)).
- fix: Place running `edit_file` previews (`Target` and `Replacement`) and use whole-file diffs for final line numbers ([PR #39073](https://github.com/pingdotgg/t3code/pull/39073)).
- fix: Resolve and propagate subagent model selection (inherited parent model, encoded ACP options, tier overrides) and sync child model selection from transcripts ([`3d2bb2a109`](https://github.com/fcakyon/t3code/commit/3d2bb2a109)).
- fix: Show the active command roster in Thread Details from session-log task updates and clear it on exit or Stop ([`e8a84f972e`](https://github.com/fcakyon/t3code/commit/e8a84f972e), [`f58a00e58b`](https://github.com/fcakyon/t3code/commit/f58a00e58b)).
- fix: Cancel orphaned `RUNNING` session-log steps before reopening ([`05953666b3`](https://github.com/fcakyon/t3code/commit/05953666b3)).
- feat: Deduplicate the same Antigravity Google account across servers, refresh usage limits without an ACP handshake, and omit rolling resets on full buckets.

## Approvals & UI

- fix: Show action summary and expandable command and working directory in Antigravity shell approvals across web and React Native ([PR #39070](https://github.com/pingdotgg/t3code/pull/39070)).
- fix: Show proposed Antigravity edits and workspace approval reasons on web and React Native, preserve filenames when truncating web paths, and apply workspace policy to Kiro turn-review paths ([PR #42047](https://github.com/pingdotgg/t3code/pull/42047), [PR #43334](https://github.com/pingdotgg/t3code/pull/43334)).
- fix: Format Antigravity MCP approvals (direct, `call_mcp_tool` proxy, unwrapped/malformed `t3-code` `tool_call`, `_meta.is_mcp_tool_call`) with `<server>.<tool>`, bounded head+tail JSON arguments, `appName`, optional `commandSummary`, and `"permission"` request kind across web and mobile, inheriting tracked `_meta` on ID-only requests ([#47766](https://github.com/pingdotgg/t3code/issues/47766), [PR #47775](https://github.com/pingdotgg/t3code/pull/47775), [PR #49825](https://github.com/pingdotgg/t3code/pull/49825), [PR #49833](https://github.com/pingdotgg/t3code/pull/49833)).

## Codex

- fix: Preserve Codex's configured `workspace-write` sandbox in Auto and Auto-accept-edits, and cache the last successful `config/read` per session `cwd` against transient failures ([#13987](https://github.com/pingdotgg/t3code/issues/13987), [PR #35449](https://github.com/pingdotgg/t3code/pull/35449)).
- fix: Restore Codex child status, turns, and messages when a child resumes after a server restart ([PR #22837](https://github.com/pingdotgg/t3code/pull/22837)).

## Usage, MCP & other providers

- feat: Share native provider usage pace with Stream Deck, expose non-Fable weekly usage windows to agents, and open selected metrics from desktop `/usage` deep links ([`f96aad41f0`](https://github.com/fcakyon/t3code/commit/f96aad41f0), [`84b933553c`](https://github.com/fcakyon/t3code/commit/84b933553c), [`abeb40096f`](https://github.com/fcakyon/t3code/commit/abeb40096f)).
- fix: Let Auto threads on Auto-capable providers pass HTML paths to `html_preview` and `html_render`, and hide OpenCode Auto while it lacks automatic review ([`7beaec6580`](https://github.com/fcakyon/t3code/commit/7beaec6580)).
