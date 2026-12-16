'use strict';
/**
 * Sign-in with PKCE S256, the outbox relay with Services' own service token, truthful readiness,
 * /release.json, loopback-only /metrics, pages useful without JavaScript, and form protection.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');

/** Every Set-Cookie of a response as a Cookie header (the SDK's flow spans several cookies). */
const cookieHeader = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

(async () => {
    const t = await boot();
    const user = t.network.addUser('kim');

    await check('login redirects to Network with state and an S256 code challenge', async () => {
        const r = await t.get('/auth/login?next=/projects');
        assert.strictEqual(r.status, 302);
        const loc = new URL(r.headers.get('location'));
        assert.strictEqual(loc.origin + loc.pathname, `${t.network.url}/oauth/authorize`);
        assert.strictEqual(loc.searchParams.get('client_id'), 'services');
        assert.strictEqual(loc.searchParams.get('code_challenge_method'), 'S256');
        assert.match(loc.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
        assert.match(loc.searchParams.get('state'), /^[A-Za-z0-9_-]{32}$/);
        const set = r.headers.getSetCookie().join('\n');
        assert.match(set, /ov_oauth_state=[^;]+;.*Path=\/auth.*HttpOnly/i);
        assert.match(set, /ov_oauth_verifier=[^;]+;.*Path=\/auth.*HttpOnly/i);
        assert.match(set, /ov_oauth_next=%2Fprojects|ov_oauth_next=\/projects/);
    });

    await check('callback exchanges the code with the matching verifier and sets httpOnly session cookies', async () => {
        const login = await t.get('/auth/login?next=/projects');
        const loc = new URL(login.headers.get('location'));
        const flowCookie = cookieHeader(login);
        const code = t.network.issueCode(user, loc.searchParams.get('code_challenge'));
        const r = await t.get(`/auth/callback?code=${code}&state=${loc.searchParams.get('state')}`, { cookie: flowCookie });
        assert.strictEqual(r.status, 302, r.text);
        assert.strictEqual(r.headers.get('location'), '/projects');
        const set = r.headers.get('set-cookie');
        assert.match(set, /ov_token=[^;]+;.*HttpOnly/i);
        assert.match(set, /ov_refresh=[^;]+;.*HttpOnly/i);
        assert.match(set, /services_at=;/, 'the legacy access cookie is cleared once the SDK session is written');
        const at = set.match(/ov_token=([^;]+)/)[1];
        const me = await t.get('/auth/me', { cookie: `ov_token=${at}` });
        assert.strictEqual(me.json().user.username, 'kim');
        assert.ok(!me.text.includes(at), '/auth/me never returns the token');
        const legacy = await t.get('/auth/me', { cookie: `services_at=${t.network.userToken(user)}` });
        assert.strictEqual(legacy.json().user.username, 'kim');
    });

    await check('a lost flow or a used code recovers once, then shows the page (never a bare line)', async () => {
        const login = await t.get('/auth/login');
        const loc = new URL(login.headers.get('location'));
        const flowCookie = cookieHeader(login);
        const code = t.network.issueCode(user, loc.searchParams.get('code_challenge'));
        const lost = await t.get(`/auth/callback?code=${code}&state=${loc.searchParams.get('state')}`);
        assert.strictEqual(lost.status, 302, 'a lost flow starts the sign-in once more');
        assert.strictEqual(lost.headers.get('location'), '/auth/login');
        assert.match(lost.headers.get('set-cookie'), /ov_oauth_retry=1/);
        const again = await t.get(`/auth/callback?code=${code}&state=${loc.searchParams.get('state')}`, { cookie: 'ov_oauth_retry=1' });
        assert.strictEqual(again.status, 400);
        assert.match(again.text, /Try again/);
        const other = t.network.issueCode(user, crypto.createHash('sha256').update('another-verifier').digest('base64url'));
        const mismatch = await t.get(`/auth/callback?code=${other}&state=${loc.searchParams.get('state')}`, { cookie: flowCookie });
        assert.strictEqual(mismatch.status, 302, 'a code the Network refuses starts the sign-in once more');
        const mismatchAgain = await t.get(`/auth/callback?code=${other}&state=${loc.searchParams.get('state')}`, { cookie: `${flowCookie}; ov_oauth_retry=1` });
        assert.strictEqual(mismatchAgain.status, 400, 'the second failure shows the page');
    });

    await check('next= only accepts same-site paths', async () => {
        const r = await t.get('/auth/login?next=//evil.example/x');
        const nextCookie = r.headers.getSetCookie().find((c) => c.startsWith('ov_oauth_next='));
        assert.ok(!nextCookie || /^ov_oauth_next=;/.test(nextCookie), 'nothing off-site is remembered as next');
        const loc = new URL(r.headers.get('location'));
        assert.strictEqual(loc.searchParams.get('client_id'), 'services');
    });

    await check('forms need the form token and a same-site Origin', async () => {
        const noToken = await t.get('/projects', { as: user, form: { name: 'x', csrf: 'nope' } });
        assert.strictEqual(noToken.status, 403);
        const crossSite = await t.get('/projects', { as: user, form: { name: 'x' }, headers: { origin: 'https://evil.example' } });
        assert.strictEqual(crossSite.status, 403);
        const ok = await t.get('/projects', { as: user, form: { name: 'x' }, headers: { origin: 'https://openvibe.services' } });
        assert.strictEqual(ok.status, 303);
    });

    await check('readiness is truthful: required db, docs and OAuth client; Network and relay optional', async () => {
        const r = await t.get('/api/ready');
        const b = r.json();
        assert.strictEqual(r.status, 200);
        assert.strictEqual(b.checks.db.status, 'ok');
        assert.strictEqual(b.checks.docs.status, 'ok');
        assert.strictEqual(b.checks.network_jwks.status, 'ok');
        assert.strictEqual(b.checks.network.status, 'ok');
        assert.strictEqual(b.checks.events_relay.status, 'fail', 'EVENTS_URL is unset in this boot, and it says so');
        assert.ok(b.degraded.includes('events_relay'));
        assert.strictEqual(b.checks.oauth_client.status, 'ok');
        assert.strictEqual(b.checks.oauth_client.required, true);
    });

    await check('/release.json and /metrics (loopback only)', async () => {
        const rel = await t.get('/release.json');
        assert.strictEqual(rel.status, 200);
        assert.strictEqual(rel.json().service, 'services');
        assert.deepStrictEqual(require('openvibe-contracts').validate('registry.release-manifest@1', rel.json()).errors, []);
        assert.strictEqual(rel.json().metrics_url, '/release-metrics');
        const m = await t.get('/metrics');
        assert.strictEqual(m.status, 200);
        assert.match(m.text, /http_requests_total|release_info/);
        const proxied = await t.get('/metrics', { headers: { 'x-forwarded-for': '203.0.113.9' } });
        assert.notStrictEqual(proxied.status, 200, 'a proxied request is not loopback');
    });

    await check('public pages are complete without JavaScript (forms, server-rendered nav, SSR footer)', async () => {
        for (const p of ['/', '/docs', '/oauth', '/tools/webhooks', '/manifests/validate', '/policy/transparency']) {
            const r = await t.get(p);
            assert.strictEqual(r.status, 200, p);
            assert.match(r.text, /<div id="navbar-mount"><nav class="openvibe-navbar"[^>]*data-ov-server-nav="true"/, `${p}: the server-rendered navbar is in the first HTML`);
            assert.match(r.text, /<footer id="ov-footer"/);
            assert.match(r.text, /<main id="main"/);
        }
        // The OAuth guide's step 4 is about the authorization code (UI note #1407: a rename sweep made it 'Services are single use').
        const oauth = await t.get('/oauth');
        assert.match(oauth.text, /Authorization codes are single-use and expire after 5 minutes/);
        assert.doesNotMatch(oauth.text, /Services are single use/);
        const hook = await t.get('/tools/webhooks');
        assert.match(hook.text, /<form method="post" action="\/tools\/webhooks\/verify"/);
    });

    await check('the OAuth test callback shows what came back and never exchanges it', async () => {
        const before = t.network.tokenRequests.length;
        const r = await t.get('/oauth/test-callback?code=abc123&state=s1');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<code>abc123<\/code>/);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.strictEqual(r.headers.get('referrer-policy'), 'no-referrer');
        assert.match(r.text, /noindex/);
        assert.strictEqual(t.network.tokenRequests.length, before, 'no token request');
        const err = await t.get('/oauth/test-callback?error=access_denied&state=s1');
        assert.strictEqual(err.status, 400);
        assert.match(err.text, /access_denied/);
        const xss = await t.get('/oauth/test-callback?code=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
        assert.ok(!xss.text.includes('<script>alert(1)</script>'));
    });

    await check('the OAuth helper builds a PKCE authorize URL for the developer\'s app', async () => {
        const r = await t.get('/oauth?client_id=app_01JABCDEFGHJKMNPQRSTVWXYZ0&scope=media.object.upload');
        const url = new URL(r.text.match(/<a href="([^"]+oauth\/authorize[^"]+)"/)[1].replace(/&amp;/g, '&'));
        assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256');
        const verifier = r.text.match(/code_verifier<\/dt><dd><code>([A-Za-z0-9_-]{43})<\/code>/)[1];
        assert.strictEqual(crypto.createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));
        assert.strictEqual(url.searchParams.get('redirect_uri'), 'https://openvibe.services/oauth/test-callback');
    });

    await t.close();

    // ── Outbox relay: Services' own token, events.event.publish, to Events ──
    const t2 = await boot({ relay: true });
    await check('with EVENTS_URL set, the relay publishes services.app.* with Services\' own service token', async () => {
        const owner = t2.network.addUser('rel');
        const p = await t2.project(owner);
        const a = await t2.app(owner, p);
        const manifest = JSON.stringify(require('../server/domain/manifests').template('app', { appId: a.id, projectId: p }));
        const c = await t2.get(`/projects/${p}/apps/${a.id}/releases`, { as: owner, form: { kind: 'app', manifest, intent: 'create' } });
        const id = c.headers.get('location').split('/').pop();
        await t2.get(`/releases/${id}/publish`, { as: owner, form: {} });
        for (let i = 0; i < 60 && !t2.events.published.length; i++) await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual(t2.events.published.length, 1);
        assert.strictEqual(t2.events.published[0].sub, 'svc:services');
        assert.strictEqual(t2.events.published[0].event.event_type, 'services.app.published');
        const tok = t2.network.tokenRequests.find((x) => x.client_id === 'services' && x.grant_type === 'client_credentials');
        assert.strictEqual(tok.audience, 'openvibe.events');
        assert.strictEqual(tok.scope, 'events.event.publish');
        const ready = (await t2.get('/api/ready')).json();
        assert.strictEqual(ready.checks.events_relay.status, 'ok');
    });
    await t2.close();
    done();
})();
