'use strict';
/**
 * The OAuth guide's test callback address is a fact of its own with a Copy button, not a URL buried in step 1's
 * prose (plan 213, UI note #2340). The button stays hidden without JavaScript (the address is selectable as text),
 * and copy.js puts back each button's own label after "Copied" instead of renaming every button "Copy secret".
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

    await check('a copy button keeps its own label after copying', async () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'copy.js'), 'utf8');
        const btn = { hidden: true, textContent: 'Copy', getAttribute: () => '#test-callback', listeners: {}, addEventListener(e, f) { this.listeners[e] = f; } };
        const target = { textContent: 'https://openvibe.services/oauth/test-callback' };
        const copied = [];
        const timers = [];
        vm.runInNewContext(src, {
            document: { querySelectorAll: () => [btn], querySelector: () => target },
            navigator: { clipboard: { writeText: (s) => { copied.push(s); return Promise.resolve(); } } },
            setTimeout: (f) => timers.push(f),
        });
        assert.strictEqual(btn.hidden, false, 'shown once the clipboard is there');
        btn.listeners.click();
        await new Promise((res) => setImmediate(res));
        assert.deepStrictEqual(copied, ['https://openvibe.services/oauth/test-callback']);
        assert.strictEqual(btn.textContent, 'Copied');
        timers.forEach((f) => f());
        assert.strictEqual(btn.textContent, 'Copy', 'its own label, not "Copy secret"');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
