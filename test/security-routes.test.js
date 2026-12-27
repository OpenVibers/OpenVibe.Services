'use strict';
/**
 * Every route of the booted app, as every kind of person, leaks no secret (roadmap WS-R task 5).
 * The walk is openvibe-sdk/testing's crawlRoutes (it lists every mounted route and method, asks each
 * one as each identity, and has its own long test); this file only wires Services into it:
 *
 * - the app, with a fresh client address per request (TRUST_PROXY is on in tests), so the per-address
 *   limits answer no request in place of the route;
 * - the identities: anonymous, Ann (owns a project, an app, a credential and a draft release), Bob
 *   (his own project) and staff, each signed in with the session cookie;
 * - real fixture ids (Ann's project, app, credential, release and subject) beside nonsense ones;
 * - writes as a browser sends them: the site's origin and a form carrying the person's own form token;
 * - the planted secrets: Services' OAuth client secret and form secret, and Ann's app secret, already shown
 *   once when the app was made (nobody may see them, Ann and staff included: the portal shows a secret once);
 *   and Ann's project and app names and draft notes (metadata nobody but Ann and staff may see).
 *
 *   node test/security-routes.test.js
 */
const assert = require('assert');
const { crawlRoutes } = require('openvibe-sdk/testing');
const manifests = require('../server/domain/manifests');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');

const SENTINELS = { OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-services-oauth-client', SERVICES_FORM_SECRET: 'sentinel-not-a-secret-services-form' };

/** The app behind a fresh client address per request; the walker lists routes from its _router. */
function freshAddress(app) {
    let seq = 0;
    const wrapped = (req, res) => {
        seq++;
        req.headers['x-forwarded-for'] = `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${seq & 255}`;
        return app(req, res);
    };
    wrapped._router = app._router;
    return wrapped;
}

(async () => {
    const t = await boot({ env: SENTINELS });
    const ann = t.network.addUser('ann');
    const bob = t.network.addUser('bob');
    const staff = t.network.addUser('root', { role: 'admin' });
    const project = await t.project(ann, 'Ann Secret Project');
    const app = await t.app(ann, project, { name: 'Ann Hidden App' });
    await t.project(bob, 'Bob Project');
    const cred = [...t.network.state.creds.values()].find((c) => c.app_id === app.id);
    const manifest = JSON.stringify({ ...manifests.template('app', { appId: app.id, projectId: project, environment: 'sandbox', name: 'Ann Hidden App' }), version: '1.0.0' });
    const made = await t.get(`/projects/${project}/apps/${app.id}/releases`, { as: ann, form: { kind: 'app', manifest, intent: 'create', notes: 'ann-draft-notes' } });
    assert.strictEqual(made.status, 303, made.text.slice(0, 200));
    const release = made.headers.get('location').split('/').pop();
    // The walk's writes publish, deprecate and revoke a second draft of Ann's (its own name and version, nothing
    // planted), so they reach the real handlers while the planted draft above stays a draft the whole walk.
    const writeManifest = JSON.stringify({ ...manifests.template('app', { appId: app.id, projectId: project, environment: 'sandbox', name: 'Walk Release' }), version: '1.0.1' });
    const madeWrite = await t.get(`/projects/${project}/apps/${app.id}/releases`, { as: ann, form: { kind: 'app', manifest: writeManifest, intent: 'create', notes: 'walk-notes' } });
    assert.strictEqual(madeWrite.status, 303, madeWrite.text.slice(0, 200));
    const writeRelease = madeWrite.headers.get('location').split('/').pop();
    assert.ok(app.secret, 'the app secret was shown once, so it can be planted');
    // Ann's metadata: Ann and staff may read it. Her app secret was shown once and is nobody's to read again.
    const ANN = { 'Ann project name': 'Ann Secret Project', 'Ann app name': 'Ann Hidden App', 'Ann draft notes': 'ann-draft-notes' };
    const ONCE = { 'Ann app secret': app.secret };

    const people = { anonymous: null, ann, bob, staff };
    const nonsense = ['nope', "'\"<x>", 'x'.repeat(300)];
    const real = { project, app: app.id, credential: cred ? cred.id : 'cred_x', subject: ann.subject, id: release, release };
    const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
    let report;

    await check('every route, as anonymous, Ann, Bob and staff, with real and nonsense ids: no secret', async () => {
        report = await crawlRoutes(freshAddress(capturedApp), {
            identities: Object.fromEntries(Object.entries(people).map(([name, user]) => [name, user ? { cookie: t.signIn(user) } : null])),
            fixtures: {
                params: (name, route) => [(WRITE.has(route.method) && (name === 'id' || name === 'release') ? writeRelease : real[name]) || release, ...nonsense],
                query: { q: 'Ann', code: 'forged', state: 'forged', next: '/', project, app: app.id, release },
            },
            writes: {
                origin: t.config.baseUrl,
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: (route, who) => new URLSearchParams({ name: 'x', environment: 'sandbox', value: 'v', capability: 'services.resource.read', ...(people[who] ? { csrf: t.csrf(people[who]) } : {}) }).toString(),
            },
            secrets: (who) => ({ ...SENTINELS, ...ONCE, ...(who === 'ann' || who === 'staff' ? {} : ANN) }),
            timeoutMs: 5000,
        });
        const leaks = report.cells.filter((c) => c.leaks.length).map((c) => `${c.identity} ${c.method} ${c.path} → ${c.status}: ${c.leakDetails.map((d) => `${d.name} in ${d.where}`).join(', ')}`);
        const bad = report.cells.filter((c) => c.outcome !== 'answered').map((c) => `${c.identity} ${c.method} ${c.path}: ${c.outcome} ${c.error || ''}`);
        process.stdout.write(`  ${report.cells.length} requests: ${report.routes.length} routes as ${report.identities.length} people\n`);
        report.assert();
        assert.deepStrictEqual(bad, [], 'every request got a whole answer');
        assert.deepStrictEqual(leaks, []);
    });

    await check('the walk is wired: the people were signed in and the browser writes reached their routes', async () => {
        assert.ok(report, 'the walk ran');
        const page = (who) => report.cells.find((c) => c.identity === who && c.method === 'GET' && c.route === '/projects/:project' && c.path.startsWith(`/projects/${project}?`));
        // Signed in: Ann reads her own project page, Bob does not.
        assert.strictEqual(page('ann').status, 200, 'Ann is signed in');
        assert.notStrictEqual(page('bob').status, 200, 'Bob is not Ann');
        // The form token and the origin are right: Ann's form posts reach a handler (no 403 'Form expired' everywhere).
        const annPosts = report.cells.filter((c) => c.identity === 'ann' && c.method === 'POST' && c.path.startsWith(`/projects/${project}/`));
        assert.ok(annPosts.some((c) => c.status === 303 || c.status === 200), 'no form post of Ann reached its handler');
        // The walk's own writes did not strip Ann of her project (a form with no role once did, in the stub).
        assert.strictEqual(t.network.state.members.get(project).get(ann.subject), 'owner', 'Ann is still the owner after the walk');
        // Real ids reached the draft's own cell: GET /releases/<Ann's draft>, not any page whose query names it.
        const draft = (who) => report.cells.find((c) => c.identity === who && c.method === 'GET' && c.route === '/releases/:id' && c.path.split('?')[0] === `/releases/${release}`);
        for (const who of Object.keys(people)) assert.ok(draft(who), `${who} was never asked for Ann's draft`);
        assert.strictEqual(draft('ann').status, 200, 'Ann never read her draft');
        assert.strictEqual(draft('bob').status, 404, 'Bob read Ann\'s draft');
        assert.strictEqual(draft('anonymous').status, 404, 'anonymous read Ann\'s draft');
    });

    await check('the outbox and the captured log lines carry no sentinel', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries({ ...SENTINELS, ...ONCE })) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
