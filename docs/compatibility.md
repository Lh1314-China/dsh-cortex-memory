# Windows / DSH compatibility

## Tested here

| Item | Value |
|---|---|
| OS | Windows 11 |
| DSH | 0.2.2-rc.3 |
| Node | 26.13.0 |
| Public package | `dsh-cortex-memory` 0.5.13 |
| Data root | `<DSH_HOME>/cortex-memory` |
| Native dependencies | none required |
| Tests | `npm test`（unit + integration）753 passed（0.5.13） |
| Package smoke | temp profile install + composed profile dump |

## What was actually checked

1. `npm pack` produced the 0.5.0 tgz with `dsh.bundle.patch`.
2. The tgz installed into a temporary DSH profile together with `dsh-cortex-extractors` 0.3.7.
3. `dsh --profile <temp> --dump-config` composed the profile and resolved `dsh-cortex-memory`.
4. Unit 553/553 and integration 126/126 pass in the stripped public tree.
5. No absolute personal paths or credentials are required.

## Hard requirements

- **Node.js >= 24** — the engine uses `node:sqlite`.
- **DSH >=0.2.1-rc.2 <0.5.0**.
- A profile may run only one plugin whose host id is `cortex`.

## Not yet verified

- Full desktop click-through of every panel control on a clean machine.
- Node 20/22 users (not supported; Node 24+ is required).
- Very old DSH releases outside the declared range.

## DSH 0.3.0-rc.4 (2026-12-21)

- Verified on a separate DSH 0.3.0-rc.4 instance, installed from npm into a temporary profile (`dsh plugin --profile web add dsh-cortex-memory`).
- Core and LLM-backed tools exercised with temporary data root: `cortex_health` 100/100 (no LLM warning), working/goal write, `cortex_write` + `cortex_search`, `cortex_life dream`, `cortex_emotion generate`, `cortex_consolidate run`, `cortex_agency` status/step, `cortex_design` on/off, `cortex_self`, `cortex_window`, `cortex_guard check` — all succeeded.
- No API incompatibility observed; no code changes were required.
