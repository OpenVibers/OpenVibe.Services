'use strict';
/**
 * Services' own secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). secrets.test.js pins the secrets Network hands out (client secrets, typed
 * tokens); this suite covers Services' environment: its Network OAuth client secret and its form secret
 * are sentinels, and every route the booted app has (listed from Express's router stack) is
 * requested as anonymous, a developer and staff with real and nonsense ids, plus the sign-in callback
 * with a forged code (it posts the client secret to Network), unknown paths and every write route
 * with a broken body, the body a browser sends and the body an API client sends. No body or header may
 * carry either (a form token derived from the form secret is fine; the secret is not), nor may the outbox
 * or the captured log lines.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');
const { crawlWrites, getPaths, crawl, listRoutes, expand, leaks, nextAddress, BODIES } = require('./security-crawl');

const SECRETS = { OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-services-oauth-client', SERVICES_FORM_SECRET: 'sentinel-not-a-secret-services-form' };

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.services';

/**
 * The refusals this app gives, by the name it gives them (the code of a JSON answer, the title of a page):
 * the form guard in front of every form route, the sign-in boundary in front of every route that needs a
 * person, the API's own auth, the JSON parser, the route's own parameter check, the upload middleware, the
 * staff-only route and the internal events route. An answer that is not one of these and not the route's
 * own answer is a hole in the claim, so the crawler prints every name it saw.
 */
const REFUSALS = ['Form expired', 'Sign in', 'auth.required', 'token.missing', 'request.malformed_json', 'Not found', 'Upload', 'Forbidden', 'services.internal_only'];
/** The refusals that belong to one route: they answer that route and no other, so they cannot stand in for
 *  another route's answer. */
const OWNED = {
    'Forbidden': 'POST /staff/trust',
    'services.internal_only': 'POST /internal/events',
};
/** Where a refusal may answer: the sign-in page only for a person who is not signed in, the API's own auth
 *  only on the API's routes, the internal config's own auth only on its routes. */
const MAY_ANSWER = {
    'Sign in': (key, who) => who === 'anonymous',
    'auth.required': (key) => pathOf(key).startsWith('/api/'),
    'token.missing': (key) => pathOf(key).startsWith('/internal/config'),
};
/** The path of a route key ('POST /projects/…'). */
const pathOf = (key) => key.slice(key.indexOf(' ') + 1);

(async () => {
    const t = await boot({ env: SECRETS });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });
    const project = await t.project(dev, 'Secret Test');
    const app = await t.app(dev, project, { name: 'Secret App' });
    const writeValues = (name) => (name === 'project' ? [project] : name === 'app' ? [app.id] : ['x']);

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

    let writes = null;
    await check('every write route, with every body, as every person: every request reached the app and got an answer', async () => {
        const people = { anonymous: null, dev };
        // Every body is a case of its own: the body the parser refuses, the body a browser sends (a form
        // with the token the app issued for the person who sends it) and the body an API client sends. The
        // matrix counts them apart, so a crawl that asked one body only was never the matrix it claimed to be.
        const r = await crawlWrites(t, capturedApp, writeValues, people, SECRETS, { origin: ORIGIN, refusals: REFUSALS });
        writes = r;
        // The matrix is counted, not assumed: every write route and path of the app was asked, as every
        // person, with every body, and each one must have reached the app.
        const writePairs = [];
        for (const route of listRoutes(capturedApp)) {
            for (const method of route.methods.filter((m) => ["post", "put", "patch", "delete"].includes(m))) {
                for (const p of expand(route.path, writeValues)) writePairs.push(method + " " + p);
            }
        }
        assert.equal(r.expected, writePairs.length * Object.keys(people).length * BODIES.length, "every write route and path of the app is in the matrix, with every body (" + r.expected + " of " + writePairs.length + " x " + Object.keys(people).length + " x " + BODIES.length + ")");
        assert.equal(r.asked, r.expected, "every write route and path was asked as every person, with every body (" + r.asked + " of " + r.expected + ")");
        assert.equal(r.answered, r.expected, "every write request got a response (" + r.answered + " of " + r.expected + ")");
        assert.deepStrictEqual(r.missed, [], "every write request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + r.asked + " write requests: " + writePairs.length + " write routes and paths as " + Object.keys(people).length + " people, with " + BODIES.length + " bodies; the answers by name: " + JSON.stringify(r.cases.map((c) => ({ body: c.name, names: c.names }))) + "\n");
        assert.deepStrictEqual(r.found, []);
    });

    await check("the browser's body reaches the route: the form guard refuses nobody who carried the token", async () => {
        assert.ok(writes, 'the write half ran');
        const form = writes.cases.find((c) => c.name === 'form');
        assert.ok(form, 'the form body is one of the cases');
        for (const [key, route] of Object.entries(form.routes)) {
            assert.ok(!route.names['Form expired'], "the form guard refused a body that carried the token the app issued: " + key);
        }
        const reached = Object.values(form.routes).filter((route) => route.own > 0).length;
        assert.ok(reached, "no route answered with its own handler to the browser's body");
    });

    await check("every refusal is the app's own and answers the route it belongs to", async () => {
        assert.ok(writes, 'the write half ran');
        // The names the crawler saw: every answer is named by what the app called it, and the table below is
        // the record of them (an answer the app does not name is in the table, and the refusals the app does
        // name are bound to where they may answer).
        const seen = new Set();
        for (const c of writes.cases) for (const n of Object.keys(c.names)) seen.add(n);
        for (const c of writes.cases) {
            for (const [key, route] of Object.entries(c.routes)) {
                for (const name of Object.keys(route.refusals)) {
                    assert.ok(REFUSALS.includes(name), "a refusal the app does not name: " + name + " (" + key + ", " + c.name + ")");
                    const owner = OWNED[name];
                    if (owner) assert.equal(key, owner, "the refusal " + name + " answered a route that is not its own: " + key);
                    const may = MAY_ANSWER[name];
                    if (may) {
                        for (const who of Object.keys(route.actors)) {
                            if (!route.actors[who].refusals[name]) continue;
                            assert.ok(may(key, who), "the refusal " + name + " answered where it may not: " + key + " as " + who);
                        }
                    }
                }
            }
        }
        // The app's list of refusals is not stale: every name in it is one the crawler really saw, so a
        // refusal the app renames or drops fails here instead of quietly becoming the route's own answer.
        for (const name of REFUSALS) assert.ok(seen.has(name), "the app's refusal list names a refusal the crawler never saw: " + name);
    });

    await check('no server error answers a body the app can read', async () => {
        assert.ok(writes, 'the write half ran');
        for (const c of writes.cases) {
            // The body the parser refuses is the app's own business (it answers its error page); a body it
            // can read must never get one.
            if (c.name === 'broken') continue;
            for (const [key, route] of Object.entries(c.routes)) {
                for (const status of Object.keys(route.statuses)) {
                    assert.ok(Number(status) < 500, "the app answered a body it can read with a server error: " + key + " (" + c.name + ", " + status + ")");
                }
            }
        }
    });

    await check('every route the app lets a browser session reach answered with its own handler', async () => {
        assert.ok(writes, 'the write half ran');
        const form = writes.cases.find((c) => c.name === 'form');
        const json = writes.cases.find((c) => c.name === 'json');
        const behind = [];
        for (const [key, route] of Object.entries(form.routes)) {
            const here = route.actors.dev;
            const other = json.routes[key] ? json.routes[key].actors.dev : null;
            if ((here && here.own > 0) || (other && other.own > 0)) continue;
            // The handler did not answer: either the route's own parameters are not there (the crawler seeds
            // values that do not exist) or the app itself turns this caller away. Either way the answer is the
            // app's own refusal and it is named, and a refusal that belongs to one route answers only that one.
            const refusals = new Set([...(here ? Object.keys(here.refusals) : []), ...(other ? Object.keys(other.refusals) : [])]);
            assert.ok(refusals.size, "no body reached the handler of " + key + " as the developer, and no refusal says why");
            for (const n of refusals) {
                assert.ok(REFUSALS.includes(n), "the refusal " + n + " is not one the app names");
                const owner = OWNED[n];
                if (owner) assert.equal(key, owner, "the refusal " + n + " answered a route that is not its own: " + key);
            }
            behind.push(key + ' (' + [...refusals].join(', ') + ')');
        }
        const total = Object.keys(form.routes).length;
        process.stdout.write('  ' + (total - behind.length) + ' of ' + total + " write routes answered with their own handler as the developer; the ones that did not, and the refusal that says why: " + behind.join('; ') + "\n");
    });

    await check('the outbox and the captured log lines carry no sentinel', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(SECRETS)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
