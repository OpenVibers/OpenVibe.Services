'use strict';
// The write half of the crawler, on its own: a write request that never reached the app is not coverage,
// every write request carries the app's own Origin, and every body a write can arrive in is asked as its own
// case - the body the parser refuses, the body a browser sends (a form) and the body an API client sends
// (JSON) - so the route's own answer can be told apart from the refusal that stands in front of it.
const assert = require('assert');
const { crawlWrites, BODIES, BROKEN, WELL_FORMED, GUARD_CODES } = require('./security-crawl');

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.services';
/** An app with one route that has a parameter: the crawler needs its router stack. */
const APP = { _router: { stack: [{ route: { path: '/thing/:id', methods: { get: true, post: true } } }] } };
/** The refusals this app names, so a refusal can be told apart from the handler's own answer. */
const REFUSALS = ['Form expired', 'Sign in'];

(async () => {
    // A write request that never reached the app is not coverage.
    const dead = { get: async () => { throw new Error('the socket died before the answer'); } };
    const missed = await crawlWrites(dead, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN });
    assert.equal(missed.asked, 6, 'the route and path, as two people, with three bodies');
    assert.equal(missed.answered, 0, 'not one of them got an answer');
    assert.equal(missed.missed.length, 6, 'all of them are listed as missed');

    // A write request that got an answer is coverage.
    const alive = { get: async () => ({ status: 200, text: 'ok', headers: {} }) };
    const answered = await crawlWrites(alive, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN });
    assert.equal(answered.answered, answered.expected, 'every request got an answer');
    assert.deepStrictEqual(answered.missed, [], 'none of them is missed');

    // Every write request carries the app origin, as every person, and every body goes as its own shape.
    const sent = [];
    const t = { get: async (path, o = {}) => { sent.push({ who: o.as ? 'author' : 'anonymous', body: o.body, form: o.form, origin: (o.headers || {}).origin, marker: (o.headers || {})['sec-fetch-site'], type: (o.headers || {})['content-type'] }); return { status: 200, text: 'ok', headers: {} }; } };
    await crawlWrites(t, APP, () => ['x'], { anonymous: null, author: 'A' }, {}, { origin: ORIGIN });
    assert.equal(sent.length, 6, 'the write route and path, as two people, with three bodies');
    for (const who of ['anonymous', 'author']) {
        for (const c of BODIES) {
            const one = sent.find((s) => s.who === who && (c.form ? s.form : s.body === c.body));
            assert.ok(one, 'the request as ' + who + ' with the ' + c.name + ' body was made');
            assert.equal(one.origin, ORIGIN, 'and it carries the app origin');
            // The same-site marker is what lets the write reach the route's own authorization: the share
            // router's CSRF guard answers 403 `share.csrf` for a cookie-authenticated write without it.
            assert.equal(one.marker, 'same-origin', 'and it carries the browser same-site marker');
            if (c.form) assert.equal(one.type, undefined, 'and the form body goes as a form, not as JSON');
            else assert.equal(one.type, 'application/json', 'and the JSON body goes as JSON');
        }
    }

    // The answers are named, and a refusal is told apart from the handler's own answer.
    const named = await crawlWrites({ get: async (path, o) => (o.form ? { status: 200, text: '<title>Not saved · OpenVibe.Services</title>' } : { status: 403, text: '<title>Form expired · OpenVibe.Services</title>' }) }, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN, refusals: REFUSALS });
    const form = named.cases.find((c) => c.name === 'form');
    const json = named.cases.find((c) => c.name === 'json');
    assert.equal(form.routes['POST /thing/x'].own, 2, "the browser's body reached the route: the answer is the handler's own");
    assert.equal(json.routes['POST /thing/x'].refused, 2, 'the JSON body was turned away by the guard the app names');
    assert.deepStrictEqual(Object.keys(form.routes['POST /thing/x'].names), ['Not saved'], 'the answer is named by what the app called it');
    assert.deepStrictEqual(Object.keys(json.routes['POST /thing/x'].refusals), ['Form expired'], 'and the refusal is named too');
    assert.deepStrictEqual(Object.keys(form.routes['POST /thing/x'].actors.dev.names), ['Not saved'], 'the person who asked is recorded');

    // The app's own error page is not the route's answer.
    const crashed = await crawlWrites({ get: async () => ({ status: 500, text: 'Something went wrong on our side. Try again in a moment.' }) }, APP, () => ['x'], { anonymous: null }, {}, { origin: ORIGIN, refusals: REFUSALS });
    assert.equal(crashed.cases[0].error, 1, "the app's error page is counted as the app's error, not as the route's answer");

    // Both bodies in one crawl: the matrix counts them apart, and the answers are named by their code.
    const both = await crawlWrites(alive, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { bodies: [BROKEN, WELL_FORMED], origin: ORIGIN });
    assert.equal(both.expected, 4, 'the write route and path, as two people, with two bodies');
    assert.equal(both.asked, 4, 'every one of them was asked');
    assert.deepStrictEqual(both.guarded, [], 'no write was answered by the first-party guard');

    // A write answered by a first-party guard is listed: that answer is not the route's own.
    for (const guard of GUARD_CODES) {
        const guarded = await crawlWrites({ get: async () => ({ status: 403, text: JSON.stringify({ code: guard }) }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [BROKEN, WELL_FORMED], origin: ORIGIN });
        assert.equal(guarded.guarded.length, guarded.expected, 'every write was answered by ' + guard + ' and is listed (' + guarded.guarded.length + ' of ' + guarded.expected + ')');
        assert.deepStrictEqual(guarded.codes, { [guard]: guarded.expected }, 'the answers are counted by their code');
    }

    // A write crawl without the app origin does not run at all.
    let thrown = null;
    try { await crawlWrites(alive, APP, () => ['x'], { anonymous: null }, {}, {}); } catch (e) { thrown = e; }
    assert.ok(thrown, 'the crawl refused to run without the origin');
    assert.ok(/origin/i.test(String(thrown.message)), 'and it says why');

    console.log('security-crawl-writes: the write half asks, counts and carries the origin, the same-site marker and every body');
})().catch((e) => { console.error(e); process.exit(1); });
