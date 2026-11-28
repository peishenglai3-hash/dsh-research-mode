# tools/w06/runtime — W06 D1 lane harness

Everything in this directory exists to run the **real** host (Desktop 0.2.3-alpha.2) on an
**isolated** profile and to measure behaviour that a fixture cannot measure. Nothing here
edits the profile directory, a production profile, or business source: the two overlays are
passed only as `dsh --patch` arguments at boot.

| File | Role |
|---|---|
| `launch-web.ps1` | Boots `dsh --profile w05test --host 127.0.0.1 --port 5199 --no-open` detached with stdout/stderr in files. Prints the child pid; poll `stdout.txt` for the entry URL. |
| `dsh-api.mjs` | Authenticated client for the host's public HTTP surface: `GET /connect?token=…` → signed cookie, then `POST /api/<endpoint>` with the Typert envelope. Subcommands: `connect`, `call`, `create`, `prompt`, `wait`, `state`, `page`, `skills`, `catalog`, `select`. |
| `typert-dump.cjs` | Prints the generated remote-method descriptor (parameters, codecs, JSON Schema) for a `lib/typert.host.js` file, so endpoint arguments are read from the contract instead of guessed. |
| `asar-extract.cjs` | Extracts selected `@deepseek-ai/*` packages' `src/`, `lib/*.js`, `README.md` and `package.json` out of `app.asar` (plain Node cannot traverse an asar; PowerShell cannot either). |
| `asar-list.cjs` | Parses the asar header and writes the full file list; regenerate with `node asar-list.cjs > asar-filelist.txt` (1.6 MB, not committed). |
| `probe-fs-cas/` | Cordis plugin probe: real `ctx.fs` CAS matrix, plus a two-process race mode (`W06_PROBE_MODE=matrix\|race`, `W06_PROBE_DIR`, `W06_PROBE_AT`). |
| `w06-probe.patch.yml` | Overlay: points the root `skill-filesystem` at `./skills` **and** inserts the CAS probe. (The root row is `disabled: true`, so by itself it changes nothing a preset session sees — see the D1-02 note.) |
| `make-preset-skill-overlay.mjs` | Generates `w06-preset-skill-overlay.yml` from the *installed* preset definition, adding `customSkillDirs` to the preset's own `skill-filesystem` row. |
| `w06-preset-skill-overlay.yml` | Generated overlay: the whole `preset-research` config, with the repo `skills/` root added. A patch `config` replaces the whole row config, hence the full copy. |
| `w06-headless-registry.patch.yml` | Overlay for `w05research`: composes `agent-preset-registry` (`default: research`) and re-enables the `credentials` plugin. |
| `w05test-dump-config.yml` | Composed config of the isolated profile at the start of the run (baseline for every composition claim). |

Regenerate the overlays after an installed preset changes:

```powershell
node tools/w06/runtime/make-preset-skill-overlay.mjs `
  "C:\Users\35636\.dsh\profiles\w05test\node_modules\@peisheng_lai\dsh-research-preset\cordis.patch.yml" `
  "D:\DSH-Projects\dsh-research-mode-w06-runtime\skills" `
  "tools/w06/runtime/w06-preset-skill-overlay.yml"
```
