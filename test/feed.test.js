'use strict';
/**
 * The public release feeds (GET /feed.xml, /feed.atom and /feed.json): published and deprecated releases only,
 * newest first, with their links, GUIDs and dates; contrived dates for deterministic order and Atom
 * updates; stable ETags and 304 answers; autodiscovery link tags on pages; and the feed named in llms.txt.
 */
const assert = require('assert');
const manifests = require('../server/domain/manifests');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const owner = t.network.addUser('rosa');
        const projectId = await t.project(owner, 'Release feeds');
        const app = await t.app(owner, projectId, { name: 'Feeder' });
        const base = `/projects/${projectId}/apps/${app.id}`;
        const manifest = (version) => JSON.stringify({ ...manifests.template('app', { appId: app.id, projectId, environment: 'sandbox', name: 'Feeder' }), version });
        const draft = async (version, notes = '') => {
            const r = await t.get(`${base}/releases`, { as: owner, form: { kind: 'app', manifest: manifest(version), intent: 'create', notes } });
            assert.strictEqual(r.status, 303, r.text.slice(0, 400));
            return r.headers.get('location').split('/').pop();
        };

        const first = await draft('1.0.0', 'First notes & <escapes>');
        assert.strictEqual((await t.get(`/releases/${first}/publish`, { as: owner, form: {} })).status, 303);
        const second = await draft('1.1.0', 'Second release');
        assert.strictEqual((await t.get(`/releases/${second}/publish`, { as: owner, form: {} })).status, 303);
        const dep = await t.get(`/releases/${first}/deprecate`, { as: owner, form: { reason: 'Use 1.1.0 & later', replacement: second } });
        assert.strictEqual(dep.status, 303, dep.text.slice(0, 400));
        const draftId = await draft('2.0.0-rc.1', 'draft secret notes');
        const revokedId = await draft('0.9.0', 'revoked secret notes');
        assert.strictEqual((await t.get(`/releases/${revokedId}/publish`, { as: owner, form: {} })).status, 303);
        const rev = await t.get(`/releases/${revokedId}/revoke`, { as: owner, form: { reason: 'Withdrawn', confirm: '1' } });
        assert.strictEqual(rev.status, 303, rev.text.slice(0, 400));

        // Deterministic dates: the feed orders by publication time and Atom gives each entry its update time.
        const db = t.ctx.store.db;
        await db.prepare('UPDATE releases SET published_at = ? WHERE id = ?').run('2026-12-01T10:00:00.000Z', first);
        await db.prepare('UPDATE releases SET deprecated_at = ? WHERE id = ?').run('2026-12-03T12:30:00.000Z', first);
        await db.prepare('UPDATE releases SET published_at = ? WHERE id = ?').run('2026-12-02T11:15:00.000Z', second);

        let rss;
        await check('feed.xml: 200 RSS of the two public releases, newest first, drafting and revocation kept out', async () => {
            rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text.slice(0, 300));
            assert.match(rss.headers.get('content-type') || '', /^application\/rss\+xml/);
            assert.match(rss.headers.get('cache-control') || '', /public, max-age=300/);
            assert.ok(rss.headers.get('etag'), 'the feed carries an ETag');
            assert.ok(rss.text.includes('<rss version="2.0"'), 'RSS root');
            assert.strictEqual((rss.text.match(/<item>/g) || []).length, 2, 'only published/deprecated releases');
            const firstAt = rss.text.indexOf(`https://openvibe.services/releases/${second}`);
            const secondAt = rss.text.indexOf(`https://openvibe.services/releases/${first}`);
            assert.ok(firstAt > 0 && secondAt > firstAt, 'newest public release is first');
            assert.ok(rss.text.includes('urn:openvibe.services:release:' + second) && rss.text.includes('urn:openvibe.services:release:' + first), 'stable guids');
            assert.ok(rss.text.includes('Wed, 02 Dec 2026 11:15:00 GMT'), 'pubDate from the real publication time');
            assert.ok(!rss.text.includes('<author>'), 'RSS 2.0 items omit the author field (it expects an email)');
            assert.ok(rss.text.includes('First notes &amp; &lt;escapes&gt;') && rss.text.includes('Use 1.1.0 &amp; later'), 'notes and reasons are XML-escaped');
            for (const absent of [draftId, revokedId, 'draft secret notes', 'revoked secret notes']) assert.ok(!rss.text.includes(absent), `leaked ${absent}`);
        });

        await check('feed.atom: 200 Atom with an updated date on every entry and its own update time', async () => {
            const atom = await t.get('/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text.slice(0, 300));
            assert.match(atom.headers.get('content-type') || '', /^application\/atom\+xml/);
            assert.match(atom.headers.get('cache-control') || '', /public, max-age=300/);
            assert.ok(atom.text.includes('<feed xmlns="http://www.w3.org/2005/Atom"'), 'Atom root');
            const entries = [...atom.text.matchAll(/<entry>[\s\S]*?<\/entry>/g)].map((m) => m[0]);
            assert.strictEqual(entries.length, 2, 'two entries');
            for (const entry of entries) {
                assert.match(entry, /<updated>\d{4}-\d{2}-\d{2}T[\d:.]+Z<\/updated>/, 'Atom entries carry updated');
                assert.ok(entry.includes('<author><name>OpenVibe.Services</name></author>'), 'Atom entries carry an author');
            }
            const firstEntry = entries.find((e) => e.includes(`https://openvibe.services/releases/${first}`));
            const secondEntry = entries.find((e) => e.includes(`https://openvibe.services/releases/${second}`));
            assert.ok(firstEntry && firstEntry.includes('<updated>2026-12-03T12:30:00.000Z</updated>'), 'a deprecation updates the entry');
            assert.ok(secondEntry && secondEntry.includes('<updated>2026-12-02T11:15:00.000Z</updated>'));
            assert.ok(atom.text.includes('<updated>2026-12-03T12:30:00.000Z</updated>'), 'the feed updated is the newest entry');
            for (const absent of [draftId, revokedId, 'draft secret notes', 'revoked secret notes']) assert.ok(!atom.text.includes(absent), `leaked ${absent}`);
        });

        await check('feed.json: 200 JSON Feed 1.1 of the two public releases, newest first, drafts and revocations kept out', async () => {
            const json = await t.get('/feed.json');
            const again = await t.get('/feed.json');
            assert.strictEqual(json.status, 200, json.text.slice(0, 300));
            assert.match(json.headers.get('content-type') || '', /^application\/feed\+json/);
            assert.match(json.headers.get('cache-control') || '', /public, max-age=300/);
            assert.ok(json.headers.get('etag'), 'the JSON Feed carries an ETag');
            assert.strictEqual(json.text, again.text, 'the JSON Feed is byte-identical between calls');
            const feed = JSON.parse(json.text);
            assert.strictEqual(feed.version, 'https://jsonfeed.org/version/1.1');
            assert.strictEqual(feed.title, 'OpenVibe.Services releases');
            assert.strictEqual(feed.home_page_url, 'https://openvibe.services/');
            assert.strictEqual(feed.feed_url, 'https://openvibe.services/feed.json');
            assert.strictEqual(feed.description, 'Public releases on OpenVibe.Services, newest first: apps, versions and what shipped.');
            assert.deepStrictEqual(feed.authors, [{ name: 'OpenVibe.Services releases', url: 'https://openvibe.services/' }]);
            assert.strictEqual(feed.items.length, 2, 'only published/deprecated releases');
            assert.strictEqual(feed.items[0].id, `urn:openvibe.services:release:${second}`);
            assert.strictEqual(feed.items[0].url, `https://openvibe.services/releases/${second}`);
            assert.strictEqual(feed.items[0].title, 'Feeder 1.1.0');
            assert.strictEqual(feed.items[0].date_published, '2026-12-02T11:15:00.000Z');
            assert.strictEqual(feed.items[0].date_modified, '2026-12-02T11:15:00.000Z');
            assert.ok(feed.items[0].content_text.includes('a published app release in the sandbox environment for app ' + app.id));
            assert.strictEqual(feed.items[1].id, `urn:openvibe.services:release:${first}`);
            assert.strictEqual(feed.items[1].url, `https://openvibe.services/releases/${first}`);
            assert.strictEqual(feed.items[1].title, 'Feeder 1.0.0');
            assert.strictEqual(feed.items[1].date_published, '2026-12-01T10:00:00.000Z');
            assert.strictEqual(feed.items[1].date_modified, '2026-12-03T12:30:00.000Z');
            assert.ok(feed.items[1].content_text.includes('a deprecated app release in the sandbox environment for app ' + app.id));
            assert.ok(feed.items[1].content_text.includes('Deprecated: Use 1.1.0 & later'));
            assert.ok(feed.items[1].content_text.includes('First notes & <escapes>'));
            for (const absent of [draftId, revokedId, 'draft secret notes', 'revoked secret notes']) assert.ok(!json.text.includes(absent), `leaked ${absent}`);
        });

        await check('stable ETag and 304 on all three feeds', async () => {
            const again = await t.get('/feed.xml');
            assert.strictEqual(again.headers.get('etag'), rss.headers.get('etag'), 'the ETag does not churn between identical reads');
            const im = await t.get('/feed.xml', { headers: { 'if-none-match': rss.headers.get('etag') } });
            assert.strictEqual(im.status, 304);
            assert.strictEqual(im.text, '');
            const atom = await t.get('/feed.atom');
            const imAtom = await t.get('/feed.atom', { headers: { 'if-none-match': atom.headers.get('etag') } });
            assert.strictEqual(imAtom.status, 304);
            const json = await t.get('/feed.json');
            const imJson = await t.get('/feed.json', { headers: { 'if-none-match': json.headers.get('etag') } });
            assert.strictEqual(imJson.status, 304);
            assert.strictEqual(imJson.text, '');
            assert.strictEqual((await t.get('/feed.json', { headers: { 'if-none-match': '"stale"' } })).status, 200);
        });

        await check('pages advertise all three feeds and llms.txt names them', async () => {
            for (const path of ['/', '/updates']) {
                const page = await t.get(path);
                assert.strictEqual(page.status, 200, `${path}: ${page.status}`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.Services releases" href="https://openvibe.services/feed.xml">'), `${path} names the RSS feed`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.Services releases" href="https://openvibe.services/feed.atom">'), `${path} names the Atom feed`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/feed+json" title="OpenVibe.Services releases" href="https://openvibe.services/feed.json">'), `${path} names the JSON Feed`);
            }
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('https://openvibe.services/feed.xml'), 'llms.txt names the RSS feed');
            assert.ok(llms.text.includes('https://openvibe.services/feed.atom'), 'llms.txt names the Atom feed');
            assert.ok(llms.text.includes('https://openvibe.services/feed.json'), 'llms.txt names the JSON Feed');
        });

        await check('a successful empty query is a stable empty 200; a database failure is 503/no-store', async () => {
            const realFeed = t.ctx.releases.publicFeed;
            try {
                t.ctx.releases.publicFeed = async () => [];
                const first = await t.get('/feed.xml');
                assert.strictEqual(first.status, 200);
                assert.match(first.headers.get('cache-control') || '', /public, max-age=300/);
                assert.ok(first.text.includes('Thu, 01 Jan 1970 00:00:00 GMT'), 'an empty feed uses the stable epoch date, not the clock');
                await new Promise((r) => setTimeout(r, 15));
                const second = await t.get('/feed.xml');
                assert.strictEqual(second.headers.get('etag'), first.headers.get('etag'), 'an unchanged empty feed keeps its ETag');
                const atom = await t.get('/feed.atom');
                assert.ok(atom.text.includes('<updated>1970-01-01T00:00:00.000Z</updated>'), 'an empty Atom feed uses the stable date');
                const json = await t.get('/feed.json');
                assert.strictEqual(json.status, 200);
                assert.deepStrictEqual(JSON.parse(json.text).items, []);
                assert.strictEqual((await t.get('/feed.json')).headers.get('etag'), json.headers.get('etag'), 'an unchanged empty JSON Feed keeps its ETag');

                t.ctx.releases.publicFeed = async () => { throw new Error('database is down'); };
                const down = await t.get('/feed.xml');
                assert.strictEqual(down.status, 503, 'a feed database failure is not an empty 200');
                assert.match(down.headers.get('cache-control') || '', /no-store/, 'the failure is never cached');
                const downAtom = await t.get('/feed.atom');
                assert.strictEqual(downAtom.status, 503);
                assert.match(downAtom.headers.get('cache-control') || '', /no-store/);
                const downJson = await t.get('/feed.json');
                assert.strictEqual(downJson.status, 503);
                assert.match(downJson.headers.get('cache-control') || '', /no-store/);
            } finally {
                t.ctx.releases.publicFeed = realFeed;
            }
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
