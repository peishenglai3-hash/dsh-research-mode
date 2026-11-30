# tools/w07/runtime — W07 D1 lane harness

Everything here drives the **real** Desktop CLI host on the **isolated** `w05test` profile and
measures behaviour a fixture cannot measure. Nothing edits a profile or business source: overlays
are passed only as `dsh --patch` at boot, and the probe imports the **installed** host package out
of the profile's `node_modules`, so the code under test is the shipped one.

| File | Role |
|---|---|
| `spawn-host.mjs` | Boots one isolated web host detached, stdout/stderr to files, prints `{pid,port,…}`. Use this instead of `Start-Process`: this session's environment block has case-variant duplicates (`NO_PROXY`/`no_proxy`) that make PowerShell 5.1 abort while merging the child environment. **Launcher flags (`--patch`) must come before the app flags (`--host/--port/--no-open`)** — after them the web app rejects `--patch` and the overlay silently does not apply. |
| `cdp.mjs` | Dependency-free Chrome DevTools Protocol driver: real `Input.dispatchMouseEvent` / `Input.insertText`, real `Page.captureScreenshot`, DOM reads via `Runtime.evaluate`. No Playwright package is installed here, but a Playwright-managed Chromium (`%LOCALAPPDATA%\ms-playwright\chromium-1234`) is; this speaks the same protocol Playwright speaks. CLI: `node cdp.mjs --url <entry> --shot a.png --dump`. |
| `probe-w07/index.js` | Cordis probe with modes `h1-raw`, `h1`, `idem`, `export`, `writer`, `export-empty`, `acl`, `junction`, `kill9`, `read`. Results: `probe-<mode>-<pid>.json` under `W07_OUT`. |
| `w07-probe.patch.yml` | Inserts the probe into a booted host (`--patch` only). |
| `run-race.ps1` | Starts N hosts that share one workspace and one wall-clock instant (`W07_AT`). Per-port modes: `-Modes export,writer`. Each run gets its own directory so a previous run's JSON can never be read as this run's result. |
| `run-kill9.ps1` | Real kill -9 inside the (payload, sidecar) transaction: boot victim → wait for its own armed flag → `Stop-Process -Force` → boot a **second** host that reads the project with the shipped listing function. |
| `run-headless.mjs` | One bounded-wait headless turn (same Node-spawn reason as `spawn-host.mjs`). |

Environment the probe reads: `W07_MODE`, `W07_WS`, `W07_OUT`, `W07_AT` (epoch ms), `W07_TAG`,
`W07_HOST_PKG` (installed package dir), `W07_PROJECT`, `W07_KILL_BYTES`, `W07_KILL_FILL`,
`W07_ACL_DIR`, `W07_JUNCTION`, `W07_JUNCTION_TARGET`, `W07_PROJECT_READ`, `W07_UNTIL`.

Typical loop:

```powershell
cd D:\DSH-Projects\dsh-research-mode-w07-runtime
node tools\w07\runtime\spawn-host.mjs --port 5211            # → prints the token URL in stdout.txt
& .\tools\w07\runtime\run-race.ps1 -Mode h1-raw -Ports 5221,5222
& .\tools\w07\runtime\run-race.ps1 -Mode h1     -Ports 5223,5224
& .\tools\w07\runtime\run-race.ps1 -Mode export -Modes export,writer -Ports 5226,5227
& .\tools\w07\runtime\run-kill9.ps1 -Delays 88,96,104
```

Findings and the evidence they rest on: `_audit/w07/runtime/W07-RUNTIME.md`.
