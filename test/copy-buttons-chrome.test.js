'use strict';
/**
 * Copy buttons in real Chrome, at 390 (touch taps) and 1280 (keyboard): on a page opened directly, on a page
 * openvibe-shared/boost swaps in from another page that loads the same scripts (the app page's "helper" link to the
 * OAuth guide, its crumb to the project page), and after Back and Forward between them. Each time the button shows
 * and copies its own value; when the browser refuses the clipboard write, the value is selected for copying by hand
 * and the button says so. The clipboard is a recording stub, so a refusal can be asked for.
 */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/boot');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('copy-buttons-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const CLIPBOARD = `(() => {
  const copied = [];
  Object.defineProperty(window, '__copied', { value: copied });
  window.__refuse = false;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (s) => window.__refuse
    ? Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'))
    : (copied.push(String(s)), Promise.resolve()) } });
})();`;

(async () => {
    const t = await boot();
    const owner = t.network.addUser('copy-owner');
    const projectId = await t.project(owner, 'Copy project');
    const app = await t.app(owner, projectId);
    const token = t.signIn(owner).slice('services_at='.length);
    const callback = 'https://openvibe.services/oauth/test-callback';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copy-buttons-'));
    const b = await h.launch({ tmpDir: dir });
    try {
        for (const width of [390, 1280]) {
            const touch = width < 700;
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            await p.send('Network.setCookie', { name: 'services_at', value: token, url: t.base, path: '/' });
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: CLIPBOARD });
            const ev = (expr) => p.evaluate(expr);
            const until = (expr, what) => h.eventually(async () => { const v = await ev(expr); assert.ok(v, `${width}px: ${what}`); return v; }, { timeout: 8000 });

            // A tap at the element's centre on a phone (touch events); focus and Enter with the keyboard on a desktop.
            async function activate(sel) {
                const box = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
                assert.ok(box.w > 0 && box.h > 0, `${width}px: ${sel} is visible`);
                if (touch) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y }] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    return;
                }
                await ev(`document.querySelector(${JSON.stringify(sel)}).focus()`);
                await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
                await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            }
            const button = (target) => `button.copy[data-copy="${target}"]`;
            async function copies(target, value, where) {
                const sel = button(target);
                await until(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); return b && !b.hidden && b.getClientRects().length > 0; })()`, `${where}: the ${target} Copy button shows`);
                const before = await ev('window.__copied.length');
                await activate(sel);
                await until(`window.__copied.length === ${before + 1} && window.__copied[${before}] === ${JSON.stringify(value)}`, `${where}: ${target} copied its value`);
                await until(`document.querySelector(${JSON.stringify(sel)}).textContent === 'Copied'`, `${where}: the button says Copied`);
            }
            async function refused(target, value, where) {
                const sel = button(target);
                await ev('window.getSelection().removeAllRanges(); window.__refuse = true');
                await activate(sel);
                await until(`document.querySelector(${JSON.stringify(sel)}).textContent === 'Selected: copy it'`, `${where}: a refused write says the value is selected`);
                assert.strictEqual(await ev('window.getSelection().toString()'), value, `${width}px ${where}: the value is selected for copying by hand`);
                await ev('window.__refuse = false');
            }
            const origin = () => ev('performance.timeOrigin');
            const moves = () => ev('window.OVBoost && window.OVBoost.controller ? window.OVBoost.controller.stats().moves : -1');

            // Direct: the OAuth guide opened as a page of its own.
            await p.goto(`${t.base}/oauth`);
            await copies('#test-callback', callback, 'direct');
            await refused('#test-callback', callback, 'direct');

            // Same-script navigation: the app page and the guide load the same scripts, so boost swaps <main>.
            await p.goto(`${t.base}/projects/${projectId}/apps/${app.id}`);
            const appDoc = await origin();
            await until('!!(window.OVBoost && window.OVBoost.controller)', 'boost started');
            await activate(`a[href="/oauth?client_id=${app.id}"]`);
            await until(`location.pathname === '/oauth' && document.querySelector('#test-callback') !== null`, 'the helper link opened the guide');
            assert.strictEqual(await origin(), appDoc, `${width}px: the guide was swapped in, not loaded`);
            assert.strictEqual(await moves(), 1);
            await copies('#test-callback', callback, 'after a link');
            await refused('#test-callback', callback, 'after a link');

            // Back to the app page, Forward to the guide: both swapped by boost.
            await ev('history.back()');
            await until(`location.pathname === ${JSON.stringify(`/projects/${projectId}/apps/${app.id}`)} && !document.querySelector('#test-callback')`, 'Back reached the app page');
            await ev('history.forward()');
            await until(`location.pathname === '/oauth' && document.querySelector('#test-callback') !== null`, 'Forward reached the guide');
            assert.strictEqual(await origin(), appDoc, `${width}px: Back and Forward swapped in place`);
            assert.strictEqual(await moves(), 3);
            await copies('#test-callback', callback, 'after Forward');

            // The project page's ids: reached from the app page's crumb, swapped in too.
            await ev('history.back()');
            await until(`location.pathname === ${JSON.stringify(`/projects/${projectId}/apps/${app.id}`)}`, 'Back reached the app page again');
            await activate(`main nav.crumbs a[href="/projects/${projectId}"]`);
            await until(`location.pathname === ${JSON.stringify(`/projects/${projectId}`)} && document.querySelector('#project-id') !== null`, 'the crumb opened the project page');
            assert.strictEqual(await origin(), appDoc, `${width}px: the project page was swapped in, not loaded`);
            await copies('#project-id', projectId, 'project page');
            await copies(`#app-id-${app.id}`, app.id, 'project page');
            await refused(`#app-id-${app.id}`, app.id, 'project page');

            await p.close();
        }
        console.log('copy-buttons-chrome: direct, link, Back and Forward at 390 (touch) and 1280 (keyboard), copy and refusal');
    } finally { await b.close(); await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
