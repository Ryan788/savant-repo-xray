# Repo X-Ray — chrome-devtools-mcp

- Task: `auth` · Mode: `live` · Model: `subq-savant-1.4`
- Packed files: 383 · Approx prompt tokens: 920,453 / 4,194,304
- Actual tokens: prompt 928174, completion 14088, reasoning 6139, cached 928128
- Cost: $0.0163 · TTFT: 8806 ms · Total: 220723 ms

## Summary

There is no end-user login, session-token, or role system in this repository. It is a local MCP server/CLI that drives a user-owned Chrome, so the real trust boundaries are: the MCP client, the local OS user, the browser endpoint, and the filesystem.

**Most important**
1. The MCP client is fully trusted by design. Browser cookies, auth headers, response bodies, console output, and page text are sent back to it verbatim (SECURITY.md; src/formatters/NetworkFormatter.ts). Page content is also a prompt-injection vector.
2. `--experimentalDevtools` can drive the DevTools Console and bypasses `--no-javascript-evaluation` (src/config/mcp-options.ts:205).
3. URL allow/block patterns are guardrails, not a sandbox: they only cover attached targets and cannot enforce constructs Chrome ignores on redirects/subresources (docs/configuration.md; src/utils/url.ts).
4. Windows daemon pipes skip the ownership/symlink/mode checks that the POSIX socket path performs (src/daemon/utils.ts:150).

**Well-protected areas**
- POSIX daemon runtime dir/PID/socket: 0700 dir, 0600 O_NOFOLLOW PID file, uid and permission checks before connect.
- Filesystem paths: realpath-based root confinement, O_NOFOLLOW writes, 0600 mode, temp-dir fallback, explicit `--workspace` roots.
- URL schemes: javascript/data/vbscript, file, devtools, and chrome-extension are gated; view-source is unwrapped before checks.
- Release publishing: GitHub OIDC with `id-token: write`, npm provenance, cosign-verified mcp-publisher, SHA-pinned actions.

**Other observations**
- `wsHeaders` secrets appear in process arguments; logs/status are redacted.
- WebAuthn virtual authenticator defaults to an auto-verified user (test-only).
- Usage telemetry is on by default (opt out with `--no-usage-statistics` or env vars).
- Extension tools with `--categoryExtensions` can install arbitrary unpacked extensions into the browser.

## Auth paths

- **Browser connection credentials (--wsEndpoint / --wsHeaders)** [partial] — src/config/browser-options.ts:58, src/config/browser-options.ts:83, src/BrowserManager.ts:430, src/utils/logger.ts:83, src/utils/logger.ts:105
  - CLI or config parses --wsEndpoint only for ws:/wss: URLs and --wsHeaders as a JSON object whose values must be strings (src/config/browser-options.ts:58-120).
  - ServerConfig validates that wsHeaders implies wsEndpoint (src/config/mcp-options.ts:400-430).
  - BrowserManager#connect passes browserWSEndpoint and wsOptions {keepAlive: true, headers} straight to Puppeteer (src/BrowserManager.ts:430-520).
  - redactConnectOptionsForLogging strips URL userinfo/query and replaces every header value with [REDACTED] before logging (src/utils/logger.ts:83-145).
  - Puppeteer attaches to Chrome. Whoever holds the endpoint and headers has full browser control; the server performs no additional authentication of the peer beyond URL-scheme validation.
- **Daemon runtime directory, PID file, and socket integrity (POSIX)** [protected] — src/daemon/utils.ts:50, src/daemon/utils.ts:150, src/daemon/daemon.ts:55, src/daemon/daemon.ts:250, tests/daemon/symlink.test.ts:25
  - Session IDs are accepted only if they match /^[a-fA-F0-9-]+$/ so they cannot escape the runtime directory (src/daemon/utils.ts:50-60).
  - The runtime directory is $XDG_RUNTIME_DIR/chrome-devtools-mcp[-session] or /tmp/chrome-devtools-mcp[-session]-<uid> (src/daemon/utils.ts:95-125).
  - The daemon creates the directory with mode 0700 and writes the PID file with O_NOFOLLOW and mode 0600 (src/daemon/daemon.ts:55-110).
  - Before connecting, the client checks that the directory, PID file, and socket are not symlinks, are owned by the current user, and are not group/world accessible or writable (src/daemon/utils.ts:150-260).
  - The socket is created with readableAll/writableAll false (src/daemon/daemon.ts:250-270).
- **Daemon named-pipe protection (Windows)** [partial] — src/daemon/utils.ts:80, src/daemon/utils.ts:150
  - Windows uses a named pipe under \\.\pipe\chrome-devtools-mcp[-session]-<username> (src/daemon/utils.ts:80-95).
  - assertSecureRuntimeDir and assertSecureSocketPath return immediately on Windows, so ownership, symlink, and mode checks are skipped (src/daemon/utils.ts:150-215).
  - The username in the pipe name prevents cross-user squatting by name, but no explicit ACL is verified by the client.
- **Filesystem path authorization (MCP roots / --workspace / --allow-unrestricted-paths)** [protected] — src/McpContext.ts:360, src/McpContext.ts:395, src/McpContext.ts:1180, src/utils/files.ts:60, tests/roots.test.ts:30
  - Client roots and configured filesystemRoot values are combined; the OS temp directory is always appended (src/McpContext.ts:360-390).
  - validatePath canonicalizes the target with realpath, canonicalizes every root, and rejects the path unless it is equal to or below a root (src/McpContext.ts:395-500).
  - If the client never negotiated roots and --allow-unrestricted-paths is set, validation is skipped and the canonical path is returned (src/McpContext.ts:415-430).
  - Writes go through #writeFile with O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW and mode 0600 (src/McpContext.ts:1180-1220).
  - The path is resolved again at the leaf so a symlink cannot redirect a validated path outside the roots (src/utils/files.ts:60-110).
- **URL navigation authorization (--allowedUrlPattern / --blockedUrlPattern / scheme checks)** [partial] — src/utils/url.ts:220, src/utils/url.ts:300, src/BrowserManager.ts:300, docs/configuration.md
  - Tool URL arguments go through validateUrl, which parses the URL and unwraps nested view-source: prefixes before checking the real target (src/utils/url.ts:300-390).
  - javascript:/data:/vbscript: are rejected when javascriptEvaluation is false; file: is rejected when fileNavigations is false; devtools: is always rejected; chrome-extension: requires categoryExtensions (src/utils/url.ts:320-390).
  - Allowed/blocked URLPatterns are validated to reject regex groups, named groups, and partial IPv4 wildcards, which Chrome cannot enforce on redirects or subresources (src/utils/url.ts:220-290).
  - Puppeteer launch/connect receives blocklist and allowlist, so the browser enforces them for targets and requests (src/BrowserManager.ts:300-360).
  - This is documented as a guardrail, not a network sandbox; hot-reloaded patterns do not detach already-open targets (docs/configuration.md).
- **JavaScript evaluation gate (--no-javascript-evaluation)** [partial] — src/config/mcp-options.ts:200, src/config/mcp-options.ts:260, src/tools/pages.ts:330, SECURITY.md:80
  - The flag removes evaluate_script, set_logpoints, and the slim evaluate tool, removes initScript from navigate_page, and rejects javascript:/data:/vbscript: navigations (src/config/mcp-options.ts:260-290; src/tools/pages.ts:330-420).
  - The option is explicitly documented as not a JavaScript sandbox: page scripts and JS triggered by clicks/typing still run (src/config/mcp-options.ts:270).
  - --experimentalDevtools exposes the DevTools UI, including the Console, to input tools and is not restricted by --no-javascript-evaluation (src/config/mcp-options.ts:200-215).
- **Tool capability and category gating** [protected] — src/config/category-options.ts:60, src/ToolHandler.ts:250, src/ToolHandler.ts:520, src/tools/ToolDefinition.ts:780
  - Category flags and tool conditions are evaluated per tool (src/config/category-options.ts:60-180).
  - ToolHandler#updateStatus computes a disabled reason from the mode, category flag, and conditions (src/ToolHandler.ts:250-320).
  - Via MCP, a disabled tool throws ProtocolError InvalidParams; in CLI mode it stays callable and returns the reason text (src/ToolHandler.ts:520-570).
  - This is a capability/feature gate for a trusted local client, not an authentication boundary.
- **WebAuthn virtual authenticator (configure_webauthn)** [partial] — src/tools/webauthn.ts:15, src/McpPage.ts:450, src/McpPage.ts:470, tests/tools/webauthn.test.ts:45
  - The tool is only available with --categoryWebauthn (src/tools/webauthn.ts:15-60).
  - McpPage#configureWebAuthn enables the virtual authenticator environment and adds an authenticator with automaticPresenceSimulation: true (src/McpPage.ts:470-540).
  - Defaults are hasResidentKey=true, hasUserVerification=true, isUserVerified=true, so navigator.credentials.create/get succeed without any real user check (src/McpPage.ts:450-490).
  - This is a browser-testing feature, not an authentication check; any connected MCP client can drive it.
- **Extension targets and service-worker access** [partial] — src/BrowserManager.ts:210, src/collectors/ServiceWorkerCollector.ts:210, src/tools/extensions.ts:15, src/McpContext.ts:820
  - Without --categoryExtensions, chrome-extension:// targets are filtered out of the browser connection and URL navigation is rejected (src/BrowserManager.ts:210-240; src/utils/url.ts:180-210).
  - With the flag, extension pages become listable pages and ServiceWorkerCollector subscribes to extension service workers, exposing console and network data as sw-N IDs (src/collectors/ServiceWorkerCollector.ts:210-300).
  - Extension tools can install, reload, trigger, and uninstall unpacked extensions, which is arbitrary browser-side code execution by design (src/tools/extensions.ts:15-120).
- **Release publishing via GitHub Actions OIDC** [protected] — .github/workflows/publish-to-npm-on-tag.yml:15, .github/workflows/publish-to-mcp-registry-on-tag.yml:15, .github/workflows/publish-to-mcp-registry-on-tag.yml:35
  - A chrome-devtools-mcp-v* tag triggers the publish workflows, which grant id-token: write and contents: read (.github/workflows/publish-to-npm-on-tag.yml:15-30).
  - npm publish --provenance uses OIDC trusted publishing; the MCP registry job runs mcp-publisher login github-oidc (.github/workflows/publish-to-mcp-registry-on-tag.yml:60-90).
  - The mcp-publisher archive is cosign-verified against the modelcontextprotocol/registry workflow identity before extraction (.github/workflows/publish-to-mcp-registry-on-tag.yml:35-60).
  - Actions are pinned by commit SHA.
- **Telemetry watchdog IPC** [unprotected] — src/telemetry/ClearcutLogger.ts:230, src/telemetry/WatchdogClient.ts:30, src/telemetry/watchdog/main.ts:100
  - ClearcutLogger sends startup/daily-active events directly and routes tool events through WatchdogClient (src/telemetry/ClearcutLogger.ts:230-330).
  - WatchdogClient spawns a detached watchdog with stdin piped (src/telemetry/WatchdogClient.ts:30-90).
  - The watchdog parses newline-delimited JSON from stdin and hands events to ClearcutSender (src/telemetry/watchdog/main.ts:100-170).
  - There is no authentication on the local pipe; any same-user process that can write to the watchdog stdin could inject events. Impact is limited to telemetry integrity.

## Security findings

- **[medium] MCP client is fully trusted; browser data and page content cross the trust boundary unfiltered** (SECURITY.md:25) — The server runs with the user's privileges and returns cookies, auth headers, response bodies, console output, and page text to the MCP client. SECURITY.md explicitly scopes out prompt injection and treats the host environment (cwd, env, npm config, Chrome binary) as trusted. The cookie-debugging and network tools make this exposure a first-class workflow. Recommendation: Keep using it only with trusted clients and web content; for untrusted sites, run in an OS sandbox or VM and prefer --experimentalStructuredContent to keep machine-readable structure. Consider defaulting --redactNetworkHeaders to true for agent-facing sessions.
- **[medium] Web content can inject instructions into the agent** (src/TextSnapshot.ts:80) — take_snapshot, list_console_messages, and page text are returned verbatim to the model. A malicious page can embed instructions that the agent treats as user intent. SECURITY.md documents this as accepted behavior rather than a vulnerability. Recommendation: Treat all page-derived output as untrusted in the client; use structured output and explicit confirmations before destructive actions; consider wrapping page content in clear delimiters in future versions.
- **[medium] --experimentalDevtools bypasses the --no-javascript-evaluation restriction** (src/config/mcp-options.ts:205) — The help text and SECURITY.md state that with --experimentalDevtools, input tools can drive the DevTools UI, including a Console that evaluates JavaScript in the inspected page, regardless of --no-javascript-evaluation. Recommendation: Do not combine --experimentalDevtools with a policy that relies on --no-javascript-evaluation. If a real execution boundary is required, use OS sandboxing or a separate browser profile/VM.
- **[medium] URL allow/block lists are guardrails, not a network sandbox** (docs/configuration.md:150) — Patterns only apply to targets the server is attached to and cannot enforce constructs Chrome does not enforce on redirects/subresources (regex groups, named groups, partial IPv4 wildcards are rejected). Hot-reloaded restrictions do not detach targets already open on a newly disallowed URL. Recommendation: For full network confinement use an OS/VM-level firewall. Avoid reloading patterns while the browser has sensitive tabs open, or close and reconnect.
- **[medium] Windows named-pipe daemon skips ownership and permission checks** (src/daemon/utils.ts:150) — assertSecureRuntimeDir and assertSecureSocketPath return immediately when IS_WINDOWS is true. The pipe name includes the username, but the client does not verify a pipe ACL or reject a squatted pipe beyond process-identity checks. Recommendation: Apply and verify a restrictive ACL on the named pipe (owner-only) and validate the pipe owner before connecting, mirroring the POSIX uid checks.
- **[medium] With --categoryExtensions the server can install arbitrary unpacked extensions** (src/tools/extensions.ts:15) — install_extension takes a path and loads it into the browser; reload/trigger/uninstall operate by ID. A malicious MCP client or prompt-injected agent with this flag can execute arbitrary extension code in the browser context. Recommendation: Enable --categoryExtensions only when needed and validate extension paths against workspace roots (already done via verifyFilesSchema) plus user confirmation in the client.
- **[low] --allow-unrestricted-paths disables workspace path confinement** (src/config/mcp-options.ts:330) — When the client does not negotiate roots and this flag is set, validatePath returns any canonical path. This is intended for trusted local clients but removes the main filesystem guardrail. Recommendation: Prefer --workspace=<dir> over --allow-unrestricted-paths; keep the flag off for agent sessions that may process untrusted content.
- **[low] WebSocket credentials are visible in process arguments** (src/config/browser-options.ts:83) — wsHeaders values (e.g. Authorization bearer tokens) are passed on the CLI/daemon command line. Logs and status output are redacted, but local process listings (ps, /proc/<pid>/cmdline) can expose them to the same user or privileged observers. Recommendation: Prefer a config file with restrictive permissions or environment-based secret injection over command-line headers; consider reading wsHeaders from stdin or a file descriptor.
- **[low] Virtual WebAuthn authenticator auto-approves with default verified user** (src/McpPage.ts:470) — configure_webauthn installs an authenticator with automaticPresenceSimulation and isUserVerified defaulting to true, so any connected client can make passkey create/get succeed for the page. Recommendation: This is test-only; keep --categoryWebauthn off unless explicitly testing passkey flows, and do not treat it as an authentication control.
- **[low] Usage statistics are enabled by default and sent to Google** (src/config/mcp-options.ts:240) — Tool names, success, latency buckets, and sanitized parameter shapes are uploaded to Clearcut unless --no-usage-statistics or CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS/CI is set. uid/reqid/msgid are excluded and strings are length-bucketed, but the data still leaves the machine. Recommendation: Set CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=true in sensitive environments; review the sanitization when adding new tool parameters.
- **[low] Update check shells out to npm and spawns a detached process** (src/bin/check-latest-version.ts:20) — getRegistry() runs `npm config get registry` with execSync and the check spawns check-latest-version.js detached. SECURITY.md marks npm config and PATH as trusted, so this is accepted, but it does execute user-controlled npm shims. Recommendation: Keep treating the working directory and environment as trusted; set CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS in untrusted workspaces.
- **[info] OS temp directory is always an allowed filesystem root** (src/McpContext.ts:370) — roots() appends os.tmpdir() even when the client sends an empty roots list, so temp paths stay writable. Temp file names are validated to reject directory components. Recommendation: Use a private temp directory when handling sensitive captures; on multi-user hosts consider a per-user temp root.
- **[info] Path and URL escaping is applied to log and error output** (src/utils/logger.ts:56) — stripTerminalEscapes removes CSI/OSC and control characters, escapeForLog JSON-escapes paths, and redactUrlForLogging removes userinfo/query. This mitigates terminal escape injection from page-controlled strings. Recommendation: Keep using these helpers for any new log or error line that interpolates tool arguments or page content.

## Entry points

- `src/bin/chrome-devtools-mcp.ts:24` — MCP server stdio entry point. Checks the Node version, sets the process title, then dynamically imports chrome-devtools-mcp-main.js.
- `src/bin/chrome-devtools-mcp-main.ts:31` — Main server entry. Parses CLI/config, creates BrowserManager and McpServer, wires stdout/stdin transport, and installs stdin-EOF and SIGTERM/SIGINT/SIGHUP shutdown handlers.
- `src/bin/chrome-devtools.ts:18` — chrome-devtools CLI entry point. Runs runCli(hideBin(process.argv)) after an update check.
- `src/daemon/daemon.ts:36` — Background daemon entry. Reads CHROME_DEVTOOLS_MCP_SESSION_ID, creates/validates the runtime directory and PID file, serves invoke_tool/status/stop over a Unix socket or Windows named pipe.
- `src/index.ts:64` — McpServer class. Registers tools, handles MCP roots, owns the TaskRunner, and installs the tools/call request handler.
