# Windows / DSH compatibility

## Tested here

| Item | Value |
|---|---|
| OS | Windows 11 |
| DSH | 0.2.2-rc.3 |
| Node | 26.13.0 |
| Public package | `dsh-cortex-memory` 0.5.0 |
| Data root | `<DSH_HOME>/cortex-memory` |
| Native dependencies | none required |
| Tests | unit 553 / integration 126 |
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
