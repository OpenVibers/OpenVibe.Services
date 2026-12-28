'use strict';
/**
 * The public crawl artifacts (plan T11), fetched from the booted app: /robots.txt, /sitemap.xml,
 * /llms.txt, /llms-full.txt and the home page's JSON-LD. Each is served with the right status and
 * content type, carries at least one real entry, lists public pages only, and takes lastmod from the
 * site's own data (STATUS.json) — never from the clock.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
// Counts how often the app builds /llms-full.txt (seconds of CPU each time).
const seo = require('openvibe-shared/seo');
const realLlmsFull = seo.llmsFull;
let llmsFullBuilds = 0;
seo.llmsFull = (...a) => { llmsFullBuilds++; return realLlmsFull(...a); };

const STATUS_UPDATED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'STATUS.json'), 'utf8')).updated;
const PRIVATE = ['/projects', '/staff', '/auth/', '/oauth/test-callback'];

(async () => {
    const t = await boot();
    try {
        await check('robots.txt: 200 text/plain, every previous Disallow kept, sitemap named', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const d of [...PRIVATE, '/api/']) assert.ok(r.text.includes(`Disallow: ${d}`), `missing Disallow: ${d}`);
            assert.ok(r.text.includes('Sitemap: https://openvibe.services/sitemap.xml'), 'sitemap not named');
            assert.ok(/^User-agent: \*$/m.test(r.text), 'no User-agent: * group');
        });

        await check('sitemap.xml: 200 application/xml, real entries, lastmod from the data', async () => {
            const r = await t.get('/sitemap.xml');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^application\/xml/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.includes('<loc>https://openvibe.services/docs</loc>'), 'no /docs entry');
            assert.ok(!r.text.includes('/docs/harnesses'), 'the harness catalog is OpenVibe.Codes\' page, not in this sitemap');
            assert.ok(r.text.includes('<loc>https://openvibe.services/policy/transparency</loc>'), 'no policy entry');
            const lastmods = [...r.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
            assert.ok(lastmods.length > 0, 'no lastmod anywhere');
            assert.ok(lastmods.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), `bad lastmod: ${lastmods.slice(0, 3)}`);
            assert.ok(lastmods.every((d) => d === STATUS_UPDATED), `lastmod must come from STATUS.json (${STATUS_UPDATED}), got ${[...new Set(lastmods)].join(', ')}`);
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.services${p}`), `private path in sitemap: ${p}`);
        });

        await check('llms.txt: 200 text/plain, real links, nothing private', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Services'), 'no title');
            assert.ok(r.text.includes('(https://openvibe.services/docs.md)'), 'no reference link at its twin');
            assert.ok(r.text.includes('(https://openvibe.codes/harnesses)'), 'llms.txt points at the harness catalog on openvibe.codes');
            assert.ok(r.text.includes('https://openvibe.services/sitemap.xml'), 'sitemap not listed');
            assert.ok(r.text.includes('(https://openvibe.services/llms-full.txt)'), 'llms-full.txt not listed');
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.services${p}`), `private path in llms.txt: ${p}`);
            assert.ok(!r.text.includes('https://openvibe.services/api/'), 'api path in llms.txt');
        });

        await check('llms.txt: every page at its Markdown twin, and an Optional section last (AGT-5)', async () => {
            const r = await t.get('/llms.txt');
            assert.ok(r.text.includes('(https://openvibe.services/index.md)'), 'the home is /index.md');
            assert.ok(/\n## Optional\n/.test(r.text), 'no Optional section');
            assert.strictEqual(r.text.lastIndexOf('\n## '), r.text.indexOf('\n## Optional'), 'Optional is the last section');
            // A page whose twin answers 404 keeps its URL and says (HTML); a file keeps its URL.
            assert.ok(r.text.includes('(https://openvibe.services/docs/contracts.md)') && r.text.includes('(https://openvibe.services/oauth) (HTML)'), 'the docs pages link their twins; a page with none is marked (HTML)');
            const sections = r.text.split(/\n(?=## )/);
            const agentLinks = sections.find((s) => s.startsWith('## For AI agents\n'));
            assert.ok(agentLinks, 'the machine discovery section is listed');
            const otherSections = sections.filter((s) => s !== agentLinks).join('\n');
            assert.ok(!/\]\(https:\/\/openvibe\.services\/mcp\)/.test(otherSections), '/mcp is not a page link');
            assert.match(agentLinks, /\[OpenVibe network MCP server\]\(https:\/\/openvibe\.services\/mcp\):.*Streamable HTTP/);
            assert.ok(/MCP server: POST https:\/\/openvibe\.services\/mcp/.test(r.text), 'the MCP endpoint is named in the details');
            const own = [...r.text.matchAll(/\]\((https:\/\/openvibe\.services[^)\s]*)\)( \(HTML\))?/g)];
            assert.ok(own.length > 10, String(own.length));
            for (const [, url, html] of own) {
                if (url === 'https://openvibe.services/mcp') continue;  // only in the machine section (checked above)
                const p = new URL(url).pathname;
                assert.ok(p.endsWith('.md') || /\.[a-z0-9]+$/.test(p) || html, `${url} is a twin, a file or marked (HTML)`);
            }
            const card = await t.get('/.well-known/mcp.json');
            assert.strictEqual(card.status, 200);
            assert.deepStrictEqual(card.json().servers.map(({ url, transport }) => [url, transport]), [
                ['https://openvibe.services/mcp', 'streamable-http'],
            ]);
            const endpoint = await t.get('/mcp');
            assert.strictEqual(endpoint.status, 405, 'GET does not present the endpoint as a page');
        });

        await check('llms-full.txt: 200 text/plain, the site title, public pages and no private paths', async () => {
            const r = await t.get('/llms-full.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Services'), 'no title');
            const sitemap = await t.get('/sitemap.xml');
            const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            assert.ok(locs.length >= 20, `sitemap too small: ${locs.length}`);
            // The shared SDK caps this feed by bytes, so larger pinned SDK docs can leave
            // sitemap entries out of the tail. Keep checking useful coverage and stable pages.
            const included = locs.filter((loc) => r.text.includes(new URL(loc).pathname));
            assert.ok(included.length >= 20, `too few sitemap pages in llms-full.txt: ${included.length}`);
            assert.ok(r.text.includes('URL: https://openvibe.services/docs\n'), 'no /docs entry');
            assert.ok(r.text.includes('URL: https://openvibe.services/tools/webhooks\n'), 'no playground entry');
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.services${p}`), `private path in llms-full.txt: ${p}`);
            assert.ok(!r.text.includes('https://openvibe.services/api/'), 'api path in llms-full.txt');
        });

        await check('llms-full.txt is built once per process, not once per request', async () => {
            const first = await t.get('/llms-full.txt');
            const later = await Promise.all([t.get('/llms-full.txt'), t.get('/llms-full.txt', { as: t.network.addUser('reader') })]);
            for (const r of later) {
                assert.strictEqual(r.status, 200);
                assert.strictEqual(r.text, first.text, 'every request gets the same file');
            }
            assert.strictEqual(llmsFullBuilds, 1, `built ${llmsFullBuilds} times for ${2 + later.length} requests`);
        });

        await check('home page: WebSite + the site\'s primary type, the same for every crawler', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            const types = blocks.map((b) => b['@type']);
            assert.ok(types.includes('WebSite'), `no WebSite node: ${types}`);
            assert.ok(types.includes('WebApplication'), `no primary-type node: ${types}`);
            const site = blocks.find((b) => b['@type'] === 'WebSite');
            assert.strictEqual(site.url, 'https://openvibe.services');
            assert.strictEqual(site.name, 'OpenVibe.Services');
            const page = blocks.find((b) => b['@type'] === 'WebPage');
            assert.strictEqual(page.url, 'https://openvibe.services/');
        });
    } finally { await t.close(); }
    done();
})();
