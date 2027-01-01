#!/usr/bin/env node
/**
 * Controlled browser experiments for Paper 2 (JUTIF):
 *   "Reliability Patterns for Custom Front-End Extensions on Enterprise Low-Code Platforms
 *    Validated through Controlled Browser Experiments"
 *
 * Experiment 1: Cross-frame payload delivery (3 isolation modes x 5 strategies x 300 trials = 4,500 trials)
 * Experiment 2: Global scope collisions (2 variants x 8 page sizes x 100 pages = 1,600 page loads; 6,600 widgets/variant)
 *
 * Fully deterministic PRNG seed, real headless Chromium via playwright-core, two local HTTP origins.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const OUT_DIR = path.resolve(process.env.OUT_DIR || './results');
fs.mkdirSync(OUT_DIR, { recursive: true });
const CHROME_PATH = process.env.CHROME_PATH || undefined;

// Deterministic Mulberry32 PRNG
function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function wilsonCI(k, n, z = 1.96) {
  if (n === 0) return [0, 0];
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [
    Math.max(0, (center - half) * 100),
    Math.min(100, (center + half) * 100),
  ];
}

function quantile(arr, q) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, origin: `http://127.0.0.1:${port}` });
    });
  });
}

// ============================================================================
// EXPERIMENT 1: CROSS-FRAME PAYLOAD DELIVERY
// ============================================================================

function buildWidgetHtml(trialId, strategy, widgetDelayMs, token, parentOrigin) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head><body>
<script>
(function() {
  const trialId = ${JSON.stringify(trialId)};
  const strategy = ${JSON.stringify(strategy)};
  const delayMs = ${Number(widgetDelayMs)};
  const parentOrigin = ${JSON.stringify(parentOrigin)};
  const payload = { trialId: trialId, token: ${JSON.stringify(token)} };
  let lastPayload = null;

  function emitPayload() {
    lastPayload = payload;
    try { window.__lastPayload = payload; } catch (e) {}
    const sendEpochMs = performance.timeOrigin + performance.now();
    // Always-present telemetry channel (does not deliver the payload itself)
    try {
      window.parent.postMessage({ __telemetry: true, trialId: trialId, sendEpochMs: sendEpochMs }, parentOrigin);
    } catch (e) {}

    if (strategy === 'S1' || strategy === 'S4') {
      try {
        if (window.parent && window.parent.__cb && typeof window.parent.__cb[trialId] === 'function') {
          window.parent.__cb[trialId](payload);
        }
      } catch (e) {}
    }
    if (strategy === 'S2' || strategy === 'S4' || strategy === 'S5') {
      try {
        window.parent.postMessage({ __ch: 'pm', trialId: trialId, payload: payload }, parentOrigin);
      } catch (e) {}
    }
    if (strategy === 'S3' || strategy === 'S4') {
      try {
        window.parent.document.dispatchEvent(new CustomEvent('widget-payload-' + trialId, { detail: payload }));
      } catch (e) {}
    }
  }

  if (strategy === 'S4' || strategy === 'S5') {
    window.addEventListener('message', function(ev) {
      if (ev.source !== window.parent) return;
      if (ev.origin !== parentOrigin) return;
      const d = ev.data;
      if (d && d.__ch === 'resend' && d.trialId === trialId && lastPayload) {
        try {
          window.parent.postMessage({ __ch: 'pm', trialId: trialId, payload: lastPayload }, parentOrigin);
        } catch (e) {}
      }
    });
  }

  setTimeout(emitPayload, delayMs);
})();
</script></body></html>`;
}

function buildHostHtml(mode, strategy, trials, widgetOrigin) {
  const expectedOrigin = mode === 'sandboxed' ? 'null' : widgetOrigin;
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head><body>
<div id="frames"></div>
<script>
window.__runBatch = function() {
  return new Promise(function(resolveBatch) {
    const mode = ${JSON.stringify(mode)};
    const strategy = ${JSON.stringify(strategy)};
    const expectedOrigin = ${JSON.stringify(expectedOrigin)};
    const trials = ${JSON.stringify(trials)};
    const widgetOrigin = ${JSON.stringify(widgetOrigin)};

    window.__cb = {};
    const state = {};
    const framesByTrial = {};

    for (const t of trials) {
      state[t.trialId] = {
        trialId: t.trialId,
        widgetDelayMs: t.widgetDelayMs,
        hostDelayMs: t.hostDelayMs,
        token: t.token,
        sendEpochMs: null,
        registerEpochMs: null,
        deliveredEpochMs: null,
        delivered: false,
        channel: null,
        done: false
      };
    }

    // Always-present telemetry listener
    window.addEventListener('message', function(ev) {
      const d = ev.data;
      if (d && d.__telemetry === true && state[d.trialId]) {
        if (state[d.trialId].sendEpochMs === null) {
          state[d.trialId].sendEpochMs = d.sendEpochMs;
        }
      }
    });

    function recordDelivery(trialId, payload, channel) {
      const st = state[trialId];
      if (!st || st.delivered) return;
      if (!payload || payload.token !== st.token) return;
      st.delivered = true;
      st.deliveredEpochMs = performance.timeOrigin + performance.now();
      st.channel = channel;
    }

    // Create all 50 iframes concurrently
    const container = document.getElementById('frames');
    for (const t of trials) {
      const iframe = document.createElement('iframe');
      if (mode === 'sandboxed') {
        iframe.setAttribute('sandbox', 'allow-scripts');
      }
      iframe.src = widgetOrigin + '/widget?trialId=' + encodeURIComponent(t.trialId)
        + '&strategy=' + encodeURIComponent(strategy)
        + '&delay=' + t.widgetDelayMs
        + '&token=' + encodeURIComponent(t.token);
      container.appendChild(iframe);
      framesByTrial[t.trialId] = iframe;

      // Host registers receiver after random hostDelayMs
      setTimeout(function() {
        const st = state[t.trialId];
        st.registerEpochMs = performance.timeOrigin + performance.now();

        if (strategy === 'S1' || strategy === 'S4') {
          window.__cb[t.trialId] = function(payload) {
            recordDelivery(t.trialId, payload, 'callback');
          };
        }

        if (strategy === 'S2' || strategy === 'S4' || strategy === 'S5') {
          window.addEventListener('message', function(ev) {
            const d = ev.data;
            if (!d || d.__ch !== 'pm' || d.trialId !== t.trialId) return;
            if (ev.source !== iframe.contentWindow) return;
            if (ev.origin !== expectedOrigin) return;
            recordDelivery(t.trialId, d.payload, 'postMessage');
          });
        }

        if (strategy === 'S3' || strategy === 'S4') {
          document.addEventListener('widget-payload-' + t.trialId, function(ev) {
            recordDelivery(t.trialId, ev.detail, 'customEvent');
          });
        }

        if (strategy === 'S4') {
          // Direct-read fallback (succeeds only when same-origin)
          try {
            const lp = iframe.contentWindow && iframe.contentWindow.__lastPayload;
            if (lp && lp.trialId === t.trialId) {
              recordDelivery(t.trialId, lp, 'directRead');
            }
          } catch (e) {}
        }

        if (strategy === 'S4' || strategy === 'S5') {
          try {
            if (iframe.contentWindow) {
              // Sandboxed iframes have an opaque 'null' origin, which postMessage cannot target explicitly.
              const targetOrigin = mode === 'sandboxed' ? '*' : widgetOrigin;
              iframe.contentWindow.postMessage({ __ch: 'resend', trialId: t.trialId }, targetOrigin);
            }
          } catch (e) {}
        }
      }, t.hostDelayMs);
    }

    // Wait until max possible delay (800ms) + 1500ms acceptance window
    // Poll early exit if all 50 delivered and telemetry arrived
    const batchStart = performance.now();
    const check = setInterval(function() {
      const allDelivered = trials.every(function(t) {
        const st = state[t.trialId];
        return st.delivered && st.sendEpochMs !== null && st.registerEpochMs !== null;
      });
      const elapsed = performance.now() - batchStart;
      // Only finish early if every trial succeeded; otherwise wait full 800 + 1500 + 150ms
      if (allDelivered || elapsed >= 2450) {
        clearInterval(check);
        const out = trials.map(function(t) {
          const st = state[t.trialId];
          const hostLate = (st.sendEpochMs !== null && st.registerEpochMs !== null)
            ? (st.sendEpochMs < st.registerEpochMs)
            : null;
          const refEpoch = (st.sendEpochMs !== null && st.registerEpochMs !== null)
            ? Math.max(st.sendEpochMs, st.registerEpochMs)
            : null;
          const withinWindow = st.delivered && refEpoch !== null && (st.deliveredEpochMs - refEpoch <= 1500);
          const latFromSend = (withinWindow && st.sendEpochMs !== null)
            ? Math.max(0, st.deliveredEpochMs - st.sendEpochMs)
            : null;
          const latFromReady = (withinWindow && refEpoch !== null)
            ? Math.max(0, st.deliveredEpochMs - refEpoch)
            : null;
          return {
            trialId: st.trialId,
            mode: mode,
            strategy: strategy,
            widgetDelayMs: st.widgetDelayMs,
            hostDelayMs: st.hostDelayMs,
            hostLate: hostLate,
            delivered: Boolean(withinWindow),
            channel: withinWindow ? st.channel : '',
            latencyFromSendMs: latFromSend,
            latencyFromReadyMs: latFromReady
          };
        });
        resolveBatch(out);
      }
    }, 50);
  });
};
</script></body></html>`;
}

async function runExperiment1(browser) {
  console.log('\n=== Running Experiment 1: Cross-Frame Payload Delivery (4,500 trials) ===');
  const rng = makeRng(20261221);
  let activeHostHtml = '';

  const srvA = await startServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/host') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(activeHostHtml);
      return;
    }
    if (u.pathname === '/widget') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        buildWidgetHtml(
          u.searchParams.get('trialId'),
          u.searchParams.get('strategy'),
          u.searchParams.get('delay'),
          u.searchParams.get('token'),
          srvA.origin
        )
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const srvB = await startServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/widget') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        buildWidgetHtml(
          u.searchParams.get('trialId'),
          u.searchParams.get('strategy'),
          u.searchParams.get('delay'),
          u.searchParams.get('token'),
          srvA.origin
        )
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const modes = ['same-origin', 'cross-origin', 'sandboxed'];
  const strategies = ['S1', 'S2', 'S3', 'S4', 'S5'];
  const BATCHES_PER_CELL = 6;
  const IFRAMES_PER_BATCH = 50;

  const allTrials = [];
  const summaryRows = [];

  const context = await browser.newContext();
  const page = await context.newPage();

  for (const mode of modes) {
    const widgetOrigin = mode === 'same-origin' ? srvA.origin : srvB.origin;
    for (const strategy of strategies) {
      const cellTrials = [];
      for (let b = 0; b < BATCHES_PER_CELL; b++) {
        const batchSpec = [];
        for (let i = 0; i < IFRAMES_PER_BATCH; i++) {
          const idx = b * IFRAMES_PER_BATCH + i + 1;
          batchSpec.push({
            trialId: `${mode}_${strategy}_${idx}`,
            widgetDelayMs: Math.round(rng() * 300),
            hostDelayMs: Math.round(rng() * 800),
            token: `tok_${idx}_${Math.floor(rng() * 1e9)}`,
          });
        }
        activeHostHtml = buildHostHtml(mode, strategy, batchSpec, widgetOrigin);
        await page.goto(`${srvA.origin}/host`, { waitUntil: 'domcontentloaded' });
        const batchResults = await page.evaluate(() => window.__runBatch());
        cellTrials.push(...batchResults);
      }

      allTrials.push(...cellTrials);

      const n = cellTrials.length;
      const delivered = cellTrials.filter((r) => r.delivered);
      const k = delivered.length;
      const rate = (k / n) * 100;
      const [ciLo, ciHi] = wilsonCI(k, n);
      const latSend = delivered
        .map((r) => r.latencyFromSendMs)
        .filter((x) => x !== null);
      const latReady = delivered
        .map((r) => r.latencyFromReadyMs)
        .filter((x) => x !== null);
      const hostLateCount = cellTrials.filter((r) => r.hostLate === true).length;
      const hostLateLost = cellTrials.filter(
        (r) => r.hostLate === true && !r.delivered
      ).length;
      const hostReadyLost = cellTrials.filter(
        (r) => r.hostLate === false && !r.delivered
      ).length;

      const row = {
        mode,
        strategy,
        delivered: k,
        trials: n,
        rate_pct: Number(rate.toFixed(4)),
        ci_low_pct: Number(ciLo.toFixed(4)),
        ci_high_pct: Number(ciHi.toFixed(4)),
        median_send_ms: latSend.length ? Number(quantile(latSend, 0.5).toFixed(2)) : null,
        p95_send_ms: latSend.length ? Number(quantile(latSend, 0.95).toFixed(2)) : null,
        median_ready_ms: latReady.length ? Number(quantile(latReady, 0.5).toFixed(2)) : null,
        p95_ready_ms: latReady.length ? Number(quantile(latReady, 0.95).toFixed(2)) : null,
        host_late_count: hostLateCount,
        host_late_lost: hostLateLost,
        host_ready_lost: hostReadyLost,
      };
      summaryRows.push(row);
      console.log(
        `  ${mode.padEnd(12)} ${strategy} | ${String(k).padStart(3)}/${n} (${rate
          .toFixed(1)
          .padStart(5)}%, CI [${ciLo.toFixed(1)}-${ciHi.toFixed(1)}]) | med=${
          row.median_send_ms ?? '-'
        }ms p95=${row.p95_send_ms ?? '-'}ms | hostLate=${hostLateCount} (lost=${hostLateLost}, readyLost=${hostReadyLost})`
      );
    }
  }

  await context.close();
  srvA.server.close();
  srvB.server.close();

  // Save CSVs
  const trialHeaders = [
    'trialId',
    'mode',
    'strategy',
    'widgetDelayMs',
    'hostDelayMs',
    'hostLate',
    'delivered',
    'channel',
    'latencyFromSendMs',
    'latencyFromReadyMs',
  ];
  const trialLines = [trialHeaders.join(',')].concat(
    allTrials.map((r) => trialHeaders.map((h) => r[h] ?? '').join(','))
  );
  fs.writeFileSync(path.join(OUT_DIR, 'exp1_trials.csv'), trialLines.join('\n') + '\n');

  const sumHeaders = Object.keys(summaryRows[0]);
  const sumLines = [sumHeaders.join(',')].concat(
    summaryRows.map((r) => sumHeaders.map((h) => r[h] ?? '').join(','))
  );
  fs.writeFileSync(path.join(OUT_DIR, 'exp1_summary.csv'), sumLines.join('\n') + '\n');

  return summaryRows;
}

// ============================================================================
// EXPERIMENT 2: GLOBAL SCOPE COLLISIONS
// ============================================================================

const IDENT_POOL = [
  'data',
  'config',
  'chart',
  'render',
  'state',
  'init',
  'filter',
  'table',
  'options',
  'items',
];
const DECL_FORMS = ['var', 'let', 'const', 'function'];

function sampleDistinct(pool, count, rng) {
  const arr = [...pool];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, count);
}

function buildExp2Html(variant, widgets) {
  const scriptBlocks = widgets
    .map((w) => {
      const idStr = JSON.stringify(w.id);
      const decls = w.decls
        .map(({ name, kind }) => {
          if (kind === 'function') {
            return `function ${name}() { return ${idStr}; }`;
          }
          return `${kind} ${name} = ${idStr};`;
        })
        .join('\n  ');
      const reads = w.decls
        .map(({ name }) => `(typeof ${name} === 'function' ? ${name}() : ${name})`)
        .join(', ');
      const body = `${decls}
  window.__executed[${JSON.stringify(w.id)}] = true;
  window.__renderers.push(function() {
    try {
      window.__rendered[${JSON.stringify(w.id)}] = [${reads}];
    } catch (e) {
      window.__runtimeErr[${JSON.stringify(w.id)}] = String(e);
    }
  });`;
      if (variant === 'iife') {
        return `<script>\n(function() {\n  ${body}\n})();\n</script>`;
      }
      return `<script>\n${body}\n</script>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head><body>
<script>
window.__executed = {};
window.__rendered = {};
window.__runtimeErr = {};
window.__renderers = [];
window.__pageErrors = [];
window.addEventListener('error', function(e) {
  window.__pageErrors.push(e.message || String(e));
});
</script>
${scriptBlocks}
<script>
for (const fn of window.__renderers) { fn(); }
window.__exp2Done = true;
</script>
</body></html>`;
}

async function runExperiment2(browser) {
  console.log('\n=== Running Experiment 2: Global Scope Collisions (1,600 page loads) ===');
  const rng = makeRng(20261222);
  const pageSizes = [1, 2, 4, 6, 8, 10, 15, 20];
  const PAGES_PER_SIZE = 100;
  const variants = ['global', 'iife'];

  let activeHtml = '';
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(activeHtml);
  });

  const context = await browser.newContext();
  const page = await context.newPage();

  const pageRows = [];
  const summaryRows = [];

  for (const variant of variants) {
    for (const N of pageSizes) {
      let totalWidgets = 0;
      let correctCount = 0;
      let syntaxErrCount = 0;
      let silentFailCount = 0;
      let runtimeErrCount = 0;

      for (let p = 1; p <= PAGES_PER_SIZE; p++) {
        const widgets = [];
        for (let w = 1; w <= N; w++) {
          const names = sampleDistinct(IDENT_POOL, 3, rng);
          const decls = names.map((name) => ({
            name,
            kind: DECL_FORMS[Math.floor(rng() * DECL_FORMS.length)],
          }));
          widgets.push({ id: `W${w}`, decls });
        }

        activeHtml = buildExp2Html(variant, widgets);
        await page.goto(`${srv.origin}/page?v=${variant}&n=${N}&p=${p}`, {
          waitUntil: 'load',
        });

        const res = await page.evaluate(() => ({
          executed: window.__executed,
          rendered: window.__rendered,
          runtimeErr: window.__runtimeErr,
          pageErrors: window.__pageErrors,
        }));

        let pCorrect = 0;
        let pSyntax = 0;
        let pSilent = 0;
        let pRuntime = 0;

        for (const w of widgets) {
          totalWidgets++;
          if (!res.executed[w.id]) {
            pSyntax++;
            syntaxErrCount++;
          } else if (res.runtimeErr[w.id]) {
            pRuntime++;
            runtimeErrCount++;
          } else {
            const vals = res.rendered[w.id] || [];
            if (vals.length === 3 && vals.every((v) => v === w.id)) {
              pCorrect++;
              correctCount++;
            } else {
              pSilent++;
              silentFailCount++;
            }
          }
        }

        pageRows.push({
          variant,
          N,
          page: p,
          correct: pCorrect,
          syntax_error: pSyntax,
          silent_failure: pSilent,
          runtime_error: pRuntime,
        });
      }

      const eq5Bound = Math.pow(35 / 120, N - 1) * 100;
      const correctPct = (correctCount / totalWidgets) * 100;
      const syntaxPct = (syntaxErrCount / totalWidgets) * 100;
      const silentPct = (silentFailCount / totalWidgets) * 100;
      const runtimePct = (runtimeErrCount / totalWidgets) * 100;

      const row = {
        variant,
        N,
        pages: PAGES_PER_SIZE,
        total_widgets: totalWidgets,
        correct_count: correctCount,
        syntax_error_count: syntaxErrCount,
        silent_failure_count: silentFailCount,
        runtime_error_count: runtimeErrCount,
        correct_pct: Number(correctPct.toFixed(4)),
        syntax_error_pct: Number(syntaxPct.toFixed(4)),
        silent_failure_pct: Number(silentPct.toFixed(4)),
        runtime_error_pct: Number(runtimePct.toFixed(4)),
        eq5_bound_pct: Number(eq5Bound.toFixed(4)),
      };
      summaryRows.push(row);
      console.log(
        `  ${variant.padEnd(6)} N=${String(N).padStart(2)} | total=${String(
          totalWidgets
        ).padStart(4)} | correct=${correctPct.toFixed(1).padStart(5)}% | syntax=${syntaxPct
          .toFixed(1)
          .padStart(5)}% | silent=${silentPct.toFixed(1).padStart(5)}% | runtime=${runtimePct
          .toFixed(1)
          .padStart(4)}% | eq5=${eq5Bound.toFixed(2)}%`
      );
    }
  }

  await context.close();
  srv.server.close();

  const pHeaders = Object.keys(pageRows[0]);
  fs.writeFileSync(
    path.join(OUT_DIR, 'exp2_pages.csv'),
    [pHeaders.join(',')]
      .concat(pageRows.map((r) => pHeaders.map((h) => r[h]).join(',')))
      .join('\n') + '\n'
  );

  const sHeaders = Object.keys(summaryRows[0]);
  fs.writeFileSync(
    path.join(OUT_DIR, 'exp2_summary.csv'),
    [sHeaders.join(',')]
      .concat(summaryRows.map((r) => sHeaders.map((h) => r[h]).join(',')))
      .join('\n') + '\n'
  );

  return summaryRows;
}

async function main() {
  const t0 = Date.now();
  const launchOpts = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  };
  if (CHROME_PATH) launchOpts.executablePath = CHROME_PATH;
  const browser = await chromium.launch(launchOpts);
  const version = browser.version();
  console.log(`Browser: Chromium ${version}`);

  const exp1 = await runExperiment1(browser);
  const exp2 = await runExperiment2(browser);

  await browser.close();
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

  const meta = {
    timestamp_utc: new Date().toISOString(),
    node_version: process.version,
    chromium_version: version,
    platform: `${process.platform}-${process.arch}`,
    elapsed_seconds: Number(elapsedSec),
    exp1_seed: 20261221,
    exp2_seed: 20261222,
    exp1_summary: exp1,
    exp2_summary: exp2,
  };
  fs.writeFileSync(
    path.join(OUT_DIR, 'experiment_results.json'),
    JSON.stringify(meta, null, 2) + '\n'
  );
  console.log(`\nDone in ${elapsedSec}s -> ${OUT_DIR}/experiment_results.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
