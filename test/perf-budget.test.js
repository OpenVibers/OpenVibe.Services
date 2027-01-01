'use strict';
// Size budgets for openvibe.services' home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit a little above the
// 2026-09-29 measurement; raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

const BUDGETS = {
    htmlRawKB: 105, // 105 openvibe-shared v4.531.0 (2026-12-26: measured 104.6, raised by pin-bump from 103.5); 103.5 openvibe-shared v4.492.0 (2026-12-23: measured 103.1, raised by pin-bump from 102); 102 openvibe-shared v4.479.0 (2026-12-21: measured 101.7, raised by pin-bump from 99); 99 openvibe-shared v4.422.0 (2026-12-13: measured 98.6, raised by pin-bump from 95.5); 95.5 openvibe-shared v4.405.0 (2026-12-11: measured 95.5, raised by pin-bump from 94.5); 94.5 openvibe-shared v4.345.0 (2026-11-28: measured 94.1, raised by pin-bump from 94); 94 openvibe-shared v4.336.0 (2026-11-21: measured 93.7, raised by pin-bump from 93); 93 openvibe-shared v4.291.0 (2026-11-17: measured 92.9, raised by pin-bump from 86.5); 86.5 openvibe-shared v4.285.0 (2026-11-16: measured 86.1, raised by pin-bump from 86); 86 openvibe-shared v4.256.0 (2026-11-14: measured 85.6, raised by pin-bump from 71.5); 71.5 openvibe-shared v4.227.0 (2026-11-12: measured 71.1, raised by pin-bump from 69.5); 69.5 openvibe-shared v4.202.0 (2026-11-11: measured 69.2, raised by pin-bump from 69); 69: measured 68.9 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 67.4: measured 65.4 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    htmlBrotliKB: 17, // 17 openvibe-shared v4.481.0 (2026-12-21: measured 16.6, raised by pin-bump from 16.5); 16.5 openvibe-shared v4.422.0 (2026-12-13: measured 16.1, raised by pin-bump from 15.6); 15.6 openvibe-shared v4.406.0 (2026-12-11: measured 15.6 in the pin PR #432); 15.5 openvibe-shared v4.291.0 (2026-11-17: measured 15.2, raised by pin-bump from 14.5); 14.5: measured 14.3 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 13.1 with the phone folds (2026-10-30); 11.5 with the Part of OpenVibe section (Shared 4.13, 2026-10-26); 10.0 with those sections (2026-10-22); 7.4
    jsFiles: 7, // 7 openvibe-shared v4.583.0 (2026-12-30: measured 7, raised by pin-bump from 6); 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 5); 5 (theme-loader, web-runtime, navbar, footer, boost: openvibe-shared/shell adds web-runtime, 2026-10-04)
    jsRawKB: 394.5, // 394.5: measured 394.1 KB raw with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 393: measured 392.5 KB raw with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 376.4: measured 376.3 KB raw with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 375.1: measured 367.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 94, // 94: measured 93.7 KB brotli with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 89.8: measured 89.7 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 89.5: measured 87.5 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 6, // 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 4); 4 openvibe-shared v4.547.0 (2026-12-27: measured 4, raised by pin-bump from 3); 3 with kit.css (2026-10-29: the home's numbers strip, folds and examples list); 2; 1
    cssRawKB: 168, // 168 openvibe-shared v4.600.0 (2027-01-01: measured 167.7, raised by pin-bump from 167); 167 openvibe-shared v4.583.0 (2026-12-30: measured 166.8, raised by pin-bump from 166.5); 166.5 openvibe-shared v4.576.0 (2026-12-29: measured 166.3, raised by pin-bump from 157.5); 157.5 openvibe-shared v4.567.0 (2026-12-29: measured 157.1, raised by pin-bump from 156.5); 156.5 openvibe-shared v4.559.0 (2026-12-28: measured 156.1, raised by pin-bump from 155); 155 openvibe-shared v4.556.0 (2026-12-28: measured 154.6, raised by pin-bump from 154.5); 154.5 openvibe-shared v4.549.0 (2026-12-27: measured 154.3, raised by pin-bump from 153.5); 153.5 openvibe-shared v4.547.0 (2026-12-27: measured 153.3, raised by pin-bump from 127); 127 openvibe-shared v4.518.0 (2026-12-25: measured 126.7, raised by pin-bump from 126.5); 126.5 openvibe-shared v4.515.0 (2026-12-24: measured 126.3, raised by pin-bump from 125.5); 125.5 openvibe-shared v4.476.0 (2026-12-20: measured 125.3, raised by pin-bump from 123); 123 UI notes 1216 (2026-12-16: measured 122.7 with the quickstart scrollbar rule, raised from 122.5); 122.5, // 122.5 openvibe-shared v4.459.0 (2026-12-17: measured 122.2, raised by pin-bump from 122); 122 (2026-12-16: measured 121.7, softer status pills, from 121.5); 121.5 openvibe-shared v4.444.0 (2026-12-16: measured 121.5, raised by pin-bump from 121); 121 (2026-12-16: measured 120.8, a docs table's identifiers stay whole, UI note #1327); 120.5 openvibe-shared v4.434.0 (2026-12-14: measured 120.3, raised by pin-bump from 115.5); 115.5 starter lines wrap (2026-12-09: measured 115.1, UI note #414); 115 openvibe-shared v4.386.0 (2026-12-09: measured 114.8, raised by pin-bump from 114); 114 openvibe-shared v4.378.0 (2026-12-09: measured 114, raised by pin-bump from 113.5); 113.5 openvibe-shared v4.366.1 (2026-12-06: measured 113.3, raised by pin-bump from 111.5); 111.5 openvibe-shared v4.350.0 (2026-11-29: measured 111.2, raised by pin-bump from 111); 111 openvibe-shared v4.345.0 (2026-11-28: measured 110.7, raised by pin-bump from 110.5); 110.5 openvibe-shared v4.314.0 (2026-11-18: measured 110.2, raised by pin-bump from 110); 110 openvibe-shared v4.291.0 (2026-11-17: measured 109.8, raised by pin-bump from 103); 103 openvibe-shared v4.285.0 (2026-11-16: measured 102.6, raised by pin-bump from 101.5); 101.5 openvibe-shared v4.284.0 (2026-11-16: measured 101.2, raised by pin-bump from 98.5); 98.5 openvibe-shared v4.256.0 (2026-11-14: measured 98.3, raised by pin-bump from 97); 97 openvibe-shared v4.250.0 (2026-11-14: measured 97, raised by pin-bump from 93); 93 openvibe-shared v4.229.0 (2026-11-12: measured 92.6, raised by pin-bump from 89.5); 89.5: measured 89.0 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 88.6: measured 88.2 with openvibe-shared 4.172.0 (the paste form's segmented control, the page head), 2026-11-09
    cssBrotliKB: 30.5, // 30.5 openvibe-shared v4.600.0 (2027-01-01: measured 30.2, raised by pin-bump from 30); 30 openvibe-shared v4.576.0 (2026-12-29: measured 29.9, raised by pin-bump from 28); 28 openvibe-shared v4.559.0 (2026-12-28: measured 27.6, raised by pin-bump from 27.5); 27.5 openvibe-shared v4.547.0 (2026-12-27: measured 27.1, raised by pin-bump from 22.5); 22.5 openvibe-shared v4.506.0 (2026-12-24: measured 22.1, raised by pin-bump from 22); 22 (2026-12-16: measured 21.6, softer status pills, from 21.5); 21.5 openvibe-shared v4.434.0 (2026-12-14: measured 21.3, raised by pin-bump from 21); 21 starter lines wrap (2026-12-09: measured 20.6, UI note #414); 20.5 openvibe-shared v4.366.1 (2026-12-06: measured 20.2, raised by pin-bump from 20); 20 openvibe-shared v4.291.0 (2026-11-17: measured 19.7, raised by pin-bump from 19.0); 19.0: measured 18.6 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 18.3: measured 17.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    externalFiles: 2,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', SERVICES_PGLITE_DIR: pgliteDir,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        // 45 s, not 15: the shared host's PGlite boot (now including the D11 config tables) can take that long under load.
        for (let i = 0; i < 450 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (SERVICES_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
