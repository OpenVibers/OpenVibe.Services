'use strict';
/**
 * Searched docs titles (M6-1): the docs routes title themselves with the words developers search for
 * ("API reference", "contracts catalog", "capabilities and scopes", "webhooks") instead of bare nouns
 * ("Docs", "Contracts", "Capabilities"), and every docs page carries a meta description — several had
 * none, so search engines fell back to the layout default. Titles fit the shared head's 60-char clip.
 * Signed-out readers still get the public docs; a private page stays refused.
 */
const assert = require('assert');
const http = require('http');

// /docs/billing and /docs/tools fetch their upstream at request time (502 when it is down, by design);
// stub both here, the way test/docs-billing.test.js stubs Billing, so the titles are read on real 200s.
const POLICY = {
    authority: 'live', wording_date: '2026-09-26',
    currencies: { vibes: { bought_with_money: true, cash_value_per_100_cents: 100, withdrawable: 'only Vibes you received' }, opencoins: { bought_with_money: false, withdrawable: false }, channel_points: { bought_with_money: false, withdrawable: false } },
    purchase: { min_vibes: 100, max_vibes: 10000000, tiers: [{ from: 100, to: null, price_per_100_cents: 150, creator_value_per_100_cents: 100, openvibe_keeps_pct: 33.3 }] },
    tips: { creator_receives_pct: 100 },
    subscription: { price_cents: 499, period_days: 31, creator_share_pct: 70, creator_share_cents: 349, site_route_fee_pct: 10, site_route_fee_cents: 50 },
    cashout: { min_vibes: 500, min_cents: 500, hold_days: 14 },
};
const stubs = [];
async function stub(handler) {
    const srv = http.createServer(handler);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    stubs.push(srv);
    return srv.address().port;
}

let boot, check, done;

const titleOf = (html) => ((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const metaOf = (html, name) => (html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`)) || [])[1] || '';

(async () => {
    process.env.OV_BILLING_INTERNAL_URL = `http://127.0.0.1:${await stub((req, res) => {
        if (req.url !== '/policy.json') { res.statusCode = 404; return res.end(); }
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(POLICY));
    })}`;
    process.env.OV_TOOLS_INTERNAL_URL = `http://127.0.0.1:${await stub((req, res) => {
        if (req.url !== '/api/v1/tools') { res.statusCode = 404; return res.end(); }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ tools: [{ id: 'qr-text', name: 'QR Text', family: 'Codes', api: true, status: 'ok', execution: 'direct', auth: { anonymous: true }, inputs: {} }] }));
    })}`;
    ({ boot, check, done } = require('./helpers/boot'));
    const t = await boot();
    try {
        await check('docs index titles itself as the API reference developers search for', async () => {
            const r = await t.get('/docs');
            assert.strictEqual(r.status, 200);
            assert.ok(titleOf(r.text).includes('Developer Docs & API Reference'), titleOf(r.text));
            assert.ok(titleOf(r.text).length <= 60, `title too long (${titleOf(r.text).length})`);
            assert.ok(/generated from/.test(metaOf(r.text, 'description')), metaOf(r.text, 'description'));
        });

        await check('contracts, capabilities, events, tools and SDK pages carry searched titles and descriptions', async () => {
            const cases = [
                ['/docs/contracts', 'API Contracts Catalog', /permanent.*schemas|compatib|deprecat/i],
                ['/docs/capabilities', 'Capabilities & Scopes', /capability is an action/i],
                ['/docs/events', 'Event Types & Webhooks', /webhook/i],
                ['/docs/tools', 'Tools API', /from code|call.*tools/i],
                ['/docs/sdk', 'SDK Reference', /browser and server|public module/i],
                ['/docs/billing', 'Billing Policy', /money moves|Vibes/i],
                ['/docs/services', 'Service Registry', /registry/i],
                ['/docs/limits', 'Limits', /sandbox|production/i],
                ['/docs/export', 'Export', /metadata JSON|archive/i],
                ['/updates', 'What shipped on', /Build with the whole OpenVibe network/i],
            ];
            for (const [path, needle, descRe] of cases) {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, `${path}: ${r.status}`);
                assert.ok(titleOf(r.text).includes(needle), `${path}: ${titleOf(r.text)}`);
                assert.ok(titleOf(r.text).length <= 60, `${path}: title too long (${titleOf(r.text).length})`);
                assert.ok(descRe.test(metaOf(r.text, 'description')), `${path} description: ${metaOf(r.text, 'description')}`);
            }
        });

        await check('per-service API pages title themselves as references', async () => {
            const api = await t.get('/docs/api');
            assert.strictEqual(api.status, 200);
            assert.ok(titleOf(api.text).includes('API Explorer'), titleOf(api.text));
            assert.ok(titleOf(api.text).includes('OpenAPI Reference'), titleOf(api.text));
            assert.ok(!titleOf(api.text).includes('Every Route'), titleOf(api.text));
            const ref = (api.text.match(/href="\/docs\/api\/([a-z0-9-]+)"/i) || [])[1];
            assert.ok(ref, 'a service link on the explorer page');
            const page = await t.get(`/docs/api/${ref}`);
            assert.strictEqual(page.status, 200);
            assert.ok(titleOf(page.text).includes('API Reference'), titleOf(page.text));
        });

        await check('signed out, a private project page is still refused (not a public 200)', async () => {
            const r = await t.get('/projects');
            assert.notStrictEqual(r.status, 200, `expected refusal or redirect, got ${r.status}`);
        });
    } finally {
        await done(t);
        for (const srv of stubs) srv.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
