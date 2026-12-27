'use strict';
/**
 * Views on Services' public items (openvibe-shared ov-views.js, OpenVibe.Media's one view store):
 *   - every release card (the home's recent releases, an app page's releases) carries data-ov-view="services:release:<id>"
 *     with a <span data-ov-view-count> beside its time
 *   - a release page and an app page say what they show with data-ov-view-open on <main>, and their own count place
 *   - a draft, a revoked release and an app with nothing public carry no ref and no count place, for anyone
 */
const assert = require('assert');
const manifests = require('../server/domain/manifests');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const owner = t.network.addUser('vera');
    const projectId = await t.project(owner, 'Views');
    const app = await t.app(owner, projectId, { name: 'Viewed' });
    const quiet = await t.app(owner, projectId, { name: 'Quiet' });
    const make = async (a, name, version) => {
        const manifest = JSON.stringify({ ...manifests.template('app', { appId: a.id, projectId, environment: 'sandbox', name }), version });
        const r = await t.get(`/projects/${projectId}/apps/${a.id}/releases`, { as: owner, form: { kind: 'app', manifest, intent: 'create' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        return r.headers.get('location').split('/').pop();
    };
    const act = async (id, action, form = {}) => assert.strictEqual((await t.get(`/releases/${id}/${action}`, { as: owner, form })).status, 303, `${action} ${id}`);

    const published = await make(app, 'Viewed', '2.0.0');
    const deprecated = await make(app, 'Viewed', '1.0.0');
    const revoked = await make(app, 'Viewed', '0.9.0');
    const draft = await make(app, 'Viewed', '3.0.0-rc.1');
    await act(published, 'publish');
    await act(deprecated, 'publish');
    await act(deprecated, 'deprecate', { reason: 'Use 2.0.0', replacement: published });
    await act(revoked, 'publish');
    await act(revoked, 'revoke', { reason: 'Broken', confirm: '1' });
    const quietRevoked = await make(quiet, 'Quiet', '1.0.0');
    await act(quietRevoked, 'publish');
    await act(quietRevoked, 'revoke', { reason: 'Gone', confirm: '1' });
    const quietDraft = await make(quiet, 'Quiet', '1.1.0');

    const mainTag = (text) => (/<main\b[^>]*>/.exec(text) || [''])[0];
    /** The card of this release: its data-ov-view span, which must hold the time and the count place. */
    const card = (text, id) => {
        const m = new RegExp(`<span class="view-meta" data-ov-view="services:release:${id}"><time [^>]*>[^<]*</time> <span data-ov-view-count></span></span>`).exec(text);
        return m && m[0];
    };
    const none = (text, id, where) => {
        assert.ok(!text.includes(`:${id}"`), `${where}: no ref names ${id}`);
    };

    for (const who of [null, owner]) {
        const as = who ? { as: who } : {};
        const label = who ? 'signed in' : 'signed out';

        await check(`home (${label}): each public release card carries its ref and count place, no other does`, async () => {
            const r = await t.get('/', as);
            assert.strictEqual(r.status, 200);
            assert.ok(card(r.text, published), 'published card');
            assert.ok(card(r.text, deprecated), 'deprecated card');
            for (const id of [revoked, draft, quietRevoked, quietDraft]) none(r.text, id, 'home');
            assert.ok(!/data-ov-view-open=/.test(mainTag(r.text)), 'the home shows no one item');
        });

        await check(`app page (${label}): opened as services:app, its count place, and its public release cards`, async () => {
            const r = await t.get(`/apps/${app.id}`, as);
            assert.strictEqual(r.status, 200);
            assert.match(mainTag(r.text), new RegExp(`data-ov-view-open="services:app:${app.id}"`));
            assert.ok(r.text.includes(`<span data-ov-view-count="services:app:${app.id}"></span>`), 'the app page has its own count place');
            assert.ok(card(r.text, published) && card(r.text, deprecated), 'both public releases are counted cards');
            assert.ok(r.text.includes(`href="/releases/${revoked}"`), 'the revoked release is still listed');
            none(r.text, revoked, 'app page');
            none(r.text, draft, 'app page');
        });

        await check(`app page with nothing public (${label}): no ref, no count place`, async () => {
            const r = await t.get(`/apps/${quiet.id}`, as);
            assert.strictEqual(r.status, 200);
            assert.ok(!/data-ov-view/.test(r.text.split('<main')[1] || ''), 'nothing in the page names a view');
            assert.ok(!/data-ov-view-open=/.test(mainTag(r.text)));
        });

        for (const [id, kind] of [[published, 'published'], [deprecated, 'deprecated']]) {
            await check(`a ${kind} release page (${label}): opened, with its count beside the time`, async () => {
                const r = await t.get(`/releases/${id}`, as);
                assert.strictEqual(r.status, 200);
                assert.match(mainTag(r.text), new RegExp(`data-ov-view-open="services:release:${id}"`));
                assert.match(r.text, new RegExp(`<dt>Published</dt><dd><time [^>]*>[^<]*</time> <span data-ov-view-count="services:release:${id}"></span></dd>`));
            });
        }

        await check(`a revoked release page (${label}): no ref, no count place`, async () => {
            const r = await t.get(`/releases/${revoked}`, as);
            assert.strictEqual(r.status, 200);
            assert.ok(!/data-ov-view/.test(r.text.split('<main')[1] || ''));
        });
    }

    await check('a draft, seen by its own member: no ref, no count place', async () => {
        const r = await t.get(`/releases/${draft}`, { as: owner });
        assert.strictEqual(r.status, 200);
        assert.ok(!/data-ov-view/.test(r.text.split('<main')[1] || ''));
        assert.strictEqual((await t.get(`/releases/${draft}`)).status, 404, 'and nobody else sees it at all');
    });

    await check('a release made public later gets its ref then, not before', async () => {
        const before = await t.get(`/releases/${quietDraft}`, { as: owner });
        assert.ok(!/data-ov-view/.test(before.text.split('<main')[1] || ''));
        await act(quietDraft, 'publish');
        const after = await t.get(`/apps/${quiet.id}`);
        assert.match(mainTag(after.text), new RegExp(`data-ov-view-open="services:app:${quiet.id}"`));
        assert.ok(card(after.text, quietDraft));
        none(after.text, quietRevoked, 'app page after publishing');
    });

    await done(t);
})();
