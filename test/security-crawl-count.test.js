'use strict';
/**
 * The crawler behind the security suite counts the requests it made, and the test that uses it says that every
 * path was asked as every person and that every request got an answer that could be read. This file proves
 * the second half on its own: a request that never reached the app (a transport failure) is not coverage, so a
 * broken socket cannot pass the security suite as if the app had answered.
 *
 *   node test/security-crawl-count.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { crawlWrites } = require('./security-crawl');

/** A booted app with one route that has a parameter: the crawler needs its router stack. */
const APP = {
    _router: {
        stack: [
            { route: { path: '/thing/:id', methods: { get: true, post: true } } },
        ],
    },
};

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.services';

(async () => {
    await check('a write request that never reached the app is not coverage', async () => {
        const asked = [];
        const t = {
            get: async (path) => { asked.push(path); throw new Error('the socket died before the answer'); },
        };
        const r = await crawlWrites(t, APP, () => ['x'], { anonymous: null, dev: 'D' }, { SENTINEL: 'sentinel-not-a-secret' }, { origin: ORIGIN });
        assert.equal(r.expected, 6, 'the write route and path of the app, as two people, with the three bodies');
        assert.equal(r.asked, 6, 'every one of the six requests was asked');
        assert.equal(r.answered, 0, 'none of them got an answer');
        assert.equal(r.missed.length, 6, 'all six are listed as missed');
        assert.deepStrictEqual(r.missed.map((m) => m.split(' ').pop()).sort(), ['broken', 'broken', 'form', 'form', 'json', 'json'],
            'two people, each with the body the parser refuses, the browser\'s form and the API client\'s JSON');
        assert.deepStrictEqual(r.cases.map((c) => [c.name, c.expected, c.answered]), [['broken', 2, 0], ['form', 2, 0], ['json', 2, 0]],
            'the three bodies are counted apart, and none of them got an answer');
    });

    await check('a write request that got an answer is coverage', async () => {
        const t = {
            get: async () => ({ status: 200, text: 'ok', headers: {} }),
        };
        const r = await crawlWrites(t, APP, () => ['x'], { anonymous: null, dev: 'D' }, { SENTINEL: 'sentinel-not-a-secret' }, { origin: ORIGIN });
        assert.equal(r.answered, r.expected, 'every request got an answer');
        assert.deepStrictEqual(r.missed, [], 'none of them is missed');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });