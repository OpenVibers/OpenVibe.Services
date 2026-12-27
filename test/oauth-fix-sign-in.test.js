'use strict';
/**
 * /oauth/test-callback has "Fix a failed sign-in" (plan 213): every answer Network can give an app's sign-in, in
 * Network's own words (wrong redirect URI, PKCE, state, code used or expired), each linked to the /oauth step that
 * fixes it. An ?error= that arrives is explained above the list and marked in it.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { FAILURES, STEPS } = require('../server/domain/oauth-failures');
const { esc } = require('../server/render/html');

// The page's own content: the shared footer after </main> marks the site it is on with aria-current.
const main = (page) => {
    const from = page.indexOf('<main'), to = page.indexOf('</main>');
    assert.ok(from >= 0 && to > from, 'the page has its <main>');
    return page.slice(from, to);
};

(async () => {
    const t = await boot();

    await check('every step the list links to exists on the /oauth guide under its own id', async () => {
        const r = await t.get('/oauth');
        const steps = r.text.match(/<ol class="steps">([\s\S]*?)<\/ol>/)[1];
        for (const [n, title] of Object.entries(STEPS)) {
            assert.match(steps, new RegExp(`<li id="step-${n}"><strong>${title.split(' ').slice(0, 3).join(' ')}`), `step ${n}`);
        }
    });

    await check('the callback lists Network\'s real errors, each with its guide step and fix', async () => {
        const r = await t.get('/oauth/test-callback?code=abc123&state=s1');
        assert.strictEqual(r.status, 200);
        const fix = main(r.text).slice(main(r.text).indexOf('<h2 id="fix">Fix a failed sign-in</h2>'));
        assert.ok(fix.length > 40, 'the section is on the page');
        for (const [error, description] of [
            ['Invalid redirect_uri'],
            ['invalid_request', 'apps must send a PKCE code_challenge with code_challenge_method=S256'],
            ['sandbox apps can only be authorized by members of their project'],
            ['interaction_required'], ['invalid_scope'],
            ['invalid_grant', 'Redirect URI mismatch'],
            ['invalid_grant', 'PKCE verification failed'],
            ['invalid_grant', 'Code already used'],
            ['invalid_grant', 'Authorization code expired'],
            ['invalid_client', 'Invalid client credentials'],
            ['invalid_client', 'public apps have no client secret'],
        ]) {
            const head = `<li><p><code>${error}</code>${description ? ` <code>${description}</code>` : ''}<br>`;
            assert.ok(fix.includes(head), `listed: ${error} ${description || ''}`);
            const f = FAILURES.find((x) => x.error === error && x.description === description);
            const item = fix.slice(fix.indexOf(head) + head.length).match(/^([\s\S]*?)<\/p><\/li>/)[1];
            assert.ok(item.includes(`${esc(f.means)} `) && item.includes(`: ${esc(f.fix)}`), `${error} says what it means and the fix`);
            assert.ok(item.includes(`<a href="/oauth#step-${f.step}">Step ${f.step}, ${STEPS[f.step]}</a>`), `${error} links its step`);
        }
        assert.match(fix, /<li><p>state does not match<br>[\s\S]*?<a href="\/oauth#step-4">Step 4, Network redirects back<\/a>: Refuse it/);
        assert.match(fix, /<h3>Network shows an error page instead of sending the person back<\/h3>/);
        assert.match(fix, /<h3>Your server gets it from POST \/oauth\/token<\/h3>/);
        assert.doesNotMatch(fix, /aria-current|this one/, 'nothing is marked when no error arrived');
        const empty = await t.get('/oauth/test-callback');
        assert.match(empty.text, /<h2 id="fix">Fix a failed sign-in<\/h2>/, 'shown before anything arrives too');
    });

    // Network (server/auth/oauth-routes.js, public/js/login.js) never puts error=access_denied on an app's callback: a
    // sandbox app opened by a non-member is refused by POST /oauth/confirm (403) and the person stays on Network's page.
    await check('a sandbox non-member is listed where Network stops, not as an ?error= Network never sends', async () => {
        const r = await t.get('/oauth/test-callback');
        const fix = r.text.slice(r.text.indexOf('<h2 id="fix">'));
        assert.doesNotMatch(fix, /access_denied/, 'Network sends no access_denied to an app');
        const page = fix.slice(0, fix.indexOf('<h3>Your callback gets ?error=</h3>'));
        assert.match(page, /<code>sandbox apps can only be authorized by members of their project<\/code><br>[^<]*not a member[\s\S]*?<a href="\/oauth#step-3">/);
        const denied = await t.get('/oauth/test-callback?error=access_denied&state=s1');
        assert.match(denied.text, /Network returned <code>access_denied<\/code>\. It is not one of the answers listed below/);
        assert.doesNotMatch(main(denied.text), /aria-current/);
    });

    // handleTokenRequest: a public app that sends a secret gets 'public apps have no client secret', never
    // 'Invalid client credentials'; a code over an hour past expiry is deleted and answers 'Invalid authorization code'.
    await check('each token answer is explained by the causes that give that exact text', async () => {
        const r = await t.get('/oauth/test-callback');
        const item = (d) => { const i = r.text.indexOf(`<code>${d}</code><br>`); assert.ok(i > 0, d); return r.text.slice(i, r.text.indexOf('</li>', i)); };
        assert.doesNotMatch(item('Invalid client credentials'), /public app/i, 'a public app sending a secret has its own answer');
        assert.match(item('public apps have no client secret'), /public app sent a client_secret/);
        assert.match(item('Invalid authorization code'), /an hour/, 'a long-expired code is deleted and answers this');
    });

    await check('an ?error= that arrives is explained with its fix and marked in the list', async () => {
        const r = await t.get('/oauth/test-callback?error=interaction_required&state=s1');
        assert.strictEqual(r.status, 400);
        assert.match(r.text, /Network returned <code>interaction_required<\/code>\. The request had prompt=none\.[\s\S]*?<a href="\/oauth#step-3">Step 3, Send the browser to authorize<\/a>: Remove prompt from the authorize URL\./);
        assert.match(r.text, /<li aria-current="true"><p><code>interaction_required<\/code> <span class="badge warn">this one<\/span><br>/);
        assert.strictEqual((main(r.text).match(/aria-current/g) || []).length, 1, 'only that answer is marked');
        const odd = await t.get('/oauth/test-callback?error=%3Cb%3Ex%3C%2Fb%3E&error_description=odd');
        assert.ok(!odd.text.includes('<b>x</b>'), 'an unknown error is escaped');
        assert.match(odd.text, /Network returned <code>&lt;b&gt;x&lt;\/b&gt;<\/code>: odd\. It is not one of the answers listed below/);
        assert.doesNotMatch(main(odd.text), /aria-current/);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
