'use strict';
/**
 * Services' own secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). secrets.test.js pins the secrets Network hands out (client secrets, typed
 * tokens); this suite covers Services' environment: its Network OAuth client secret and its form secret
 * are sentinels, and every route the booted app has (listed from Express's router stack) is
 * requested as anonymous, a developer and staff with real and nonsense ids, plus the sign-in callback
 * with a forged code (it posts the client secret to Network), unknown paths and every write route
 * with a broken body. No body or header may carry either (a form token derived from the form secret
 * is fine; the secret is not), nor may the outbox or the captured log lines.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');
const { crawlWrites, getPaths, crawl, listRoutes, expand, leaks, nextAddress } = require('./security-crawl');

const SECRETS = { OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-services-oauth-client', SERVICES_FORM_SECRET: 'sentinel-not-a-secret-services-form' };

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.services';

(async () => {
    const t = await boot({ env: SECRETS });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });
    const project = await t.project(dev, 'Secret Test');
    const app = await t.app(dev, project, { name: 'Secret App' });

    await check('every GET route, as three people, with real and nonsense ids: no sentinel', async () => {
        const nonsense = ['nope', "'\"<x>", 'x'.repeat(300)];
        const values = (name) => (name === 'project' ? [project, ...nonsense] : name === 'app' ? [app.id, ...nonsense] : [app.id, project, ...nonsense]);
        const paths = getPaths(capturedApp, values, {
            query: 'q=x&code=forged&state=forged&next=%2F',
            extra: ['/api/health', '/api/ready', '/metrics', '/release.json', '/auth/callback?code=forged&state=forged', '/callback?code=forged&state=forged', '/api/nope', '/nope', '/.env', '/api/%'],
        });
        const r = await crawl(t, paths, { anonymous: null, dev, staff }, () => SECRETS);
        const matrix = paths.length * Object.keys({ anonymous: null, dev, staff }).length;
        assert.equal(r.asked, matrix, "every path was asked as every person (" + r.asked + " of " + matrix + ")");
        assert.equal(r.answered, matrix, "every request got a response (" + r.answered + " of " + matrix + ")");
        assert.deepStrictEqual(r.missed, [], "every request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + matrix + " requests: " + paths.length + " paths as " + Object.keys({ anonymous: null, dev, staff }).length + " people\n");
        assert.ok(r.answered >= paths.length * 2, `${r.answered} answers`);
        assert.deepStrictEqual(r.found, []);
    });

    await check('every write route with a broken body, anonymous and as the developer: no sentinel', async () => {
        const people = { anonymous: null, dev };
        const r = await crawlWrites(t, capturedApp, (name) => (name === 'project' ? [project] : name === 'app' ? [app.id] : ['x']), people, SECRETS, { origin: ORIGIN });
        // The matrix is counted, not assumed: every write route and path of the app was asked, as every
        // person, each request with its own address, and each one must have reached the app.
        const writePairs = [];
        for (const route of listRoutes(capturedApp)) {
            for (const method of route.methods.filter((m) => ["post", "put", "patch", "delete"].includes(m))) {
                for (const p of expand(route.path, (name) => (name === 'project' ? [project] : name === 'app' ? [app.id] : ['x']))) writePairs.push(method + " " + p);
            }
        }
        assert.equal(r.expected, writePairs.length * Object.keys(people).length, "every write route and path of the app is in the matrix (" + r.expected + " of " + writePairs.length + " x " + Object.keys(people).length + ")");
        assert.equal(r.asked, r.expected, "every write route and path was asked as every person (" + r.asked + " of " + r.expected + ")");
        assert.equal(r.answered, r.expected, "every write request got a response (" + r.answered + " of " + r.expected + ")");
        assert.deepStrictEqual(r.missed, [], "every write request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + r.asked + " write requests: " + writePairs.length + " write routes and paths as " + Object.keys(people).length + " people\n");
        assert.deepStrictEqual(r.found, []);
    });

    await check('the outbox and the captured log lines carry no sentinel', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(SECRETS)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
