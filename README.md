# Low-Code Reliability Browser Experiments

Reproducible controlled headless browser experiments for the manuscript:
**Reliability Patterns for Custom Front-End Extensions on Enterprise Low-Code Platforms Validated through Controlled Browser Experiments** (JUTIF).

## Experiments
1. **Experiment 1 (Cross-Frame Payload Delivery):** 3 isolation modes (`same-origin`, `cross-origin`, `sandboxed`) x 5 strategies (`S1`–`S5`) x 300 trials = **4,500 trials** across 6 batches of 50 concurrent iframes (deterministic Mulberry32 seed `20261221`).
2. **Experiment 2 (Global Scope Collisions):** 2 variants (`global`, `iife`) x 8 page sizes (`N = 1, 2, 4, 6, 8, 10, 15, 20`) x 100 pages = **1,600 page loads** (**6,600 widget executions per variant**, deterministic seed `20261222`).

## Reference Execution Environment
- Browser: Headless Chromium `160.0.8195.19` via `playwright-core`
- Runtime: Node.js `v22.24.0` (`linux-arm64`)
- Total runtime: `225.2 s`

## Reproduce
```bash
npm install
npx playwright-core install chromium
node run_experiments.mjs
```
Set `CHROME_PATH` to point to a local Chromium binary if already installed. No proprietary or operational data are included.
