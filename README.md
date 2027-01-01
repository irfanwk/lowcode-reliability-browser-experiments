# Low-Code Reliability Browser Experiments

Reproducible controlled headless browser experiments for the manuscript:
**Reliability Patterns for Custom Front-End Extensions on Enterprise Low-Code Platforms Validated through Controlled Browser Experiments** (JUTIF).

## Experiments
1. **Experiment 1 (Cross-Frame Payload Delivery):** 3 isolation modes (`same-origin`, `cross-origin`, `sandboxed`) x 5 strategies (`S1`–`S5`) x 300 trials = **4,500 trials** across 6 batches of 50 concurrent iframes (deterministic Mulberry32 seed `20261221`).
   - Both widget and host validate `ev.source`, `ev.origin`, and explicit `targetOrigin` on payload and resend channels. Wildcard `'*'` is used only when the host sends a resend request to a sandboxed iframe with an opaque `'null'` origin.
   - The host's measurement-only `__telemetry` listener omits `ev.source` and `ev.origin` checks.
2. **Experiment 2 (Global Scope Collisions):** 2 variants (`global`, `iife`) x 8 page sizes (`N = 1, 2, 4, 6, 8, 10, 15, 20`) x 100 pages = **1,600 page loads** (**6,600 widget executions per variant**, deterministic seed `20261222`).

## Reference Execution Environment
- Run date (UTC): `2027-01-01T10:13:09.501Z`
- Browser: Headless Chromium `160.0.8195.19` via `playwright-core`
- Runtime: Node.js `v22.24.0` (`linux-arm64`)
- Total runtime: `205.6 s`

## Included Datasets (`results/`)
- `exp1_summary.csv` — Aggregated Experiment 1 metrics (15 mode × strategy rows)
- `exp2_summary.csv` — Aggregated Experiment 2 metrics (16 variant × page-size rows)
- `experiment_results.json` — Full run metadata and summary JSON

Running `node run_experiments.mjs` also regenerates the raw trial-level (`exp1_trials.csv`, 4,500 rows) and page-level (`exp2_pages.csv`, 1,600 rows) logs locally.

## Reproduce
```bash
npm install
npx playwright-core install chromium
node run_experiments.mjs
```
Set `CHROME_PATH` to point to a local Chromium binary if already installed, or `OUT_DIR` to write outputs to a custom folder. No proprietary or operational data are included.
