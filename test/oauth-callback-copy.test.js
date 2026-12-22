'use strict';
/**
 * The OAuth guide's test callback address is a fact of its own with a Copy button, not a URL buried in step 1's
 * prose (plan 213, UI note #2340). The button stays hidden without JavaScript (the address is selectable as text),
 * and copy.js puts back each button's own label after "Copied" instead of renaming every button "Copy secret".
 * copy.js shows the buttons of every <main> boost swaps in, and a refused clipboard write selects the value instead.
 * The same paths in real Chrome: test/copy-buttons-chrome.test.js.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();

    await check('the test callback is its own fact with a Copy button that points at it, and step 1 no longer spells it out', async () => {
        const r = await t.get('/oauth');
        assert.strictEqual(r.status, 200);
        const facts = r.text.match(/<dl class="facts">([\s\S]*?)<\/dl>/)[1];
        assert.match(facts, /<dt>Test callback<\/dt><dd><span id="test-callback"><code>https:\/\/openvibe\.services\/oauth\/test-callback<\/code><\/span> <button type="button" class="copy" data-copy="#test-callback" hidden>Copy<\/button>/);
        assert.ok(facts.indexOf('<dt>Test callback</dt>') < facts.indexOf('<dt>Authorize</dt>'), 'the callback comes first: it is what step 1 registers');
        const steps = r.text.match(/<ol class="steps">([\s\S]*?)<\/ol>/)[1];
        assert.doesNotMatch(steps, /oauth\/test-callback/, 'step 1 points at the fact instead of repeating the address inline');
        assert.match(steps, /register the <strong>test callback<\/strong> from the list above/);
        assert.match(r.text, /<script src="[^"]*js\/copy\.js[^"]*" defer><\/script>/, 'the page loads the copy script');
    });

    // copy.js in a small fake page: buttons, the document's listeners, the clipboard and the selection are recorded.
    // `first` are the buttons already in the page when the script runs; mount() replaces <main> as a boost swap does.
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'copy.js'), 'utf8');
    function fakePage({ clipboard = true, refuse = false, first = [] } = {}) {
        const listeners = {};
        const timers = [];
        const copied = [];
        const selected = [];
        const targets = {};
        let buttons = [];
        const mount = (list) => {
            buttons = list.map(([sel, value, label = 'Copy']) => {
                targets[sel] = { textContent: value };
                const b = { hidden: true, textContent: label, getAttribute: () => sel, closest: (q) => (q === 'button.copy[data-copy]' ? b : null) };
                return b;
            });
            return buttons;
        };
        const initial = mount(first);
        const document = {
            querySelectorAll: () => buttons,
            querySelector: (sel) => targets[sel] || null,
            addEventListener: (e, f) => { (listeners[e] = listeners[e] || []).push(f); },
            createRange: () => ({ selectNodeContents(n) { this.node = n; } }),
        };
        const window = { getSelection: () => ({ removeAllRanges() { selected.length = 0; }, addRange(r) { selected.push(r.node.textContent); } }) };
        const navigator = clipboard ? { clipboard: { writeText: (s) => (refuse ? Promise.reject(new Error('NotAllowedError')) : (copied.push(s), Promise.resolve())) } } : {};
        vm.runInNewContext(src, { document, window, navigator, Promise, setTimeout: (f) => timers.push(f), clearTimeout: () => {} });
        return {
            initial, listeners, timers, copied, selected, mount,
            fire: (e) => (listeners[e] || []).forEach((f) => f({})),
            click: async (b) => { (listeners.click || []).forEach((f) => f({ target: b })); await new Promise((res) => setImmediate(res)); },
        };
    }
    const CALLBACK = 'https://openvibe.services/oauth/test-callback';

    await check('a copy button copies its own value and gets its own label back', async () => {
        const pg = fakePage({ first: [['#test-callback', CALLBACK], ['#client-secret', 'ovsec_x', 'Copy secret']] });
        const [btn, secret] = pg.initial;
        assert.strictEqual(btn.hidden, false, 'shown once the clipboard is there');
        await pg.click(btn);
        assert.deepStrictEqual(pg.copied, [CALLBACK]);
        assert.strictEqual(btn.textContent, 'Copied');
        pg.timers.splice(0).forEach((f) => f());
        assert.strictEqual(btn.textContent, 'Copy', 'its own label, not "Copy secret"');
        await pg.click(secret);
        pg.timers.splice(0).forEach((f) => f());
        assert.strictEqual(secret.textContent, 'Copy secret');
    });

    await check('a button in a page boost swaps in is shown and copies (one listener serves every mount)', async () => {
        const pg = fakePage({ first: [['#app-id-1', 'app_1']] });
        assert.strictEqual(pg.initial[0].hidden, false);
        const [swapped] = pg.mount([['#test-callback', CALLBACK]]);
        assert.strictEqual(swapped.hidden, true, 'new <main>: the script does not run again');
        pg.fire('ov:boost:load');
        assert.strictEqual(swapped.hidden, false, 'shown on ov:boost:load');
        await pg.click(swapped);
        assert.deepStrictEqual(pg.copied, [CALLBACK]);
        assert.strictEqual(swapped.textContent, 'Copied');
    });

    await check('a refused clipboard write selects the value of a span and says so', async () => {
        const pg = fakePage({ refuse: true, first: [['#test-callback', CALLBACK]] });
        const [btn] = pg.initial;
        await pg.click(btn);
        await new Promise((res) => setImmediate(res));
        assert.deepStrictEqual(pg.selected, [CALLBACK], 'the text is selected for copying by hand');
        assert.strictEqual(btn.textContent, 'Selected: copy it');
        pg.timers.splice(0).forEach((f) => f());
        assert.strictEqual(btn.textContent, 'Copy');
    });

    await check('without the clipboard API the buttons stay hidden, also after a swap', async () => {
        const pg = fakePage({ clipboard: false, first: [['#test-callback', CALLBACK]] });
        assert.strictEqual(pg.initial[0].hidden, true);
        const [later] = pg.mount([['#project-id', 'prj_1']]);
        pg.fire('ov:boost:load');
        assert.strictEqual(later.hidden, true);
    });

    await check('the project page loads the copy script and its id buttons start hidden', async () => {
        const owner = t.network.addUser('ids-owner');
        const projectId = await t.project(owner, 'Ids');
        const app = await t.app(owner, projectId);
        const r = await t.get(`/projects/${projectId}`, { as: owner });
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<script src="[^"]*js\/copy\.js[^"]*" defer><\/script>/);
        assert.match(r.text, /<button type="button" class="copy" data-copy="#project-id" hidden>Copy<\/button>/);
        assert.ok(r.text.includes(`<button type="button" class="copy" data-copy="#app-id-${app.id}" hidden>Copy</button>`));
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
