'use strict';
/**
 * OpenVibe.Services's glossary (plan-link-graph-1218 piece 7): a per-site, indexable glossary built from the
 * network term registry, keeping only terms whose official page is on openvibe.services, with DefinedTerm
 * JSON-LD, JSON at /api/glossary, Markdown twin and sitemap/llms discovery; an unavailable registry shows an
 * honest empty state with no-store.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const TERMS = {
    version: '2026-12-19.1',
    terms: [
        { id: 'site:services', label: 'OpenVibe.Services', aliases: ['Services'], url: 'https://openvibe.services/', summary: 'Build on OpenVibe', site: 'services', kind: 'site', sameAs: 'https://www.wikidata.org/wiki/Q1' },
        { id: 'docs', label: 'Reference documentation', aliases: ['docs'], url: 'https://openvibe.services/docs', summary: 'Generated from the pinned contracts and SDK.', site: 'services', kind: 'page' },
        { id: 'capabilities', label: 'Capabilities', url: 'https://openvibe.services/docs/capabilities', site: 'services', kind: 'page' },
        { id: 'bad-sameas', label: 'Bad sameAs', url: 'https://openvibe.services/policy', summary: 'Policy pages.', site: 'services', kind: 'page', sameAs: 'http://insecure.example/x' },
        { id: 'live', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'A live site.', site: 'live', kind: 'site' },
        { id: 'bad-js', label: 'Bad JS', url: 'javascript:alert(1)', summary: 'x', site: 'services' },
        { id: 'bad-http', label: 'Insecure', url: 'http://openvibe.services/x', summary: 'x', site: 'services' },
        { id: 'other', label: 'Other services', url: 'https://services.example/x', summary: 'x', site: 'services' },
        { id: 'site:services', label: 'Duplicate', url: 'https://openvibe.services/', summary: 'dupe', site: 'services' },
    ],
};

function termsFetch({ status = 200, payload = TERMS, calls } = {}) {
    return async (url, init) => {
        const raw = String(url);
        if (raw.includes('/api/v1/terms')) {
            if (calls) calls.push(raw);
            return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
        }
        return globalThis.fetch(url, init);
    };
}

(async () => {
    const calls = [];
    const t = await boot({ fetchImpl: termsFetch({ calls }) });
    try {
        await check('GET /api/glossary: Services-only terms, safe URLs, sorted, deduped, cached', async () => {
            const r = await t.get('/api/glossary');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type') || '', /^application\/json/);
            assert.match(r.headers.get('cache-control') || '', /^public, max-age=300$/);
            const j = r.json();
            assert.strictEqual(j.version, TERMS.version);
            assert.deepStrictEqual(j.terms.map((x) => x.label), ['Bad sameAs', 'Capabilities', 'OpenVibe.Services', 'Reference documentation']);
            assert.deepStrictEqual(j.terms.find((x) => x.label === 'OpenVibe.Services'), {
                id: 'site:services', label: 'OpenVibe.Services', summary: 'Build on OpenVibe',
                url: 'https://openvibe.services/', site: 'services', kind: 'site', sameAs: 'https://www.wikidata.org/wiki/Q1',
            });
            assert.strictEqual(j.terms.find((x) => x.label === 'Capabilities').summary, 'Official page on the OpenVibe network.');
            assert.ok(!('sameAs' in j.terms.find((x) => x.label === 'Bad sameAs')), 'an insecure sameAs is dropped');
            const all = JSON.stringify(j);
            assert.ok(!all.includes('OpenVibe.Live') && !all.includes('javascript:') && !all.includes('insecure') && !all.includes('services.example') && !all.includes('Duplicate'),
                'other hosts, non-https targets and duplicates never reach the glossary');
            assert.strictEqual(calls.length, 1, 'the first request reads the registry once');
        });

        await check('GET /glossary: server-rendered terms, DefinedTerm JSON-LD, canonical and robots index', async () => {
            const r = await t.get('/glossary');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type') || '', /^text\/html/);
            assert.match(r.headers.get('cache-control') || '', /^public, max-age=300/);
            assert.ok(r.text.includes('<link rel="canonical" href="https://openvibe.services/glossary">'), 'canonical');
            assert.match(r.text, /<meta name="robots" content="index, follow">/);
            assert.ok(r.text.includes('<h1>OpenVibe.Services glossary</h1>') && r.text.includes('The OpenVibe terms whose official page lives on OpenVibe.Services'), 'page heading');
            assert.ok(r.text.includes('href="https://openvibe.services/docs"') && r.text.includes('Generated from the pinned contracts and SDK.'), 'term link and summary rendered');
            assert.ok(!r.text.includes('OpenVibe.Live') && !r.text.includes('javascript:') && !r.text.includes('services.example'), 'no out-of-scope or unsafe term rendered');
            const ld = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).flatMap((b) => (Array.isArray(b) ? b : b['@graph'] || [b]));
            const set = ld.find((x) => x['@type'] === 'DefinedTermSet');
            assert.ok(set, 'DefinedTermSet JSON-LD');
            assert.strictEqual(set.url, 'https://openvibe.services/glossary');
            assert.strictEqual(set.hasDefinedTerm.length, 4);
            const services = set.hasDefinedTerm.find((x) => x.name === 'OpenVibe.Services');
            assert.ok(services && services.url === 'https://openvibe.services/' && services.sameAs === 'https://www.wikidata.org/wiki/Q1');
            const bad = set.hasDefinedTerm.find((x) => x.name === 'Bad sameAs');
            assert.ok(bad && !('sameAs' in bad), 'only a safe https sameAs is in JSON-LD');
            assert.strictEqual(calls.length, 1, 'the page shares the cached registry read');
        });

        await check('sitemap, llms and the Markdown twin list the glossary page', async () => {
            const sitemap = await t.get('/sitemap.xml');
            assert.ok(sitemap.text.includes('<loc>https://openvibe.services/glossary</loc>'), 'sitemap lists /glossary');
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('https://openvibe.services/glossary.md'), 'llms names the glossary twin');
            const twin = await t.get('/glossary.md');
            assert.strictEqual(twin.status, 200, twin.text.slice(0, 120));
            assert.ok(twin.text.includes('Glossary') && twin.text.includes('OpenVibe.Services'), 'Markdown twin renders the glossary');
        });
    } finally { await t.close(); }

    const failCalls = [];
    const down = await boot({ fetchImpl: termsFetch({ status: 503, payload: { error: 'down' }, calls: failCalls }) });
    try {
        await check('a registry that cannot be read shows the empty state with no-store, not invented terms', async () => {
            const page = await down.get('/glossary');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('The glossary is being rebuilt from the OpenVibe term registry.'), 'honest empty state');
            assert.ok(!page.text.includes('hasDefinedTerm'), 'no invented DefinedTerm entries');
            // Anonymous HTML goes through Shared's agent layer (public max-age=300, matching the 5-minute retry);
            // the JSON API is no-store.
            assert.match(page.headers.get('cache-control') || '', /^public, max-age=300$/);
            const api = await down.get('/api/glossary');
            assert.strictEqual(api.status, 200);
            assert.deepStrictEqual(api.json(), { version: null, terms: [] });
            assert.strictEqual(api.headers.get('cache-control'), 'no-store');
            assert.strictEqual(failCalls.length, 1, 'a failed registry read is not hammered on every request');
        });
    } finally { await down.close(); }

    done();
})().catch((e) => { console.error(e); process.exit(1); });
