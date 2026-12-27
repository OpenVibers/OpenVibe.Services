'use strict';

/**
 * Public pages: the landing page, policy pages, public release and trust pages, the staff trust
 * console. Crawl artifacts (robots.txt, sitemap.xml, llms.txt, llms-full.txt, the home page's JSON-LD) live in
 * http/discovery.js and are mounted here.
 *
 * Policy pages are derived, not paraphrased: the compatibility and deprecation policy renders
 * ADR-002 and ADR-016 exactly as openvibe-contracts publishes them; the decision index is the ADR
 * directory; licensing reads the license fields of the packages Services runs. The community documents
 * (code of conduct, contributing, contributor ladder, moderation) are OpenVibe.Codes' and linked there.
 */
const fs = require('fs');
const contracts = require('openvibe-contracts');
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const path = require('path');
const express = require('express');
const { asyncRouter } = require('./router');
const { createDiscoveryRoutes, homeJsonLd, COMMUNITY, CODES_ORIGIN } = require('./discovery');
const { html, raw, render, table, code, badge, time, notice, csrfField, problemBox } = require('../render/html');
const { pickBlock, pickRules, foldBlock } = require('../render/short');
const { send } = require('../render/layout');
const viewRefs = require('../render/views');
const { markdown } = require('../render/markdown');
const { csrfToken, checkCsrf, sameOrigin } = require('../auth/forms');
const { TABLES } = require('../db');
const home = require('./home');
const { EVENT_TYPES } = require('../events/outbox');
const { telemetryReport, parseDays, WINDOWS } = require('../domain/telemetry-report');

const ROOT = path.join(__dirname, '..', '..');
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };


/**
 * The public pages as data (title, body, cache, JSON-LD), shared by the routes below and the
 * agent-layer twins (server/agent-pages.js) so a twin cannot drift from its page.
 */
function createPageViews(ctx) {
    const { config, docs, releases } = ctx;
    const PUBLIC_CACHE = cache.htmlHeaders({ maxAge: 300 });
    // Services up across the network, from Network's public status (read in the background, never awaited here).
    const networkStatus = home.createNetworkStatus({ url: config.network.internalUrl, enabled: config.nodeEnv !== 'test' });

    async function homeView(viewer) {
        const recent = await releases.recentPublic(10);
        // The limits a developer's project really gets, from the service that enforces them (never restated here).
        const eventsSource = ctx.limits && ctx.limits.bySource ? ctx.limits.bySource('events') : null;
        const eventsLimits = eventsSource ? await ctx.limits.read(eventsSource) : null;
        const limitRows = eventsLimits && eventsLimits.body ? eventsLimits.body.limits.slice(0, 6).map((l) => ({ label: l.label, values: [home.limitAmount(l.sandbox, l.unit), home.limitAmount(l.production, l.unit)] })) : [];
        // The services a project can call: every live service with a generated API reference and at least one
        // capability an app can be granted (Services itself aside). Read from the pinned contracts, never typed here;
        // the home counts them, and /docs/api lists every reference with its routes and capabilities.
        const apiIndex = contracts.openapi.index();
        const apiDocs = new Set(apiIndex.map((x) => x.service));
        const grantable = (m) => (m.capabilities || []).some((c) => { const cap = contracts.capabilities.get(c); return cap && cap.status === 'active' && cap.visibility === 'public'; });
        const programmable = contracts.services.manifests
            .filter((m) => m && m.id !== 'services' && m.exposure && m.exposure.state === 'live' && apiDocs.has(m.id) && grantable(m));
        // A front page is a taste and a door (the owner 2026-10-28: "act more like an app, not a huge long web page"):
        // the hero with two actions and code that runs, the numbers as one strip, the building blocks as a launcher,
        // the examples and the path, and what is read once (more code, the limits, releases) folded.
        const limitsFold = limitRows.length ? kit.fold({
            id: 'limits', title: 'What a project gets', meta: 'free today',
            body: showcase.limits({
                lede: 'No plan to buy and no card to add. What a project gets is its limits, and these are the numbers OpenVibe.Events enforces for every project.',
                columns: ['Sandbox', 'Production'], rows: limitRows, source: eventsSource && eventsSource.public,
            }).replace(/^<section class="sc-sec">/, '').replace(/<\/section>$/, ''),
        }) : '';
        const releasesFold = recent.length ? kit.fold({
            id: 'releases', title: 'Recent releases', meta: `${recent.length} newest`,
            body: render(table(['App', 'Kind', 'Version', 'Status', 'Trust', 'Published'], recent.map((x) => [
                html`<a href="/apps/${x.app_id}">${x.name}</a>`, x.kind, html`<a href="/releases/${x.id}">${x.version}</a>`, x.status, x.trust.tier, viewRefs.cardMeta(viewRefs.releaseRef(x), time(x.published_at)),
            ]))),
        }) : '';
        return {
            index: true, cache: PUBLIC_CACHE,
            // The shipped list is a fold on the home, so the layout must not add it a second time.
            shipped: false,
            jsonLd: [...homeJsonLd(config), seo.jsonLd.faq(home.FAQ)],
            // kit.css draws the numbers strip, the folds and the examples list; nothing on the page needs kit-web.js.
            styles: [showcase.STYLESHEET, 'kit.css'],
            body: html`${raw(showcase.hero({
                eyebrow: 'OpenVibe.Services · the developer platform · alpha',
                title: 'Build with the whole', accent: 'network',
                lede: 'One console for projects, apps and keys on every OpenVibe service.',
                actions: [{ label: viewer && viewer.kind === 'user' ? 'Create a project' : 'Sign in to create a project', href: '/projects', primary: true }, { label: 'Read the docs', href: '/docs' }],
                note: 'Alpha, open source and free. It never stores a secret.',
                aside: { html: `<pre tabindex="0" class="services-hero-code"><code>${showcase.esc(home.heroCode({ sdkVersion: docs.sdkVersion }))}</code></pre>` },
            }))}
${raw(home.numbers({ docs, programmable, status: (ctx.networkStatus || networkStatus).peek() }))}
${raw(home.blocks({ apis: apiIndex.length }))}
${raw(home.quickStart({ sdkVersion: docs.sdkVersion }))}
${raw(foldBlock({
                id: 'how',
                head: '<h2 id="h-how">From account to integration</h2>',
                html: showcase.steps({
                    id: 'how', title: 'From account to integration',
                    items: [
                        { title: 'Create a project', text: 'Sandbox-only at first; staff switch on production.', href: '/projects' },
                        { title: 'Add an app and its key', text: 'Its secret shows once; a playground has its grants.' },
                        { title: 'Ask for capabilities', text: 'Approved inside the project\'s allowance.', href: '/docs/capabilities?grantable=1' },
                        { title: 'Get a token', text: 'Client credentials, or sign people in with PKCE.', href: '/oauth' },
                        { title: 'Receive events', text: 'Subscribe, then verify each delivery\'s signature.', href: '/tools/webhooks' },
                        { title: 'Publish a release', text: 'Validated; rotate or revoke keys any time.', href: '/manifests/validate' },
                    ],
                }).replace(/<\/section>$/, () => `${limitsFold}</section>`),
            }))}
${raw(foldBlock({
                id: 'reference',
                head: '<h2 id="h-ref">Reference</h2>',
                html: `<section class="sc-sec" id="reference" aria-labelledby="h-ref"><h2>Reference</h2>
<p class="sc-lede">Generated from <code>openvibe-contracts v${docs.contractsVersion}</code> and <code>openvibe-sdk v${docs.sdkVersion}</code>: <a href="/docs/api">API explorer</a> · <a href="/docs/contracts">contracts</a> · <a href="/docs/capabilities">capabilities</a> · <a href="/docs/events">events</a> · <a href="/docs/services">services</a> · <a href="/docs/tools">tools</a> · <a href="/docs/sdk">SDK</a> · <a href="/docs/limits">all limits</a>.</p>
<p class="sc-note">One API lists <a href="/docs/api/services">every resource of a project</a> across every service; <a href="/docs/export">export a project</a> as one archive any time. Alpha: what works and what does not is on the <a href="/policy/transparency">transparency page</a>.</p>
${raw(releasesFold)}</section>`,
            }))}
${raw(foldBlock({
                id: 'faq',
                head: '<h2 id="h-faq">Questions developers ask</h2>',
                html: home.faq(),
            }))}
${raw(foldBlock({
                id: 'network',
                head: '<h2 id="h-network">Part of OpenVibe</h2>',
                html: showcase.network({ service: 'services' }),
            }))}
${raw(foldBlock({
                id: 'shipped',
                head: '<h2 id="h-shipped">Recently shipped on OpenVibe.Services</h2>',
                html: frame.shipped({ service: 'services', title: 'Recently shipped on OpenVibe.Services' }),
            }))}`,
        };
    }

    function updates() {
        return { index: true, cache: PUBLIC_CACHE, title: 'What shipped on OpenVibe.Services', body: raw(frame.updatesBody({ service: 'services', siteName: 'OpenVibe.Services' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`) };
    }

    function mod() {
        return { index: true, cache: PUBLIC_CACHE, title: 'Mod the network', crumbs: [{ label: 'Mod the network' }], body: require('./mod').modPage() };
    }

    function policy() {
        return {
            index: true, cache: PUBLIC_CACHE, title: 'Policy', crumbs: [{ label: 'Policy' }],
            body: html`<h1>Policy</h1><ul class="cards">
<li><a href="/policy/rfc"><strong>Proposals and decisions</strong></a><span>how a contract, capability or event changes; the decision record</span></li>
<li><a href="/policy/compatibility"><strong>Compatibility and deprecation</strong></a><span>ADR-002 and ADR-016, as published</span></li>
<li><a href="/policy/licensing"><strong>Licensing</strong></a><span>what each package is licensed under</span></li>
<li><a href="/policy/transparency"><strong>Transparency</strong></a><span>what Services stores, what it does not, and what works today</span></li></ul>
<h2>Community</h2><p class="muted">These live on <a href="${CODES_ORIGIN}">OpenVibe.Codes</a>, where OpenVibe itself is built.</p><ul class="cards">
${COMMUNITY.map((g) => html`<li><a href="${CODES_ORIGIN}/policy/${g.slug}"><strong>${g.title}</strong></a><span>${g.blurb}</span></li>`)}</ul>`,
        };
    }

    function policyRfc() {
        return {
            index: true, cache: PUBLIC_CACHE, title: 'Proposals and decisions', crumbs: [{ label: 'Policy', href: '/policy' }, { label: 'Proposals' }],
            body: html`<h1>Proposals and decisions</h1>
<p>Changes to the platform's public surface — a contract, a capability, an event type, or a major product policy — are proposed in the open and recorded as an architecture decision record (ADR) in <a href="https://github.com/OpenVibers/OpenVibe.Contracts">OpenVibe.Contracts</a>.</p>
<ol class="steps">
<li><strong>Propose.</strong> Open an issue or pull request on OpenVibe.Contracts describing the change, who owns it, and who consumes it. A service that introduces capabilities ships proposals in its own repository (<code>docs/capabilities-proposal/</code>, <code>docs/service-manifest-proposal.json</code>) — this portal's are in <a href="https://github.com/OpenVibers/OpenVibe.Services/tree/main/docs">its repository</a>.</li>
<li><strong>Decide.</strong> An accepted proposal becomes an ADR with context, decision, alternatives, migration consequences, rollback and acceptance tests.</li>
<li><strong>Release.</strong> The contract lands in a tagged openvibe-contracts release; CI in every consuming service checks it (<code>openvibe-contracts-check</code>). The SDK wraps it in the same or the next release, and these docs regenerate from the new pins.</li>
</ol>
<h2>Decision record</h2>
<p class="versions">The ADRs in <code>openvibe-contracts v${docs.contractsVersion}</code>:</p>
${table(['Decision', 'Status'], docs.adrs.map((a) => [html`<a href="/docs/adr/${a.id}">${a.title}</a>`, a.status]))}`,
        };
    }

    function policyCompatibility() {
        const a2 = docs.adrs.find((a) => a.id === 'ADR-002');
        const a16 = docs.adrs.find((a) => a.id === 'ADR-016');
        return {
            index: true, cache: PUBLIC_CACHE, title: 'Compatibility and deprecation', crumbs: [{ label: 'Policy', href: '/policy' }, { label: 'Compatibility' }],
            body: html`<h1>Compatibility and deprecation</h1>
<p class="versions">This page renders two decisions exactly as published in <code>openvibe-contracts v${docs.contractsVersion}</code>, so it cannot say anything they do not.</p>
<p>Current deprecations in that release: ${docs.contracts.filter((c) => c.deprecation).length ? html`<ul>${docs.contracts.filter((c) => c.deprecation).map((c) => html`<li><a href="/docs/contracts/${c.id}">${c.id}</a> is replaced by ${c.deprecation.replacement}, removed after ${c.deprecation.removeAfter}</li>`)}</ul>` : 'none.'}
Deprecated capabilities: ${docs.capabilities.filter((c) => c.status === 'deprecated').map((c) => c.id).join(', ') || 'none'}.</p>
${a2 ? html`<article class="prose">${raw(markdown(a2.markdown))}</article>` : notice('ADR-002 is not in this contracts release.', 'warn')}
${a16 ? html`<article class="prose">${raw(markdown(a16.markdown))}</article>` : notice('ADR-016 is not in this contracts release.', 'warn')}`,
        };
    }

    function policyLicensing() {
        const pkgs = ['openvibe-contracts', 'openvibe-sdk', 'openvibe-shared'].map((n) => {
            const p = readJson(path.join(path.dirname(require.resolve(`${n}/package.json`)), 'package.json')) || {};
            return [code(n), p.version || '—', p.license || 'not declared'];
        });
        const own = readJson(path.join(ROOT, 'package.json')) || {};
        return {
            index: true, cache: PUBLIC_CACHE, title: 'Licensing', crumbs: [{ label: 'Policy', href: '/policy' }, { label: 'Licensing' }],
            body: html`<h1>Licensing</h1>
<p>Read from the packages this portal runs, not typed in:</p>
${table(['Package', 'Version', 'License'], [[code(own.name || 'openvibe-services'), own.version || '—', own.license || 'not declared'], ...pkgs])}
<p>The SDK is the library apps outside the network embed; the services and their contracts are open source under the licenses above. Each repository's LICENSE file is authoritative. This page is not legal advice.</p>
<p>Source: <a href="https://github.com/OpenVibers">github.com/OpenVibers</a>.</p>`,
        };
    }

    function policyTransparency() {
        const status = readJson(path.join(ROOT, 'STATUS.json')) || {};
        return {
            index: true, cache: PUBLIC_CACHE, title: 'Transparency', crumbs: [{ label: 'Policy', href: '/policy' }, { label: 'Transparency' }],
            body: html`<h1>Transparency</h1>
<h2>What Services stores</h2>
<p>Its own PostgreSQL database has these tables and nothing else: ${TABLES.map((t, i) => html`${i ? ', ' : ''}<code>${t}</code>`)}, plus the event outbox. That is release metadata keyed to Network app ids, trust tiers (metadata), validated manifests, and a log of playground runs (who ran what, the outcome and the problem code).</p>
<h2>What Services does not store</h2>
<ul><li>Projects, members, apps, credentials, grants and quotas: OpenVibe.Network owns them; Services shows what Network answers for the signed-in person.</li>
<li>Client secrets: Network returns a new secret once, Services shows it in that response and keeps no copy. Network itself stores only a hash.</li>
<li>Access tokens: your Network session sits in httpOnly cookies in your browser; tokens a playground uses exist only for that request.</li>
<li>Webhook secrets typed into the tester: used for one computation, then dropped.</li></ul>
<h2>What Services does not do</h2>
<ul><li>It does not enforce quotas: each service that owns a capability does (quotas are shown as recorded limits).</li>
<li>It does not issue tokens or decide grants: Network does.</li>
<li>Trust tiers never grant anything: authority comes only from grants.</li></ul>
<h2>Events it publishes</h2>
<p>${EVENT_TYPES.map((t, i) => html`${i ? ', ' : ''}<code>${t}</code>`)} when a release is published, deprecated or revoked (through OpenVibe.Events once its relay is configured).</p>
<h2>Status</h2>
<p>Stage <strong>${status.stage || 'unknown'}</strong>. ${status.summary || ''}</p>
${Array.isArray(status.works) ? html`<h3>Works</h3><ul>${status.works.map((w) => html`<li>${w}</li>`)}</ul>` : ''}
${Array.isArray(status.notYet) ? html`<h3>Not yet</h3><ul>${status.notYet.map((w) => html`<li>${w}</li>`)}</ul>` : ''}`,
        };
    }

    return { home: homeView, updates, mod, policy, policyRfc, policyCompatibility, policyLicensing, policyTransparency };
}

function createPageRoutes(ctx) {
    const { config, docs, releases, trust, network, sso } = ctx;
    const views = createPageViews(ctx);
    const r = asyncRouter();
    const form = express.urlencoded({ extended: false, limit: '32kb' });
    const PUBLIC_CACHE = cache.htmlHeaders({ maxAge: 300 });
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });
    // Services up across the network, from Network's public status (read in the background, never awaited here).
    const networkStatus = home.createNetworkStatus({ url: config.network.internalUrl, enabled: config.nodeEnv !== 'test' });

    r.get('/', async (req, res) => page(req, res, await views.home(req.viewer)));

    // ── Policy ──────────────────────────────────────────────
    // What shipped on OpenVibe.Services: the shared update log every OpenVibe site has.
    r.get('/updates', (req, res) => page(req, res, views.updates()));
    r.get('/mod', (req, res) => page(req, res, views.mod()));
    r.get('/policy', (req, res) => page(req, res, views.policy()));

    // The community documents moved with Codes' contributor side: their old addresses here answer with Codes' page.
    for (const g of COMMUNITY) r.get(`/policy/${g.slug}`, (req, res) => res.redirect(301, `${CODES_ORIGIN}/policy/${g.slug}`));

    r.get('/policy/rfc', (req, res) => page(req, res, views.policyRfc()));
    r.get('/policy/compatibility', (req, res) => page(req, res, views.policyCompatibility()));
    r.get('/policy/licensing', (req, res) => page(req, res, views.policyLicensing()));
    r.get('/policy/transparency', (req, res) => page(req, res, views.policyTransparency()));

    // ── Public release pages ────────────────────────────────
    const APP_ID_RE = /^app_[0-9A-HJKMNP-TV-Z]{26}$/;
    r.get('/apps/:app', async (req, res, next) => {
        if (!APP_ID_RE.test(req.params.app)) return next();
        const list = await releases.listForApp(req.params.app);
        const t = await trust.get(req.params.app);
        const hist = await trust.history(req.params.app);
        const appView = viewRefs.appRef(req.params.app, list);
        page(req, res, {
            index: list.length > 0, cache: PUBLIC_CACHE, title: list[0] ? list[0].name : req.params.app, viewOpen: appView,
            crumbs: [{ label: 'Apps' }, { label: req.params.app }],
            body: html`<h1>${list[0] ? list[0].name : 'App'} <small><code>${req.params.app}</code></small></h1>
<p>Trust tier: ${badge(t.tier)} ${t.note ? html`<span class="muted">— ${t.note}</span>` : ''}${viewRefs.pageCount(appView)}</p>
<p class="muted small">Trust tiers (<a href="/docs/adr/ADR-013">ADR-013</a>: unreviewed, reviewed, first-party) are metadata. They change defaults and discovery, never a grant check: what an app may do comes only from its grants in OpenVibe.Network.</p>
<h2>Releases</h2>
${table(['Version', 'Kind', 'Environment', 'Status', 'Published', 'Compatibility'], list.map((x) => [
                html`<a href="/releases/${x.id}">${x.version}</a>`, x.kind, x.environment, statusBadge(x.status), viewRefs.cardMeta(viewRefs.releaseRef(x), time(x.published_at)),
                Object.entries(x.compatibility).map(([k, v]) => `${k} ${v}`).join('; '),
            ]), { empty: 'No public releases.' })}
${hist.length ? html`<h2>Trust history</h2>${table(['When', 'Change', 'Note'], hist.map((h) => [time(h.set_at), `from ${h.from_tier} to ${h.to_tier}`, h.note]))}` : ''}`,
        });
    });

    r.get('/releases/:id', async (req, res, next) => {
        const rel = await releases.get(req.params.id);
        if (!rel) return next();
        if (rel.status === 'draft') {
            // Drafts are visible to members of the app's project only — as Network reports it.
            let member = false;
            if (req.viewer.kind === 'user') {
                try { await sso.asViewer(req, res, (t) => network.projects.app(t, rel.project_id, rel.app_id)); member = true; } catch { member = false; }
            }
            if (!member) return next();
        }
        const m = await releases.manifestOf(rel.manifest_id);
        const signedIn = req.viewer.kind === 'user';
        const relView = viewRefs.releaseRef(rel);
        page(req, res, {
            viewOpen: relView,
            index: rel.status === 'published', cache: rel.status === 'draft' ? null : PUBLIC_CACHE, title: `${rel.name} ${rel.version}`,
            crumbs: [{ label: 'Apps' }, { label: rel.app_id, href: `/apps/${rel.app_id}` }, { label: rel.version }],
            body: html`<h1>${rel.name} <small>${rel.version}</small> ${statusBadge(rel.status)}</h1>
${req.query.done ? notice(`Release ${req.query.done}.`, 'ok') : ''}
<dl class="facts"><dt>Release</dt><dd>${code(rel.id)}</dd><dt>App</dt><dd><a href="/apps/${rel.app_id}">${rel.app_id}</a> (${rel.environment})</dd>
<dt>Kind</dt><dd>${rel.kind} ${code(rel.subject_id)}</dd><dt>Trust tier</dt><dd>${rel.trust.tier} <span class="muted small">(metadata only)</span></dd>
<dt>Compatibility</dt><dd>${Object.entries(rel.compatibility).map(([k, v]) => html`<code>${k} ${v}</code> `)}</dd>
<dt>Created</dt><dd>${time(rel.created_at)}</dd>${rel.published_at ? html`<dt>Published</dt><dd>${time(rel.published_at)}${viewRefs.pageCount(relView)}</dd>` : ''}
${rel.deprecated_at ? html`<dt>Deprecated</dt><dd>${time(rel.deprecated_at)}: ${rel.deprecation_reason}${rel.replacement ? html` — use <a href="/releases/${rel.replacement}">${rel.replacement}</a>` : ''}</dd>` : ''}
${rel.revoked_at ? html`<dt>Revoked</dt><dd>${time(rel.revoked_at)}: ${rel.revocation_reason}</dd>` : ''}</dl>
${rel.notes ? html`<h2>Notes</h2><p>${rel.notes}</p>` : ''}
<h2>Manifest</h2><p class="muted small">Validated with openvibe-contracts ${m ? m.contracts_version : '?'}.</p><pre tabindex="0"><code>${m ? JSON.stringify(m.body, null, 2) : ''}</code></pre>
${signedIn ? releaseActions(req, rel) : ''}
<h2>History</h2>${table(['When', 'Action', 'By'], (await releases.log(rel.id)).map((l) => [time(l.at), l.action, l.actor]))}`,
        });
    });

    function releaseActions(req, rel) {
        const csrf = csrfToken(config, req.viewer);
        const f = (action, label, extra = '') => html`<form method="post" action="/releases/${rel.id}/${action}" class="stack inline-box">${csrfField(csrf)}${raw(extra)}<button type="submit">${label}</button></form>`;
        const out = [];
        if (rel.status === 'draft') out.push(f('publish', 'Publish this release'));
        if (rel.status === 'published') out.push(f('deprecate', 'Deprecate', '<label>Why (public) <input name="reason" required maxlength="500"></label><label>Replacement release id (optional) <input name="replacement" pattern="rel_[0-9A-HJKMNP-TV-Z]{26}"></label>'));
        if (rel.status !== 'revoked') out.push(f('revoke', 'Revoke', '<label>Why (public) <input name="reason" required maxlength="500"></label><label><input type="checkbox" name="confirm" value="1" required> Revoking cannot be undone</label>'));
        return out.length ? html`<h2>Manage</h2><p class="muted small">Network decides whether you may: developer+ for sandbox apps, admin+ for production apps.</p>${out}` : '';
    }

    // ── Staff: trust tiers (metadata) ───────────────────────
    r.get('/staff', async (req, res) => {
        if (!req.viewer.staff) return page(req, res, { title: 'Staff', body: html`<h1>Staff only</h1><p>Trust tiers are set by Services staff.</p>` }, req.viewer.kind === 'user' ? 403 : 401);
        page(req, res, {
            title: 'Staff: trust tiers', crumbs: [{ label: 'Staff' }],
            body: html`<h1>Trust tiers</h1>${req.query.done ? notice('Saved.', 'ok') : ''}
<p><a href="/staff/telemetry">Request telemetry</a>: what Services recorded for its own routes, with latency and error counts.</p>
<p>Tiers follow <a href="/docs/adr/ADR-013">ADR-013</a>: <code>unreviewed</code> (the default), <code>reviewed</code>, <code>first-party</code>. Metadata only: a tier never grants, allows or bypasses anything. Grants and allowances are set in Network.</p>
<form method="post" action="/staff/trust" class="stack">${csrfField(csrfToken(config, req.viewer))}
<label>App id <input name="app_id" required pattern="app_[0-9A-HJKMNP-TV-Z]{26}"></label>
<label>Tier <select name="tier">${trust.TIERS.map((t) => html`<option>${t}</option>`)}</select></label>
<label>Note (public) <input name="note" required maxlength="500"></label><button type="submit">Set tier</button></form>
<h2>Set tiers</h2>${table(['App', 'Tier', 'Note', 'By', 'When'], (await trust.listSet()).map((t) => [html`<a href="/apps/${t.app_id}">${t.app_id}</a>`, t.tier, t.note, t.set_by, time(t.set_at)]))}`,
        });
    });
    // Per-actor limit (http/actor-limits.js) before the form is read.
    r.post('/staff/trust', ctx.actorLimits.budget('services.trust.set'), form, async (req, res) => {
        if (!req.viewer.staff || !sameOrigin(config, req) || !checkCsrf(config, req.viewer, req.body && req.body.csrf)) return page(req, res, { title: 'Forbidden', body: html`<h1>Forbidden</h1>` }, 403);
        try {
            await trust.set({ appId: req.body.app_id, tier: req.body.tier, note: req.body.note, actor: { staff: true, label: `user:${req.viewer.subject}` } });
            res.redirect(303, '/staff?done=1');
        } catch (err) {
            page(req, res, { title: 'Staff', body: problemBox({ status: err.status || 422, code: err.code || 'trust.invalid', detail: err.message }) }, err.status || 422);
        }
    });

    // ── Staff: request telemetry (plan new 345) ─────────────
    r.get('/staff/telemetry', async (req, res, next) => {
        const staff = !!req.viewer.staff;
        if (!staff) {
            if (req.query.format === 'json') {
                return contracts.http.sendProblem(res, req.viewer.kind === 'user' ? 403 : 401, req.viewer.kind === 'user' ? 'staff.required' : 'auth.required',
                    { detail: 'request telemetry is for Services staff', ctx: req.ov });
            }
            return page(req, res, { title: 'Staff', body: html`<h1>Staff only</h1><p>Request telemetry is for Services staff.</p>` }, req.viewer.kind === 'user' ? 403 : 401);
        }
        try {
            const report = await telemetryReport(ctx.store.db, { days: parseDays(req.query.days), now: ctx.store.now });
            if (req.query.format === 'json') return res.set('Cache-Control', 'no-store').json(report);
            const s = report.summary;
            const ms = (v) => (v == null ? '—' : `${Number(v).toFixed(1)} ms`);
            const count = (v) => Number(v || 0).toLocaleString('en-US');
            // The totals row leads with its window, so on a phone (the card layout labels every cell but the first)
            // Requests keeps its visible label without a page-specific CSS rule (the home page's CSS budget).
            const win = WINDOWS.map((d) => html`<a href="/staff/telemetry?days=${d}"${d === s.days ? raw(' aria-current="page"') : ''}>${d === 1 ? '24 h' : `${d} days`}</a>`);
            page(req, res, {
                title: 'Staff: request telemetry', crumbs: [{ label: 'Staff', href: '/staff' }, { label: 'Telemetry' }],
                body: html`<h1>Request telemetry</h1>
<p class="muted small">Window: ${win.length ? html`${win[0]}${raw(' · ')}${win[1]}${raw(' · ')}${win[2]}` : ''}. Services records one aggregated <code>http.request</code> sample per route template, method and status class per flush (plus the in-flight, latency-p95 and event-loop-lag gauges); samples older than 14 days are pruned. Health, readiness, metrics, sign-in, <code>/shared</code> and static files are skipped. No raw URL, token or client id is stored.</p>
${s.requests === 0 ? html`<div class="notice">No request telemetry has been recorded in the last ${s.days === 1 ? '24 hours' : `${s.days} days`}. The collector writes aggregated samples once a minute (and on graceful stop); this page is empty until the first sample is stored.</div>` : ''}
<h2>Totals</h2>
${table(['Window', 'Requests', '4xx', '5xx', 'Aborted', 'Mean latency', 'Max latency', 'Routes'], [[s.days === 1 ? 'Last 24 h' : `Last ${s.days} days`, count(s.requests), count(s.errors_4xx), count(s.errors_5xx), count(s.aborted), ms(s.mean_latency_ms), ms(s.max_ms), count(s.routes)]])}
<h2>Routes</h2>
${table(['Route', 'Method', 'Status', 'Requests', 'Mean', 'Max', 'Last sample'], report.routes.map((r) => [code(r.route), r.method, r.status, count(r.requests), ms(r.mean_latency_ms), ms(r.max_ms), time(r.last_at)]), { empty: 'No route samples in this window.' })}
<h2>Telemetry operations available</h2>
${table(['Operation', 'Samples', 'Last sample'], report.operations.map((o) => [code(o.operation), count(o.samples), time(o.last_at)]), { empty: 'No telemetry samples recorded yet.' })}
<p class="muted small">Read as JSON for a dashboard with <a href="/staff/telemetry?format=json&amp;days=${s.days}">?format=json&amp;days=${s.days}</a>.</p>`,
            });
        } catch (e) { next(e); }
    });

    // ── Discovery: robots.txt, sitemap.xml, llms.txt, llms-full.txt and the home page's JSON-LD (http/discovery.js,
    // built with openvibe-shared/seo) ─────────────────────
    r.use(createDiscoveryRoutes(ctx));

    return r;
}

const statusBadge = (s) => badge(s, s === 'published' ? 'ok' : (s === 'revoked' ? 'bad' : (s === 'deprecated' ? 'warn' : '')));

module.exports = { createPageRoutes, createPageViews, statusBadge };
