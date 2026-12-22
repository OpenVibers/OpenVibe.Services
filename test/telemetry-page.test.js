'use strict';
/**
 * Operator request telemetry page (plan new 345): /staff/telemetry is staff-only, reads this service's
 * telemetry_samples for a bounded window, shows request totals with latency and 4xx/5xx/aborted counts
 * and the busiest route templates, and lists which telemetry operations are available. A same-origin JSON
 * view backs dashboards; other services' rows and samples outside the window are never included.
 *
 *   node test/telemetry-page.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const staff = t.network.addUser('root', { role: 'admin' });
    const person = t.network.addUser('ada');
    const db = t.ctx.store.db;
    const insert = (at, service, operation, resource, status, latency, extra) => db.query(
        'INSERT INTO telemetry_samples (at, service, operation, resource, status, latency_ms, extra) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [at, service, operation, resource, status, latency, JSON.stringify(extra)],
    );
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    const jsonOf = (r) => r.json();
    try {
        await insert(ago(3600_000), 'services', 'http.request', '/api/v1/resources', '2xx', 20, { method: 'GET', status_class: '2xx', count: 10, sum_ms: 200, max_ms: 40 });
        await insert(ago(7200_000), 'services', 'http.request', '/api/v1/resources', '2xx', 20, { method: 'GET', status_class: '2xx', count: 5, sum_ms: 100, max_ms: 30 });
        await insert(ago(7200_000), 'services', 'http.request', '/api/v1/resources', '4xx', 10, { method: 'GET', status_class: '4xx', count: 2, sum_ms: 20, max_ms: 12 });
        await insert(ago(3600_000), 'services', 'http.request', '/api/v1/unknown', '5xx', 100, { method: 'POST', status_class: '5xx', count: 1, sum_ms: 100, max_ms: 100 });
        await insert(ago(3600_000), 'services', 'http.request', '/api/v1/aborted', 'aborted', 0, { method: 'GET', status_class: 'aborted', count: 1, sum_ms: 0, max_ms: 0 });
        await insert(ago(5 * 86400_000), 'services', 'http.request', '/api/v1/five-days-ago', '2xx', 50, { method: 'GET', count: 4, sum_ms: 200, max_ms: 80 });
        await insert(ago(20 * 86400_000), 'services', 'http.request', '/api/v1/twenty-days-ago', '2xx', 5, { method: 'GET', count: 99, sum_ms: 495, max_ms: 5 });
        await insert(ago(3600_000), 'run', 'http.request', '/run/not-services', '2xx', 10, { method: 'GET', count: 5, sum_ms: 50, max_ms: 10 });
        await insert(ago(3600_000), 'services', 'http.latency_p95_ms', null, null, 42, {});

        await check('only Services staff see request telemetry; everyone else gets 401/403', async () => {
            const anon = await t.get('/staff/telemetry');
            assert.strictEqual(anon.status, 401, anon.text);
            const user = await t.get('/staff/telemetry', { as: person });
            assert.strictEqual(user.status, 403, user.text);
            assert.match(user.text, /Staff only/);
            const jsonAnon = await t.get('/staff/telemetry?format=json');
            assert.deepStrictEqual([jsonAnon.status, jsonOf(jsonAnon).code], [401, 'auth.required']);
            const jsonUser = await t.get('/staff/telemetry?format=json', { as: person });
            assert.deepStrictEqual([jsonUser.status, jsonOf(jsonUser).code], [403, 'staff.required']);
            const ok = await t.get('/staff/telemetry', { as: staff });
            assert.strictEqual(ok.status, 200, ok.text);
            assert.match(ok.text, /Request telemetry/);
        });

        await check('the page shows request totals, latency and 4xx/5xx counts for its own routes only', async () => {
            const page = await t.get('/staff/telemetry', { as: staff });
            assert.strictEqual(page.status, 200, page.text);
            for (const text of ['/api/v1/resources', '/api/v1/unknown', '/api/v1/aborted', 'http.request', 'http.latency_p95_ms']) {
                assert.ok(page.text.includes(text), `page names ${text}`);
            }
            assert.ok(!page.text.includes('/run/not-services'), 'never another service');
            assert.ok(!page.text.includes('/api/v1/five-days-ago'), '24 h default excludes five-day-old samples');
            assert.ok(!page.text.includes('/api/v1/twenty-days-ago'), 'expired samples never appear');
            assert.match(page.text, /Mean latency/);
            assert.match(page.text, /4xx/);
            assert.match(page.text, /5xx/);
            assert.match(page.text, /Aborted/);
            assert.match(page.text, /24 h/);
            assert.ok(page.text.includes('22.1 ms'), 'mean latency of the 24 h requests');
            const staffHome = await t.get('/staff', { as: staff });
            assert.match(staffHome.text, /href="\/staff\/telemetry"/, 'staff home links the operator page');
        });

        await check('window filters, JSON output and the empty state are bounded and honest', async () => {
            const day = await t.get('/staff/telemetry?format=json&days=1', { as: staff });
            assert.strictEqual(day.status, 200, day.text);
            const dayJson = jsonOf(day);
            assert.strictEqual(dayJson.summary.days, 1);
            assert.strictEqual(dayJson.summary.requests, 19);
            assert.strictEqual(dayJson.summary.errors_4xx, 2);
            assert.strictEqual(dayJson.summary.errors_5xx, 1);
            assert.strictEqual(dayJson.summary.aborted, 1);
            assert.strictEqual(dayJson.summary.routes, 4);
            const top = dayJson.routes[0];
            assert.deepStrictEqual([top.route, top.method, top.status, top.requests, top.max_ms], ['/api/v1/resources', 'GET', '2xx', 15, 40]);
            assert.ok(dayJson.operations.some((o) => o.operation === 'http.request' && o.samples === 5));
            assert.ok(dayJson.operations.some((o) => o.operation === 'http.latency_p95_ms'));
            assert.ok(!dayJson.routes.some((r) => r.route === '/run/not-services'));

            const weekJson = jsonOf(await t.get('/staff/telemetry?format=json&days=7', { as: staff }));
            assert.strictEqual(weekJson.summary.days, 7);
            assert.strictEqual(weekJson.summary.requests, 23);
            assert.strictEqual(weekJson.summary.routes, 5);
            assert.ok(weekJson.routes.some((r) => r.route === '/api/v1/five-days-ago'));
            assert.ok(!weekJson.routes.some((r) => r.route === '/api/v1/twenty-days-ago'));
            const fallback = jsonOf(await t.get('/staff/telemetry?format=json&days=99', { as: staff }));
            assert.strictEqual(fallback.summary.days, 1, 'invalid window falls back to 24 h');
            const twoWeeks = jsonOf(await t.get('/staff/telemetry?format=json&days=14', { as: staff }));
            assert.ok(!twoWeeks.routes.some((r) => r.route === '/api/v1/twenty-days-ago'), 'retention is 14 days');

            await db.query('DELETE FROM telemetry_samples');
            const empty = await t.get('/staff/telemetry', { as: staff });
            assert.strictEqual(empty.status, 200, empty.text);
            assert.match(empty.text, /No request telemetry has been recorded/);
            assert.match(empty.text, /No route samples in this window/);
            const emptyJson = jsonOf(await t.get('/staff/telemetry?format=json', { as: staff }));
            assert.strictEqual(emptyJson.summary.requests, 0);
            assert.strictEqual(emptyJson.summary.mean_latency_ms, null);
        });
    } finally {
        await t.close();
    }
    await done();
})().catch((e) => { console.error(e); process.exit(1); });
