'use strict';
/**
 * "On this page" jump links in real Chrome (plan 213; UI notes #180, #2181, #2339), on the webhook tester and the AI,
 * Vibes and Balance guides, at 390 px (touch) and 1280 px, in a dark (Abyss) and a light (Bright) theme:
 *   - every page has the same block (render/short.js jumpLinks), and nothing else in its place;
 *   - on a phone it is one closed 44 px row that says how many places it holds; a tap opens it, each link is a 44 px
 *     row, and a tap on one lands on its section;
 *   - on a computer there is no row to open: the links show at once, in one line, and a click lands on the section;
 *   - the links are readable on the theme (contrast 4.5:1 or more) and the page never scrolls sideways.
 */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/boot');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('jump-links-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const PAGES = [
    { path: '/tools/webhooks', links: ['#verify-delivery', '#sample-delivery'] },
    { path: '/docs/ai', links: ['#start', '#models', '#answer', '#prices', '#stream', '#errors', '#keys'] },
    { path: '/docs/vibes', links: ['#what', '#steps', '#sdk', '#http', '#webhooks', '#sandbox', '#refunds', '#payouts', '#limits'] },
    { path: '/docs/balance', links: ['#who', '#usage', '#read', '#add', '#move', '#sandbox', '#words'] },
];
const THEMES = [{ id: 'abyss', mode: 'dark' }, { id: 'bright', mode: 'light' }];

// The block's state as the browser draws it: the row, the links' boxes and colours, the page's own background.
const STATE = `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
  const bgOf = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; const m = c.match(/[\\d.]+/g); if (m && (m.length < 4 || +m[3] > .5)) return c; } return 'rgb(255,255,255)'; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const blocks = [...document.querySelectorAll('main details.jump')];
  const d = blocks[0];
  if (!d) return { blocks: 0, old: document.querySelectorAll('main .mx-jump, main p.jump').length };
  const s = d.querySelector('summary').getBoundingClientRect();
  const links = [...d.querySelectorAll('nav a')].map((a) => { const r = a.getBoundingClientRect(); return { href: a.getAttribute('href'), w: r.width, h: r.height, top: Math.round(r.top + scrollY), shown: a.checkVisibility() && r.width > 0 && r.height > 0, contrast: ratio(getComputedStyle(a).color, bgOf(a)) }; });
  return { blocks: blocks.length, old: document.querySelectorAll('main .mx-jump, main p.jump').length, open: d.open, row: { w: s.width, h: s.height, text: d.querySelector('summary').textContent },
    links, sheet: !!document.querySelector('link[rel=stylesheet][href^="/css/jump.css"]'), pageLum: lum(bgOf(document.body)), sideways: document.scrollingElement.scrollWidth - innerWidth };
})()`;

(async () => {
    const t = await boot();
    // The AI guide is behind the explorer switch: open it in this test's own database only.
    await t.ctx.aiConfig.store.apply({ model_explorer: true }, { actor: { type: 'user', id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' }, reason: 'test: open the AI guide' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jump-links-'));
    const b = await h.launch({ tmpDir: dir });
    let checked = 0;
    try {
        for (const width of [390, 1280]) {
            const phone = width < 700;
            for (const theme of THEMES) {
                const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('ov_theme', JSON.stringify({ id: ${JSON.stringify(theme.id)} })); } catch (e) {}` });
                const ev = (expr) => p.evaluate(expr);
                const until = (expr, what) => h.eventually(async () => { const v = await ev(expr); assert.ok(v, what); return v; }, { timeout: 8000 });
                async function press(sel, where) {
                    const box = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, hit: e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) }; })()`);
                    assert.ok(box.w > 0 && box.h > 0 && box.hit, `${where}: ${sel} is on screen and nothing covers it`);
                    if (phone) {
                        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y }] });
                        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    } else {
                        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
                    }
                }
                for (const page of PAGES) {
                    const where = `${page.path} at ${width}px ${theme.id}`;
                    await p.goto(`${t.base}${page.path}`);
                    let s = await until(STATE, `${where}: the page drew`);
                    assert.strictEqual(s.blocks, 1, `${where}: one jump block`);
                    assert.strictEqual(s.old, 0, `${where}: no older jump line beside it`);
                    assert.ok(s.sheet, `${where}: the page loads css/jump.css`);
                    assert.deepStrictEqual(s.links.map((l) => l.href), page.links, `${where}: the links, in order`);
                    assert.ok(theme.mode === 'light' ? s.pageLum > .5 : s.pageLum < .5, `${where}: the ${theme.mode} theme is painted (${s.pageLum.toFixed(2)})`);
                    assert.ok(s.sideways <= 0, `${where}: no sideways scroll (${s.sideways} px)`);
                    assert.strictEqual(s.open, false, `${where}: the block is closed in the markup`);
                    if (phone) {
                        assert.ok(s.row.w > 0 && s.row.h >= 44, `${where}: the row is a 44 px target (${s.row.h})`);
                        assert.match(s.row.text, new RegExp(`On this page\\s*${page.links.length} places`), `${where}: the row says how many places`);
                        assert.ok(s.links.every((l) => !l.shown), `${where}: the links are folded`);
                        await press('main details.jump > summary', where);
                        s = await until(`(() => { const s = ${STATE}; return s.open && s.links.every((l) => l.shown) && s; })()`, `${where}: a tap opens the list`);
                        for (const l of s.links) assert.ok(l.h >= 44, `${where}: ${l.href} is a 44 px row (${l.h})`);
                        assert.strictEqual(new Set(s.links.map((l) => l.top)).size, s.links.length, `${where}: one link per row`);
                    } else {
                        assert.ok(s.row.h === 0, `${where}: no row to open on a computer`);
                        assert.ok(s.links.every((l) => l.shown), `${where}: the links show at once`);
                        assert.strictEqual(new Set(s.links.map((l) => l.top)).size, 1, `${where}: the links sit in one line (${s.links.map((l) => l.top)})`);
                    }
                    for (const l of s.links) assert.ok(l.contrast >= 4.5, `${where}: ${l.href} is readable (${l.contrast.toFixed(2)}:1)`);
                    assert.ok(s.sideways <= 0, `${where}: still no sideways scroll`);
                    const last = page.links[page.links.length - 1];
                    await press(`main details.jump nav a[href="${last}"]`, where);
                    await until(`location.hash === ${JSON.stringify(last)} && (() => { const r = document.querySelector(${JSON.stringify(last)}).getBoundingClientRect(); return r.top >= -1 && r.top < innerHeight - 40; })()`, `${where}: ${last} lands on its section`);
                    checked++;
                }
                await p.close();
            }
        }
        assert.strictEqual(checked, PAGES.length * 2 * THEMES.length);
        // The rules ride only on the pages that draw the block, so the home page's CSS budget (perf-budget) does not carry them.
        const home = (await t.get('/')).text;
        assert.doesNotMatch(home, /css\/jump\.css/, 'the home page does not load css/jump.css');
        assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'services.css'), 'utf8'), /\.jump\b/, 'services.css, which every page loads, has no jump rules');
        console.log(`jump-links-chrome: ${checked} views — ${PAGES.length} pages at 390 (touch) and 1280, Abyss and Bright: folded on a phone, one line on a computer, 44 px rows, each link lands`);
    } finally { await b.close(); await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
