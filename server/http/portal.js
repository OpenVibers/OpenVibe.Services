'use strict';

/**
 * The signed-in portal: projects, members, apps, credentials, grants, quotas, usage and audit — all over
 * OpenVibe.Network's /api/v1/projects API with the person's own access token (ADR-014: Network owns
 * every one of these; Services stores none of them). Plus the Services-owned parts that hang off an app:
 * releases (manifest editor, publish/deprecate/revoke) and playgrounds. And the project's resources: the
 * merged index (ADR-048) as GET /api/v1/resources serves it to a member, one table over every authority.
 *
 * Honesty rules:
 *   - a Network failure is shown as Network answered it (HTTP status, problem code, detail, request
 *     id), with the same status on the page; an unreachable Network is a 502, never an empty list
 *   - a client secret appears only in the response to the create/rotate that produced it, with
 *     Cache-Control: no-store, and is never stored, logged or redirected through a URL
 *   - quotas are "recorded limit — enforced by <service>": Network records, the owner enforces
 *   - usage (owner and admins, staff) is what Network added up from the services' hourly rollups,
 *     shown with its lag; Services computes nothing of its own
 *   - the scope editor offers only capabilities apps can be granted (public, or partner when in the
 *     allowance) and refuses to forward anything else
 *   - resources are what each authority answered just now; an authority that could not be read is named
 *     on the page with the problem it gave, never left out silently
 */
const crypto = require('crypto');
const express = require('express');
const { asyncRouter } = require('./router');
const cache = require('openvibe-shared/cache-policy');
const Busboy = require('busboy');
const { html, raw, table, code, badge, time, notice, csrfField, problemBox } = require('../render/html');
const { send } = require('../render/layout');
const { csrfToken, checkCsrf, sameOrigin } = require('../auth/forms');
const manifestsLib = require('../domain/manifests');
const { RANK, ReleaseError } = require('../domain/releases');
const { validationResult } = require('./tools');
const { buildExport } = require('../domain/project-export');
const { ArchiveError } = require('../domain/project-archive');
const { statusBadge } = require('./pages');
const { usageBody, usageQuery } = require('../render/usage');
const { listQuery } = require('../api/v1');
const { ServiceError } = require('../util');

// What the console offers on a resource (ADR-048 control), by kind. The owning service decides; a button it does not
// take would only be refused. `admins`: the service lets a project's admins act on what its apps made, not only the
// resource's own person (Actor and Media, contracts 0.169.0; Space, 0.170.0).
const OPEN_TASK = new Set(['queued', 'running', 'verifying']);
const KIND_ACTIONS = {
    'watch.watch': { actions: (x) => [x.state === 'paused' ? ['resume', 'Resume'] : ['suspend', 'Suspend'], ['delete', 'Delete…']] },
    'events.subscription': { actions: (x) => [x.state === 'disabled' ? ['resume', 'Resume'] : ['suspend', 'Suspend']] },
    'actor.task': { admins: true, actions: (x) => (OPEN_TASK.has(x.state) ? [['stop', 'Stop']] : []) },
    'media.object': { admins: true, actions: (x) => (x.state === 'deleted' ? [] : [['delete', 'Delete…']]) },
    // Space decides by its own project roles (maintainer or owner), so any admin here may ask (contracts 0.170.0).
    'space.site': { admins: true, actions: (x) => (x.state === 'deleted' ? [] : [['delete', 'Delete…']]) },
    'space.deploy': { admins: true, actions: (x) => (x.state === 'deleted' ? [] : [['delete', 'Delete…']]) },
    'space.domain': { admins: true, actions: () => [['delete', 'Delete…']] },
    // A zone (OpenVibe.Zone, contracts 0.173.0): delete it and every object in it, for a project admin. The default zone
    // goes only with its environment, so it offers nothing.
    'zone.object-zone': { admins: true, actions: (x) => (['deleting', 'deleted'].includes(x.state) || /^default \(/.test(String(x.name || '')) ? [] : [['delete', 'Delete…']]) },
    default: { actions: (x) => [x.state === 'paused' ? ['resume', 'Resume'] : ['suspend', 'Suspend'], ['delete', 'Delete…']] },
};

// What a person may do to their own resources outside any project (ADR-048 amendment 2026-10-15), by kind: the
// authority's <service>.resource.control lists the same actions and checks that they are the owner.
const OWNED_ACTIONS = {
    'bot.robot': (x) => (x.state === 'estopped' ? [['resume', 'Resume']] : [['stop', 'Stop']]),
    'chat.room': () => [['archive', 'Archive…']],
    'openre.stream': (x) => (x.state === 'disabled' ? [['resume', 'Resume']] : [['suspend', 'Suspend']]),
    'community.paste': () => [['delete', 'Delete…']],
};
const OWNED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

const PRJ_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const APP_RE = /^app_[0-9A-HJKMNP-TV-Z]{26}$/;
const CRD_RE = /^crd_[0-9A-HJKMNP-TV-Z]{26}$/;
const USR_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const CAP_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){2,}$/;
const REL_RE = /^rel_[0-9A-HJKMNP-TV-Z]{26}$/;
const RESOURCES_PER_PAGE = 50;

/** A resource's state as a badge. States are each service's own words; the common ones get a colour. */
const STATE_KIND = {
    ready: 'ok', active: 'ok', published: 'ok', live: 'ok', enabled: 'ok', online: 'ok', open: 'ok',
    draft: 'warn', queued: 'warn', pending: 'warn', paused: 'warn', processing: 'warn', deprecated: 'warn', offline: 'warn',
    provisioning: 'warn', deleting: 'warn',
    // An AI batch's states (ai.batch, plan item 212): running while it works, then succeeded, failed or expired.
    running: 'warn', succeeded: 'ok', expired: 'bad',
    failed: 'bad', revoked: 'bad', deleted: 'bad', disabled: 'bad', archived: 'bad', suspended: 'bad',
};
const stateBadge = (s) => badge(s, STATE_KIND[s] || '');

const atLeast = (role, need) => Boolean(role) && RANK[role] >= RANK[need];

function createPortalRoutes(ctx) {
    const { config, docs, network, sso, releases, trust, playground, archiver, limits, actorLimits, log } = ctx;
    const modelCatalog = ctx.modelCatalog || require('../domain/model-catalog').createModelCatalog({ config, log });
    const r = asyncRouter();
    const B = (name) => actorLimits.budget(name);
    const form = express.urlencoded({ extended: false, limit: '96kb' });

    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });
    const csrf = (req) => csrfToken(config, req.viewer);

    function problemPage(req, res, problem, { title = 'Request failed', back = null } = {}) {
        page(req, res, {
            title,
            body: html`<h1>${title}</h1>${problemBox(problem, { title: problem.code && problem.code.startsWith('network.') ? 'OpenVibe.Network could not be reached' : `OpenVibe.Network answered ${problem.status}` })}
${back ? html`<p><a href="${back}">Back</a></p>` : ''}`,
        }, problem.status >= 400 && problem.status < 600 ? problem.status : 502);
    }

    /** Run a Network call as the viewer. → { ok, data } | { ok: false, problem } */
    async function net(req, res, fn) {
        try {
            return { ok: true, data: await sso.asViewer(req, res, fn) };
        } catch (err) {
            const p = network.problemOf(err);
            log.warn(`[Services] network ${p.status} ${p.code}${p.requestId ? ` (${p.requestId})` : ''}`);
            return { ok: false, problem: p };
        }
    }

    // Everything here needs a signed-in person with a canonical subject.
    r.use((req, res, next) => {
        if (req.viewer.kind !== 'user') {
            return page(req, res, {
                title: 'Sign in',
                body: html`<h1>Sign in to manage projects</h1><p>Projects and apps belong to your OpenVibe account and live in OpenVibe.Network.</p>
<p><a class="button" href="/auth/login?next=${encodeURIComponent(req.originalUrl)}">Sign in with OpenVibe</a></p>`,
            }, 401);
        }
        if (!req.viewer.subject) return page(req, res, { title: 'Account', body: html`<h1>Your account has no subject id yet</h1><p>Sign out and in again; Network assigns one on sign-in.</p>` }, 409);
        next();
    });
    // Per-actor limits (http/actor-limits.js), for the signed-in person: every page asks Network with their
    // token, so reads take the defaults; each write names its budget before its form is read.
    r.use(actorLimits.reads('services.portal.read'));
    // Every state change: same-origin and a valid form token.
    const guard = (req, res, next) => {
        if (!sameOrigin(config, req) || !checkCsrf(config, req.viewer, req.body && req.body.csrf)) {
            return page(req, res, { title: 'Form expired', body: html`<h1>This form has expired</h1><p>Go back, reload the page and try again.</p>` }, 403);
        }
        next();
    };
    const idParams = (req, res, next) => {
        const { project, app } = req.params;
        if ((project && !PRJ_RE.test(project)) || (app && !APP_RE.test(app))) return page(req, res, { title: 'Not found', body: html`<h1>Not found</h1>` }, 404);
        next();
    };

    // ── Projects ────────────────────────────────────────────
    async function projectsPage(req, res, { problem = null, status = 200 } = {}) {
        const got = await net(req, res, (t) => network.projects.list(t, { all: req.viewer.staff && req.query.all === '1' }));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Your projects' });
        const list = got.data.projects || [];
        page(req, res, {
            title: 'Your projects', crumbs: [{ label: 'Projects' }],
            body: html`<h1>Your projects</h1>${problem ? problemBox(problem, { title: `OpenVibe.Network answered ${problem.status}` }) : ''}
${table(['Project', 'Your role', 'Environments', 'Apps', 'Created'], list.map((p) => [
                html`<a href="/projects/${p.id}">${p.name}</a>${p.archived_at ? html` ${badge('archived', 'bad')}` : ''}`,
                p.role || (req.viewer.staff ? 'staff' : '—'), (p.environments || []).join(', '), p.counts ? p.counts.apps : '—', time(p.created_at),
            ]), { empty: 'You are not a member of any project yet.' })}
<p><a href="/projects/mine">Your resources</a> <span class="muted small">what you own outside any project: robots, chat rooms, streams, watches, Actor tasks, pastes</span></p>
<h2>Create a project</h2>
<form method="post" action="/projects" class="inline-form">${csrfField(csrf(req))}
<label>Name <input name="name" required maxlength="80"></label><button type="submit">Create</button></form>
<p class="muted small">New projects are sandbox-only. OpenVibe staff enable production and set which capabilities a project's apps may hold (its allowance).</p>`,
        }, status);
    }
    r.get('/', async (req, res) => await projectsPage(req, res));
    r.post('/', B('services.project.create'), form, guard, async (req, res) => {
        const got = await net(req, res, (t) => network.projects.create(t, { name: String(req.body.name || '') }));
        if (!got.ok) return await projectsPage(req, res, { problem: got.problem, status: got.problem.status });
        res.redirect(303, `/projects/${got.data.id}`);
    });

    /** Project + its role; renders the problem and returns null when Network refuses. */
    async function loadProject(req, res) {
        const got = await net(req, res, (t) => network.projects.get(t, req.params.project));
        if (!got.ok) { problemPage(req, res, got.problem, { title: 'Project', back: '/projects' }); return null; }
        return got.data;
    }

    // Yours: what the signed-in person owns outside any project. Only their own subject is ever asked for.
    r.get('/mine', async (req, res) => {
        await resourcesPage(req, res, {
            scope: { owner: req.viewer.subject }, base: '/projects/mine',
            title: 'Your resources', crumbs: [{ label: 'Projects', href: '/projects' }, { label: 'Your resources' }],
            heading: html`<h1>Your resources</h1>`,
            intro: 'What you own yourself, outside any project: your robots, chat rooms, streams, watches, Actor tasks, pastes, forum spaces and the rest. Each OpenVibe service answers for its own, read just now and merged here; the service that holds each one owns it.',
            empty: 'Nothing of yours outside a project yet. A robot you add on OpenVibe.Bot, a room you open on OpenVibe.Chat, a stream on OpenRe.Stream, a watch on OpenVibe.Watch or a paste on OpenVibe.Community appears here.',
            footer: html`Resources in a project are on that project's page: <a href="/projects">your projects</a>. Stop or resume a robot, archive a chat room, suspend or resume a stream and delete a paste here: the service that holds each one does it, after checking it is yours.`,
            ownerColumn: false,
            controls: { owned: true },
        });
    });

    // One control operation on your own resource (ADR-048 amendment 2026-10-15), through server/domain/control.js like
    // every other: the service that holds it checks you are its owner and decides. Archive and delete ask first.
    const OWNED_DONE = { stop: 'Stopped', resume: 'Resumed', suspend: 'Suspended', archive: 'Archived', delete: 'Deleted' };
    r.post('/mine/resources/control', B('services.resource.control'), form, guard, async (req, res) => {
        const back = '/projects/mine';
        const b = req.body || {};
        const action = String(b.action || '');
        const kind = String(b.kind || '');
        const id = String(b.id || '');
        const notDone = (detail, status = 422) => page(req, res, { title: 'Not done', body: html`<h1>Not done</h1><p>${detail}</p><p><a href="${back}">Back</a></p>` }, status);
        if (!OWNED_ACTIONS[kind] || !OWNED_ID_RE.test(id)) return notDone('That is not one of your resources that can be acted on here.');
        if (!OWNED_DONE[action]) return notDone('Stop, resume, suspend, archive or delete.');
        if ((action === 'delete' || action === 'archive') && b.confirm !== 'yes') {
            const what = action === 'delete' ? 'Delete' : 'Archive';
            return page(req, res, {
                title: `${what}?`, crumbs: [{ label: 'Projects', href: '/projects' }, { label: 'Your resources', href: back }, { label: what }],
                body: html`<h1>${what} this?</h1><p><code>${kind}</code> <code>${id}</code></p><p>${action === 'delete' ? 'The service that holds it deletes it. This cannot be undone here.' : 'The room leaves every listing and takes no new messages; its history stays.'}</p>
<form method="post" action="/projects/mine/resources/control" class="inline-form">${csrfField(csrf(req))}<input type="hidden" name="kind" value="${kind}"><input type="hidden" name="id" value="${id}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="confirm" value="yes"><button type="submit">${what} it</button></form> <a href="${back}">Cancel</a>`,
            });
        }
        const me = { type: 'user', id: req.viewer.subject };
        const request = { action, owned: { kind, id }, owner: me, on_behalf_of: me, idempotency_key: `portal-${crypto.randomBytes(12).toString('hex')}` };
        let result;
        try {
            const check = require('openvibe-contracts').resources.checkControlRequest(request);
            if (!check.valid) throw new ServiceError(400, 'control.bad_request', 'that is not one of your resources');
            result = await ctx.control.run(request, { kind: 'user', subject: req.viewer.subject });
        } catch (err) {
            if (!(err instanceof ServiceError)) throw err;
            return notDone(html`${err.detail || err.message} (<code>${err.code}</code>)`, err.status || 400);
        }
        if (result.state === 'done' || result.state === 'pending') {
            return res.redirect(303, `${back}?done=${encodeURIComponent(`${OWNED_DONE[action]}${result.state === 'pending' ? ' (the service finishes it shortly)' : ''}: ${kind} ${id}`)}`);
        }
        const why = result.problem ? `${result.problem.detail || result.problem.title || ''} (${result.problem.code || result.problem.status})` : result.state;
        return page(req, res, { title: 'Not done', body: html`<h1>The service did not do it</h1><p>${why}</p><p><a href="${back}">Back to your resources</a></p>` }, 200);
    });

    r.get('/:project', idParams, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        const [members, apps, quotas] = await Promise.all([
            net(req, res, (t) => network.projects.members(t, project.id)),
            net(req, res, (t) => network.projects.apps(t, project.id)),
            net(req, res, (t) => network.projects.quotas(t, project.id)),
        ]);
        const role = project.role;
        const archived = Boolean(project.archived_at);
        const c = csrf(req);
        const envs = project.environments || ['sandbox'];
        const assignable = role === 'owner' ? ['admin', 'developer', 'viewer'] : (role === 'admin' ? ['developer', 'viewer'] : []);
        page(req, res, {
            title: project.name, scripts: ['js/copy.js'], crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name }],
            body: html`<h1>${project.name}</h1>${req.query.done ? notice(String(req.query.done).slice(0, 80), 'ok') : ''}
${archived ? notice('This project is archived: every app in it is revoked.', 'bad') : ''}
<dl class="facts"><dt>State</dt><dd>${archived ? html`${badge('archived', 'bad')} since ${time(project.archived_at)}: every app in it is revoked` : 'Active'}</dd>
<dt>Your role</dt><dd>${role || (req.viewer.staff ? 'staff (not a member)' : '—')}</dd>
<dt>Environments</dt><dd>${envs.join(', ')}${project.environment_policy === 'sandbox' ? html` <span class="muted small">(production apps need staff to enable production for this project)</span>` : ''}</dd>
<dt>Allowance</dt><dd>${(project.allowance || []).length ? html`<ul class="plain">${project.allowance.map((id) => html`<li><a href="/docs/capabilities/${id}"><code>${id}</code></a></li>`)}</ul>` : html`<span class="muted">empty: staff decide which capabilities this project's apps may hold</span>`}</dd>
<dt>Created</dt><dd>${time(project.created_at)}</dd><dt>Project ID</dt><dd><span id="project-id">${code(project.id)}</span> <button type="button" class="copy" data-copy="#project-id" hidden>Copy</button></dd></dl>
<p><a href="/projects/${project.id}/resources">Resources</a> · <a href="/projects/${project.id}/secrets">Secrets</a>${atLeast(role, 'admin') || req.viewer.staff ? html` · <a href="/projects/${project.id}/usage">Usage, quotas and errors</a> · <a href="/projects/${project.id}/audit">Audit log</a>` : ''}</p>

<h2>Apps</h2>
${apps.ok ? table(['App', 'Environment', 'Type', 'Grants', 'Created'], (apps.data.apps || []).map((a) => [
                html`<a href="/projects/${project.id}/apps/${a.id}">${a.name}</a><br><span class="muted small">App ID</span> <span id="app-id-${a.id}">${code(a.id)}</span> <button type="button" class="copy" data-copy="#app-id-${a.id}" hidden>Copy</button>${a.revoked_at ? html` ${badge('revoked', 'bad')}` : ''}`,
                a.environment, a.client_type, (a.grants || []).length, time(a.created_at),
            ]), { empty: 'No apps yet.' }) : problemBox(apps.problem, { title: 'Apps could not be loaded' })}
${!archived && atLeast(role, 'developer') ? html`<h3>Add an app</h3>
<form method="post" action="/projects/${project.id}/apps" class="stack">${csrfField(c)}
<label>Name <input name="name" required maxlength="80"></label>
<label>Environment <select name="environment">${envs.map((e) => html`<option value="${e}"${e === 'production' && !atLeast(role, 'admin') ? raw(' disabled') : ''}>${e}${e === 'production' && !atLeast(role, 'admin') ? ' (admin+)' : ''}</option>`)}</select></label>
<label>Type <select name="type"><option value="confidential">confidential — has a client secret (server-side apps)</option><option value="public">public — no secret, authorization code + PKCE only</option></select></label>
<label>Redirect URIs (one per line; https, or http://localhost for sandbox apps) <textarea name="redirect_uris" rows="3" spellcheck="false" placeholder="${config.baseUrl}/oauth/test-callback"></textarea></label>
<button type="submit">Create app</button></form>` : ''}

<h2>Quotas</h2>
${quotas.ok ? html`${table(['Capability', 'Limit', 'Window', 'Unit', 'Enforcement'], (quotas.data.quotas || []).map((q) => [
                html`<a href="/docs/capabilities/${q.capability}"><code>${q.capability}</code></a>`, String(q.limit), q.window, q.unit,
                html`recorded limit — enforced by <code>${q.enforced_by || 'the owning service'}</code>`,
            ]), { empty: 'No quotas recorded for this project.' })}
<p class="muted small">${quotas.data.note ? `${String(quotas.data.note).replace(/[.\s]*$/, '')}. ` : ''}Services shows these limits; it does not enforce them.${atLeast(role, 'admin') || req.viewer.staff ? html` <a href="/projects/${project.id}/usage#quotas">What each window has used</a>.` : ' The owner and admins see what each window has used.'}</p>` : problemBox(quotas.problem, { title: 'Quotas could not be loaded' })}

<h2>Members</h2>
${members.ok ? table(['Member', 'Role', 'Added', ''], (members.data.members || []).map((m) => [
                html`${m.display_name || m.username || ''} ${m.username ? html`<span class="muted">@${m.username}</span>` : ''}<br><code class="small">${m.subject.id}</code>`,
                m.role, time(m.added_at),
                memberActions(project, role, m, c, req.viewer.subject, assignable),
            ])) : problemBox(members.problem, { title: 'Members could not be loaded' })}
${!archived && assignable.length ? html`<h3>Add a member</h3>
<form method="post" action="/projects/${project.id}/members" class="inline-form">${csrfField(c)}
<label>Username <input name="username" required maxlength="64"></label>
<label>Role <select name="role">${assignable.map((x) => html`<option>${x}</option>`)}</select></label><button type="submit">Add</button></form>` : ''}

<h2>Export</h2>
<p>Download this project's metadata as JSON: the project, members, apps with their credentials (ids and last four characters, never a secret) and grants, quotas${atLeast(role, 'admin') || req.viewer.staff ? ', the audit log' : ''} as OpenVibe.Network holds them, and Services' releases, manifests, trust tiers and playground runs.${atLeast(role, 'admin') || req.viewer.staff ? '' : ' The audit log needs the admin role and is left out.'}</p>
<p><a class="button" href="/projects/${project.id}/export" download>Download export (JSON)</a></p>
${atLeast(role, 'admin') ? html`<h3>Full archive</h3>
<p>Everything the project holds, as one zip: the metadata above with the audit log, its release manifests (its app and mod modules), its Media objects and namespaces, and the app events OpenVibe.Events still keeps, in both environments. Objects are listed with their download URLs (signed ones stay valid for ${Math.round(config.export.urlTtlS / 60)} minutes), not copied into the zip. At most ${config.export.maxObjects} objects and ${config.export.maxEvents} events per environment: the archive says when a part stops short, and if a service fails nothing is downloaded. <a href="/docs/export">What is in it</a>.</p>
<form method="post" action="/projects/${project.id}/export/archive" class="stack">${csrfField(c)}<button type="submit">Download full archive (zip)</button></form>` : html`<p class="muted small">The full archive (objects, events and modules too) is for the project's owner and admins.</p>`}
${role === 'owner' && !archived ? html`<h2>Archive</h2><form method="post" action="/projects/${project.id}/archive" class="stack">${csrfField(c)}
<label><input type="checkbox" name="confirm" value="1" required> Archiving cannot be undone and revokes every app in the project</label><button type="submit" class="danger">Archive project</button></form>` : ''}
${role === 'owner' || req.viewer.staff ? html`<h2>${archived ? 'Delete what Services keeps' : 'Delete'}</h2>
${archived
        ? html`<p>The project is archived already (every app and credential is revoked). Deleting removes what Services still keeps for it:</p>`
        : html`<p>Deleting archives the project in OpenVibe.Network (every app and credential is revoked; this cannot be undone) and removes Services' data for it:</p>`}
<ul><li>draft releases and their manifests are deleted;</li>
<li>published and deprecated releases are <strong>revoked</strong>, not erased, so people who installed them are told (the <a href="/policy/compatibility">compatibility policy</a>);</li>
<li>playground run logs are deleted.</li></ul>
<p class="muted small">OpenVibe.Network keeps the archived project record and its append-only audit log; it offers archiving, not erasure. Download the export first if you want a copy.</p>
<form method="post" action="/projects/${project.id}/delete" class="stack">${csrfField(c)}
<label><span>Type the project name, <strong>${project.name}</strong>, to confirm</span><input name="confirm_name" required autocomplete="off" spellcheck="false"></label>
<button type="submit" class="danger">${archived ? 'Delete Services\u2019 data' : 'Delete project'}</button></form>` : ''}`,
        });
    });

    function memberActions(project, role, m, c, me, assignable) {
        if (project.archived_at || m.role === 'owner') return '';
        const self = m.subject.id === me;
        const canChange = assignable.includes(m.role);
        return html`${canChange ? html`<form method="post" action="/projects/${project.id}/members/${m.subject.id}/role" class="inline-form">${csrfField(c)}
<select name="role" aria-label="Role">${assignable.map((x) => html`<option${x === m.role ? raw(' selected') : ''}>${x}</option>`)}</select><button type="submit">Change</button></form>` : ''}
${canChange || self ? html`<form method="post" action="/projects/${project.id}/members/${m.subject.id}/remove" class="inline-form">${csrfField(c)}<button type="submit">${self ? 'Leave' : 'Remove'}</button></form>` : ''}`;
    }

    const back = (req) => `/projects/${req.params.project}`;
    const after = (req, res, got, target, done) => {
        if (!got.ok) return problemPage(req, res, got.problem, { back: target });
        res.redirect(303, `${target}?done=${encodeURIComponent(done)}`);
    };

    r.post('/:project/members', idParams, B('services.project.manage'), form, guard, async (req, res) => {
        const username = String(req.body.username || '').trim().replace(/^@/, '');
        const got = await net(req, res, (t) => network.projects.addMember(t, req.params.project, { username, role: String(req.body.role || 'viewer') }));
        after(req, res, got, back(req), `Added ${username}`);
    });
    r.post('/:project/members/:subject/role', idParams, B('services.project.manage'), form, guard, async (req, res) => {
        if (!USR_RE.test(req.params.subject)) return problemPage(req, res, { status: 422, code: 'services.invalid', detail: 'not a member subject' }, { back: back(req) });
        const got = await net(req, res, (t) => network.projects.updateMember(t, req.params.project, req.params.subject, { role: String(req.body.role || '') }));
        after(req, res, got, back(req), 'Role changed');
    });
    r.post('/:project/members/:subject/remove', idParams, B('services.project.manage'), form, guard, async (req, res) => {
        if (!USR_RE.test(req.params.subject)) return problemPage(req, res, { status: 422, code: 'services.invalid', detail: 'not a member subject' }, { back: back(req) });
        const self = req.params.subject === req.viewer.subject;
        const got = await net(req, res, (t) => network.projects.removeMember(t, req.params.project, req.params.subject));
        if (got.ok && self) return res.redirect(303, '/projects');
        after(req, res, got, back(req), 'Member removed');
    });
    r.post('/:project/archive', idParams, B('services.project.manage'), form, guard, async (req, res) => {
        if (req.body.confirm !== '1') return problemPage(req, res, { status: 422, code: 'services.confirm', detail: 'tick the box to confirm' }, { back: back(req) });
        const got = await net(req, res, (t) => network.projects.archive(t, req.params.project));
        after(req, res, got, back(req), 'Project archived');
    });

    r.get('/:project/export', idParams, B('services.project.export'), async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        const got = await net(req, res, async (t) => await buildExport({
            network, token: t, project, includeAudit: atLeast(project.role, 'admin') || req.viewer.staff, releases, playground, trust,
            meta: { now: new Date().toISOString(), subject: req.viewer.subject, networkUrl: config.network.url, baseUrl: config.baseUrl },
        }));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Export', back: back(req) });
        res.set('Cache-Control', 'no-store');
        res.set('Content-Disposition', `attachment; filename="openvibe-project-${project.id}.json"`);
        res.type('application/json').send(`${JSON.stringify(got.data, null, 2)}\n`);
    });

    // The full archive (owner/admin; Network checks the role again when it mints the export tokens).
    // One at a time per project: it reads every object and event the project holds.
    const exporting = new Set();
    r.post('/:project/export/archive', idParams, B('services.project.export'), form, guard, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        if (!atLeast(project.role, 'admin')) return problemPage(req, res, { status: 403, code: 'project.forbidden', detail: 'only the project owner or an admin can download the full archive' }, { title: 'Export', back: back(req) });
        if (exporting.has(project.id)) return problemPage(req, res, { status: 429, code: 'services.export_running', detail: 'an archive of this project is being built; try again when it is done' }, { title: 'Export', back: back(req) });
        exporting.add(project.id);
        try {
            const meta = { now: new Date().toISOString(), subject: req.viewer.subject, networkUrl: config.network.url, baseUrl: config.baseUrl };
            const metadata = await net(req, res, async (t) => await buildExport({ network, token: t, project, includeAudit: true, releases, playground, trust, meta }));
            if (!metadata.ok) return problemPage(req, res, metadata.problem, { title: 'Export', back: back(req) });
            const mintToken = async (audience, env) => {
                const got = await net(req, res, (t) => network.projects.exportToken(t, project.id, { audience, env }));
                if (!got.ok) throw Object.assign(new Error('export token refused'), { networkProblem: got.problem });
                return got.data;
            };
            const out = await archiver.build({ project, metadata: metadata.data, mintToken, meta });
            log.info(`[Services] project ${project.id} archive exported by user:${req.viewer.subject}: ${out.summary.objects} objects, ${out.summary.events} events, ${out.summary.modules} modules, ${out.summary.bytes} bytes${out.summary.complete ? '' : ' (a limit was reached)'}`);
            res.set('Cache-Control', 'no-store');
            res.set('Content-Disposition', `attachment; filename="${out.filename}"`);
            res.type('application/zip').send(out.buffer);
        } catch (err) {
            if (err.networkProblem) return problemPage(req, res, err.networkProblem, { title: 'Export', back: back(req) });
            if (!(err instanceof ArchiveError)) throw err;
            log.warn(`[Services] project ${project.id} archive failed: ${err.message}`);
            page(req, res, {
                title: 'Export failed',
                body: html`<h1>Export failed</h1>${problemBox(err.problem, { title: 'The archive could not be built' })}
<p>Nothing was downloaded. Try again in a moment; the metadata export (JSON) does not depend on these services.</p><p><a href="${back(req)}">Back</a></p>`,
            }, err.problem.status);
        } finally {
            exporting.delete(project.id);
        }
    });

    r.post('/:project/delete', idParams, B('services.project.manage'), form, guard, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        if (project.role !== 'owner' && !req.viewer.staff) return problemPage(req, res, { status: 403, code: 'project.forbidden', detail: 'only the project owner can delete it' }, { back: back(req) });
        if (String(req.body.confirm_name || '').trim() !== project.name) return problemPage(req, res, { status: 422, code: 'services.confirm', detail: 'type the project name exactly to confirm' }, { back: back(req) });
        // Network first: if it refuses, nothing in Services changes.
        if (!project.archived_at) {
            const got = await net(req, res, (t) => network.projects.archive(t, project.id));
            if (!got.ok) return problemPage(req, res, got.problem, { title: 'Delete project', back: back(req) });
        }
        const actor = { kind: 'user', label: `user:${req.viewer.subject}`, subject: req.viewer.subject, role: project.role, staff: req.viewer.staff, traceparent: req.ov.traceparent };
        const retired = await releases.retireProject({ actor, projectId: project.id });
        const runs = await playground.deleteRunsForProject(project.id);
        log.info(`[Services] project ${project.id} deleted by ${actor.label}: archived in Network, ${retired.revoked.length} releases revoked, ${retired.deletedDrafts.length} drafts and ${runs} playground runs deleted`);
        res.redirect(303, `${back(req)}?done=${encodeURIComponent(`Deleted: ${retired.revoked.length} revoked, ${retired.deletedDrafts.length} drafts and ${runs} runs removed`)}`);
    });

    r.get('/:project/audit', idParams, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        const before = /^\d+$/.test(String(req.query.before || '')) ? req.query.before : undefined;
        const got = await net(req, res, (t) => network.projects.audit(t, project.id, { before }));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Audit log', back: back(req) });
        page(req, res, {
            title: `Audit · ${project.name}`, crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: back(req) }, { label: 'Audit' }],
            body: html`<h1>Audit log</h1><p class="muted">Append-only, kept by OpenVibe.Network. Credential ids and last four characters only; never a secret.</p>
${table(['When', 'Actor', 'Action', 'Target', 'Detail', 'Event'], (got.data.entries || []).map((e) => [
                time(e.at), code(e.actor), e.action, e.target ? code(e.target) : '', html`<code class="small">${JSON.stringify(e.detail || {})}</code>`, e.event_type || '',
            ]))}
${got.data.next_before ? html`<p><a href="/projects/${project.id}/audit?before=${got.data.next_before}">Older</a></p>` : ''}`,
        });
    });

    // ── Resources (ADR-048, plan T13): the merged index, as the API serves it ──
    /**
     * One page of the merged index for one scope: a project (any member; Network decided membership before this), or
     * the signed-in person's own resources (`owner`: the ones in no project, each authority filtering by its own owner
     * column, server/resources.js keeping the page to them).
     */
    async function resourcesPage(req, res, { scope, base, title, crumbs, heading, intro, empty, footer, ownerColumn, controls = null }) {
        const services = ctx.index.adapters.map((a) => a.authority.id).sort();
        const q = { service: req.query.service, kind: req.query.kind, cursor: req.query.cursor };
        let filter = { service: null, kind: null, cursor: null };
        let result = null, refused = null;
        try {
            filter = listQuery(q, config);
            result = await ctx.index.list({ ...filter, ...scope, limit: RESOURCES_PER_PAGE });
        } catch (err) {
            if (!(err instanceof ServiceError) || err.status !== 400) throw err;
            refused = err;
        }
        const link = (o) => {
            const p = new URLSearchParams();
            for (const [k, v] of Object.entries({ service: filter.service, kind: filter.kind, ...o })) if (v) p.set(k, v);
            const s = p.toString();
            return s ? `${base}?${s}` : base;
        };
        const me = req.viewer.subject;
        const ownerCell = (o) => {
            if (!o) return html`<span class="muted">—</span>`;
            if (o.type === 'user' && o.id === me) return 'you';
            return html`<code class="small">${o.id}</code>`;
        };
        // Control (ADR-048, plan T13 step 10): an admin or owner acts on what they own, at a service that takes control
        // requests (its manifest lists an active <id>.resource.control). The service decides; Services shows its answer.
        const controllable = new Set(ctx.index.adapters.filter((a) => a.authority.control).map((a) => a.authority.id));
        const c = controls ? csrf(req) : null;
        // The page is an admin's (controls); they act on what they own, and on anything of the project at a service that
        // lets a project's admins act (KIND_ACTIONS `admins`: what its apps made). The service decides either way.
        const none = html`<span class="muted">—</span>`;
        const actionsCell = (x) => {
            if (controls && controls.owned) {
                // Your own resources: only what you own, at a service that takes owned control requests.
                const offer = OWNED_ACTIONS[x.kind];
                if (!offer || x.ovrn || !controllable.has(x.service) || !(x.owner && x.owner.type === 'user' && x.owner.id === me)) return none;
                const act = ([action, label]) => html`<form method="post" action="/projects/mine/resources/control" class="inline-form">${csrfField(c)}<input type="hidden" name="kind" value="${x.kind}"><input type="hidden" name="id" value="${x.id}"><input type="hidden" name="action" value="${action}"><button type="submit">${label}</button></form>`;
                return html`${offer(x).map((o, i) => html`${i ? ' ' : ''}${act(o)}`)}`;
            }
            if (!controls || !x.ovrn || !controllable.has(x.service)) return none;
            const kind = KIND_ACTIONS[x.kind] || KIND_ACTIONS.default;
            const mine = !!(x.owner && x.owner.type === 'user' && x.owner.id === me);
            if (!mine && !kind.admins) return none;
            const offered = kind.actions(x);
            if (!offered.length) return none;
            const act = ([action, label]) => html`<form method="post" action="/projects/${controls.project.id}/resources/control" class="inline-form">${csrfField(c)}<input type="hidden" name="resource" value="${x.ovrn}"><input type="hidden" name="action" value="${action}"><button type="submit">${label}</button></form>`;
            return html`${offered.map((o, i) => html`${i ? ' ' : ''}${act(o)}`)}`;
        };
        // A resource's own page at its service (common.resource-summary@1 links.console), https only: its name links there.
        const consoleOf = (x) => { const u = x.links && x.links.console; return typeof u === 'string' && /^https:\/\/[A-Za-z0-9.-]+(\/|$)/.test(u) ? u : null; };
        const rows = result ? result.resources.map((x) => [
            html`${consoleOf(x) ? html`<a href="${consoleOf(x)}">${x.name || x.id}</a>` : (x.name || x.id)}<br><code class="small">${x.ovrn || x.id}</code>`,
            html`<a href="${link({ kind: x.kind, service: null })}"><code>${x.kind}</code></a>`,
            stateBadge(x.state),
            ...(ownerColumn ? [ownerCell(x.owner)] : []),
            time(x.created_at), time(x.updated_at),
            ...(controls ? [actionsCell(x)] : []),
        ]) : [];
        const partial = result ? result.partial : [];
        const filtered = Boolean(filter.service || filter.kind);
        page(req, res, {
            title, crumbs,
            body: html`${heading}
<p class="muted">${intro}</p>
<form method="get" action="${base}" class="inline-form">
<label>Service <select name="service"><option value="">every service</option>${services.map((s) => html`<option value="${s}"${s === filter.service ? raw(' selected') : ''}>${s}</option>`)}</select></label>
<label>Kind <input name="kind" value="${filter.kind || ''}" placeholder="media.object" maxlength="72" spellcheck="false"></label>
<button type="submit">Show</button>${filtered ? html` <a href="${base}">Clear</a>` : ''}</form>
${refused ? notice(html`That filter was refused: ${refused.detail || refused.message} (<code>${refused.code}</code>).`, 'bad') : ''}
${partial.length ? notice(html`Not on this page: ${partial.map((p, i) => html`${i ? ', ' : ''}<strong>${p.service}</strong> (<code>${p.code}</code>)`)} could not be read just now. Everything else is here; reload to try ${partial.length === 1 ? 'it' : 'them'} again.`, 'warn') : ''}
${req.query.done ? notice(String(req.query.done).slice(0, 200), 'ok') : ''}
${result ? table(['Resource', 'Kind', 'State', ...(ownerColumn ? ['Owner'] : []), 'Created', 'Updated', ...(controls ? ['Actions'] : [])], rows, {
                empty: filtered ? 'No resources match this filter.' : empty,
            }) : ''}
${result && (filter.cursor || result.next_cursor) ? html`<p>${filter.cursor ? html`<a href="${link({})}">First page</a>` : ''}${filter.cursor && result.next_cursor ? ' · ' : ''}${result.next_cursor ? html`<a href="${link({ cursor: result.next_cursor })}">Next page</a>` : ''}</p>` : ''}
<p class="muted small">${footer}</p>`,
        }, refused ? 400 : 200);
    }

    r.get('/:project/resources', idParams, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        await resourcesPage(req, res, {
            scope: { project: project.id }, base: `/projects/${project.id}/resources`,
            title: `Resources · ${project.name}`, crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: back(req) }, { label: 'Resources' }],
            heading: html`<h1>Resources <small>${project.name}</small></h1>`,
            intro: 'Each OpenVibe service answers for its own resources in this project, read just now and merged here. Services shows them; the service that holds each one owns it.',
            empty: 'No resources in this project yet. Releases, Media objects, event subscriptions and the other things apps in this project create appear here.',
            footer: html`What you own outside any project (robots, chat rooms, streams) is on <a href="/projects/mine">your resources</a>. Apps read this list with <a href="/docs/capabilities/services.resource.read"><code>services.resource.read</code></a>: <code>GET /api/v1/resources?project=${project.id}</code>. Suspend, resume and delete go to the service that holds the resource (<a href="/docs/capabilities/services.resource.control"><code>services.resource.control</code></a>), for what you own here as an admin or owner.`,
            ownerColumn: true,
            controls: atLeast(project.role, 'admin') ? { project } : null,
        });
    });

    // One control operation from the console (ADR-048): the person's own request, made through server/domain/control.js
    // exactly as POST /api/v1/resources/control makes it (idempotency, the sensitive-action gate, the log and audit).
    // Delete asks first. The service that holds the resource decides; its answer is shown as it is.
    const CONSOLE_ACTIONS = { suspend: 'Suspended', resume: 'Resumed', stop: 'Stopped', delete: 'Deleted' };
    r.post('/:project/resources/control', idParams, B('services.resource.control'), form, guard, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        const back = `/projects/${project.id}/resources`;
        if (!atLeast(project.role, 'admin')) return page(req, res, { title: 'Not allowed', body: html`<h1>Not allowed</h1><p>Only an admin or owner of this project acts on its resources here.</p><p><a href="${back}">Back</a></p>` }, 403);
        const b = req.body || {};
        const action = String(b.action || '');
        const resource = String(b.resource || '').slice(0, 300);
        if (!CONSOLE_ACTIONS[action]) return page(req, res, { title: 'Not done', body: html`<h1>Not done</h1><p>Suspend, resume, stop or delete.</p><p><a href="${back}">Back</a></p>` }, 422);
        if (action === 'delete' && b.confirm !== 'yes') {
            return page(req, res, {
                title: 'Delete?', crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: back }, { label: 'Delete' }],
                body: html`<h1>Delete this resource?</h1><p><code>${resource}</code></p><p>The service that holds it deletes it. This cannot be undone here.</p>
<form method="post" action="/projects/${project.id}/resources/control" class="inline-form">${csrfField(csrf(req))}<input type="hidden" name="resource" value="${resource}"><input type="hidden" name="action" value="delete"><input type="hidden" name="confirm" value="yes"><button type="submit">Delete it</button></form> <a href="${back}">Cancel</a>`,
            });
        }
        const request = { action, resource, project_id: project.id, idempotency_key: `portal-${crypto.randomBytes(12).toString('hex')}` };
        let result;
        try {
            const check = require('openvibe-contracts').resources.checkControlRequest(request);
            if (!check.valid) throw new ServiceError(400, 'control.bad_request', 'that is not a resource of this project');
            result = await ctx.control.run(request, { kind: 'user', subject: req.viewer.subject });
        } catch (err) {
            if (!(err instanceof ServiceError)) throw err;
            return page(req, res, { title: 'Not done', body: html`<h1>Not done</h1><p>${err.detail || err.message} (<code>${err.code}</code>)</p><p><a href="${back}">Back</a></p>` }, err.status || 400);
        }
        if (result.state === 'done' || result.state === 'pending') {
            return res.redirect(303, `${back}?done=${encodeURIComponent(`${CONSOLE_ACTIONS[action]}${result.state === 'pending' ? ' (the service finishes it shortly)' : ''}: ${resource}`)}`);
        }
        const why = result.confirmation_required ? `It needs its owner's approval first (${result.confirmation_required.reason}).`
            : result.problem ? `${result.problem.detail || result.problem.title || ''} (${result.problem.code || result.problem.status})` : result.state;
        return page(req, res, { title: 'Not done', body: html`<h1>The service did not do it</h1><p>${why}</p><p><a href="${back}">Back to the resources</a></p>` }, 200);
    });

    // ── Usage (WS-N task 4): Network's per-day numbers from the services' rollups ──
    r.get('/:project/usage', idParams, async (req, res) => {
        const project = await loadProject(req, res);
        if (!project) return;
        const crumbs = [{ label: 'Projects', href: '/projects' }, { label: project.name, href: back(req) }, { label: 'Usage' }];
        if (!atLeast(project.role, 'admin') && !req.viewer.staff) {
            return page(req, res, { title: `Usage · ${project.name}`, crumbs, body: html`<h1>Usage</h1><p>A project's usage and errors are for its owner and admins.</p><p><a href="${back(req)}">Back to the project</a></p>` }, 403);
        }
        const query = usageQuery(req.query);
        const got = await net(req, res, (t) => network.projects.usage(t, project.id, query));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Usage', back: back(req) });
        // The published limits of the services this project used (cached by the reader).
        const used = new Set((got.data.totals || []).map((t) => t.service));
        const answers = limits ? await Promise.all(limits.sources.filter((src) => used.has(src.service)).map(async (src) => ({ src, ...(await limits.read(src)) }))) : [];
        page(req, res, { title: `Usage · ${project.name}`, crumbs, body: usageBody({ project, usage: got.data, limits: answers, query }) });
    });

    // ── Secrets (ADR-056) ───────────────────────────────────
    // Network keeps them; a value passes through this process once, on its way to Network, and is never shown, stored
    // or logged here. Members and staff see metadata; admins and owners set, delete and grant.
    const SECRET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
    const SECRET_ENVS = ['sandbox', 'production'];
    const SERVICE_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
    const secretPath = (req) => `/projects/${req.params.project}/secrets`;
    const secretParams = (req, res, next) => {
        const { env, name, service } = req.params;
        if ((env && !SECRET_ENVS.includes(env)) || (name && !SECRET_NAME_RE.test(name)) || (service && !SERVICE_ID_RE.test(service))) return page(req, res, { title: 'Not found', body: html`<h1>Not found</h1>` }, 404);
        next();
    };
    r.get('/:project/secrets', idParams, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const project = await loadProject(req, res);
        if (!project) return;
        const got = await net(req, res, (t) => network.projects.secrets(t, project.id));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Secrets', back: back(req) });
        const list = got.data.secrets || [];
        const admin = atLeast(project.role, 'admin') && !project.archived_at;
        const envs = (project.environments || ['sandbox']).filter((e) => SECRET_ENVS.includes(e));
        const c = csrf(req);
        const grantCell = (s) => (s.grants.length ? html`<ul class="plain">${s.grants.map((g) => html`<li><code>${g.service}</code> ${g.purposes.join(' + ')}${g.origins.length ? html` <span class="muted small">to ${g.origins.join(', ')}</span>` : ''}<br><span class="muted small">${g.last_used_at ? html`last used ${time(g.last_used_at)}` : 'not used yet'}</span>${admin ? html` <form method="post" action="${secretPath(req)}/${s.environment}/${s.name}/grants/${g.service}/revoke" class="inline-form">${csrfField(c)}<button type="submit" class="small">Revoke</button></form>` : ''}</li>`)}</ul>` : html`<span class="muted">no service may use it</span>`);
        const rows = list.map((s) => [
            html`<code>${s.name}</code><br><span class="muted small">${s.environment}</span>`,
            html`v${String(s.version)}<br><span class="muted small">fingerprint <code>${s.fingerprint}</code></span>`,
            html`${time(s.updated_at)}<br><span class="muted small">${s.updated_by}</span>`,
            grantCell(s),
            admin ? html`<details><summary>Grant a service</summary><form method="post" action="${secretPath(req)}/${s.environment}/${s.name}/grants" class="stack">${csrfField(c)}
<label>Service <input name="service" required pattern="[a-z][a-z0-9-]{1,39}" placeholder="actor" maxlength="40"></label>
<fieldset><legend>It may</legend><label><input type="checkbox" name="purpose_sign" value="1" checked> sign with it (the value never leaves Network)</label>
<label><input type="checkbox" name="purpose_reveal" value="1"> receive it, to send to these origins only</label></fieldset>
<label>Origins (reveal; one https origin a line) <textarea name="origins" rows="2" placeholder="https://api.example.com"></textarea></label>
<button type="submit">Grant</button></form>
<form method="post" action="${secretPath(req)}/${s.environment}/${s.name}/delete" class="inline-form">${csrfField(c)}<label><input type="checkbox" name="confirm" value="yes" required> delete ${s.name}</label> <button type="submit" class="danger">Delete</button></form></details>` : '',
        ]);
        page(req, res, {
            title: `Secrets · ${project.name}`,
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: back(req) }, { label: 'Secrets' }],
            body: html`<h1>Secrets</h1>${req.query.done ? notice(String(req.query.done).slice(0, 80), 'ok') : ''}
<p class="lede">Values your project's services use by name: a webhook signing key, a token for your own API. OpenVibe.Network keeps them encrypted. Once set, a value is never shown again, here or anywhere; a service uses it only when you grant it, to sign with it or to send it to the origins you list.</p>
${table(admin ? ['Name', 'Version', 'Set', 'Who may use it', ''] : ['Name', 'Version', 'Set', 'Who may use it'], rows, { empty: 'No secrets yet.' })}
${admin ? html`<h2>Set a secret</h2>
<form method="post" action="${secretPath(req)}" class="stack" autocomplete="off">${csrfField(c)}
<label>Environment <select name="environment">${envs.map((e) => html`<option value="${e}">${e}</option>`)}</select></label>
<label>Name <input name="name" required pattern="[a-z][a-z0-9_\-]{0,63}" maxlength="64" placeholder="webhook-signing"></label>
<label>Value <textarea name="value" required rows="3" maxlength="8192" spellcheck="false" autocomplete="off"></textarea></label>
<p class="muted small">Setting a name again replaces its value and adds one to its version; its grants stay. The fingerprint tells two values apart without showing either.</p>
<button type="submit">Save</button></form>` : html`<p class="muted small">Admins and owners set secrets and decide which services may use them.</p>`}
<p><a href="/docs/adr/ADR-056">How project secrets work</a> · <a href="${back(req)}">Back to the project</a></p>`,
        });
    });
    r.post('/:project/secrets', idParams, B('services.secret.manage'), form, guard, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const b = req.body || {};
        const env = String(b.environment || '');
        const name = String(b.name || '');
        if (!SECRET_ENVS.includes(env) || !SECRET_NAME_RE.test(name) || typeof b.value !== 'string' || !b.value) {
            return page(req, res, { title: 'Not saved', body: html`<h1>Not saved</h1><p>Choose an environment, a name of lowercase letters, digits, _ or - (starting with a letter) and a value.</p><p><a href="${secretPath(req)}">Back</a></p>` }, 422);
        }
        const got = await net(req, res, (t) => network.projects.putSecret(t, req.params.project, env, name, b.value));
        b.value = undefined;
        after(req, res, got, secretPath(req), `${name} saved (version ${got.ok ? got.data.version : ''})`);
    });
    r.post('/:project/secrets/:env/:name/delete', idParams, secretParams, B('services.secret.manage'), form, guard, async (req, res) => {
        if ((req.body || {}).confirm !== 'yes') return page(req, res, { title: 'Not deleted', body: html`<h1>Not deleted</h1><p>Tick the box to confirm.</p><p><a href="${secretPath(req)}">Back</a></p>` }, 422);
        const got = await net(req, res, (t) => network.projects.deleteSecret(t, req.params.project, req.params.env, req.params.name));
        after(req, res, got, secretPath(req), `${req.params.name} deleted`);
    });
    r.post('/:project/secrets/:env/:name/grants', idParams, secretParams, B('services.secret.manage'), form, guard, async (req, res) => {
        const b = req.body || {};
        const service = String(b.service || '').trim();
        const purposes = [b.purpose_sign ? 'sign' : null, b.purpose_reveal ? 'reveal' : null].filter(Boolean);
        const origins = String(b.origins || '').split(/\s+/).map((s) => s.trim()).filter(Boolean).slice(0, 10);
        if (!SERVICE_ID_RE.test(service) || !purposes.length) return page(req, res, { title: 'Not granted', body: html`<h1>Not granted</h1><p>Name a service (its id, such as actor) and what it may do.</p><p><a href="${secretPath(req)}">Back</a></p>` }, 422);
        const got = await net(req, res, (t) => network.projects.putSecretGrant(t, req.params.project, req.params.env, req.params.name, service, { purposes, origins: purposes.includes('reveal') ? origins : [] }));
        after(req, res, got, secretPath(req), `${service} may ${purposes.join(' and ')} with ${req.params.name}`);
    });
    r.post('/:project/secrets/:env/:name/grants/:service/revoke', idParams, secretParams, B('services.secret.manage'), form, guard, async (req, res) => {
        const got = await net(req, res, (t) => network.projects.deleteSecretGrant(t, req.params.project, req.params.env, req.params.name, req.params.service));
        after(req, res, got, secretPath(req), `${req.params.service} may no longer use ${req.params.name}`);
    });

    // ── Apps ────────────────────────────────────────────────
    const redirectList = (text) => String(text || '').split(/\s+/).map((s) => s.trim()).filter(Boolean).slice(0, 11);

    /** The one page a client secret ever appears on. */
    function secretPage(req, res, { project, app, credential, rotated = false, previous = [] }) {
        res.set('Cache-Control', 'no-store');
        res.set('Pragma', 'no-cache');
        page(req, res, {
            title: 'Copy your client secret', scripts: ['js/copy.js'],
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project, href: `/projects/${project}` }, { label: app.name || app.id }],
            body: html`<h1>${rotated ? 'New client secret' : `${app.name} is ready`}</h1>
<div class="secret-box">
<label>client_id <input readonly value="${app.id}" id="client-id" autocomplete="off" spellcheck="false"></label>
<label>client_secret <input readonly value="${credential.client_secret}" id="client-secret" class="secret" autocomplete="off" spellcheck="false"></label>
<button type="button" class="copy" data-copy="#client-secret" hidden>Copy secret</button>
</div>
<div class="notice warn"><strong>You won't see this secret again.</strong> Copy it into your server's secret store now. Services does not keep it and OpenVibe.Network stores only a hash (credential <code>${credential.id}</code>, ending <code>…${credential.hint}</code>). If you lose it, rotate the credential. Never put it in a browser or a repository.</div>
${rotated && previous.length ? html`<p>The previous secret${previous.length > 1 ? 's stay' : ' stays'} valid until ${previous.map((p) => html`${time(p.expires_at)} `)} so you can deploy the new one first.</p>` : ''}
<h2>Use it</h2>
<pre tabindex="0"><code>const sdk = require('openvibe-sdk');
const client = sdk.createClient({
    tokenProvider: sdk.auth.createServiceTokenClient({ clientId: '${app.id}', clientSecret: process.env.OV_CLIENT_SECRET }),
});</code></pre>
<p><a class="button" href="/projects/${project}/apps/${app.id}">I have stored it — continue</a></p>`,
        });
    }

    r.post('/:project/apps', idParams, B('services.app.create'), form, guard, async (req, res) => {
        const body = {
            name: String(req.body.name || ''), environment: String(req.body.environment || 'sandbox'),
            type: String(req.body.type || 'confidential'), redirect_uris: redirectList(req.body.redirect_uris),
        };
        const got = await net(req, res, (t) => network.projects.createApp(t, req.params.project, body));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Create app', back: back(req) });
        const app = got.data;
        if (app.credential && app.credential.client_secret) return secretPage(req, res, { project: req.params.project, app, credential: app.credential });
        res.redirect(303, `/projects/${req.params.project}/apps/${app.id}?done=${encodeURIComponent('App created (public: no secret)')}`);
    });

    /** Capabilities the scope editor may offer: grantable to apps, per the pinned catalog AND Network. */
    function offered(catalog, project) {
        const allowance = new Set(project.allowance || []);
        return ((catalog && catalog.capabilities) || []).filter((c) => {
            if (!c || typeof c.id !== 'string' || !CAP_RE.test(c.id)) return false;
            const pinned = docs.capability(c.id);
            if (pinned && !pinned.grantable) return false;      // never offer what the contracts say is not grantable
            const vis = pinned ? pinned.visibility : c.visibility;
            if (vis === 'public') return true;
            if (vis === 'partner') return allowance.has(c.id);  // partner: only when staff put it in this allowance
            return false;
        }).map((c) => {
            const pinned = docs.capability(c.id);
            return {
                id: c.id, owner: c.owner || (pinned && pinned.owner), audience: c.audience || `openvibe.${c.owner}`,
                visibility: pinned ? pinned.visibility : c.visibility, description: c.description || (pinned && pinned.description) || '',
                inAllowance: allowance.has(c.id),
            };
        });
    }

    async function loadApp(req, res) {
        const [project, app] = await Promise.all([
            net(req, res, (t) => network.projects.get(t, req.params.project)),
            net(req, res, (t) => network.projects.app(t, req.params.project, req.params.app)),
        ]);
        if (!project.ok) { problemPage(req, res, project.problem, { title: 'Project', back: '/projects' }); return null; }
        if (!app.ok) { problemPage(req, res, app.problem, { title: 'App', back: back(req) }); return null; }
        return { project: project.data, app: app.data };
    }

    r.get('/:project/apps/:app', idParams, async (req, res) => {
        const loaded = await loadApp(req, res);
        if (!loaded) return;
        const { project, app } = loaded;
        const [creds, grants, catalog] = await Promise.all([
            net(req, res, (t) => network.projects.credentials(t, project.id, app.id)),
            net(req, res, (t) => network.projects.grants(t, project.id, app.id)),
            net(req, res, (t) => network.projects.catalog(t)),
        ]);
        const role = project.role;
        const manage = atLeast(role, app.environment === 'production' ? 'admin' : 'developer') && !app.revoked_at && !project.archived_at;
        const decide = atLeast(role, 'admin') && !app.revoked_at;
        const c = csrf(req);
        const base = `/projects/${project.id}/apps/${app.id}`;
        const grantRows = grants.ok ? (grants.data.grants || []) : [];
        const byCap = new Map(grantRows.map((g) => [g.capability, g]));
        const offer = catalog.ok ? offered(catalog.data, project) : [];
        const t = await trust.get(app.id);
        const rels = await releases.listForApp(app.id, { includeDrafts: true });
        page(req, res, {
            title: app.name, scripts: ['js/copy.js'],
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: `/projects/${project.id}` }, { label: app.name }],
            body: html`<h1>${app.name} ${app.revoked_at ? badge('revoked', 'bad') : badge(app.environment, app.environment === 'production' ? 'warn' : '')}</h1>
${req.query.done ? notice(String(req.query.done).slice(0, 120), 'ok') : ''}
<dl class="facts"><dt>client_id</dt><dd>${code(app.client_id)}</dd><dt>Subject</dt><dd>${code(`app:${app.id}`)}</dd>
<dt>Type</dt><dd>${app.client_type}</dd><dt>Environment</dt><dd>${app.environment}</dd><dt>Trust tier</dt><dd>${t.tier} <span class="muted small">(metadata only; never grants anything)</span></dd>
<dt>Created</dt><dd>${time(app.created_at)}</dd>${app.revoked_at ? html`<dt>Revoked</dt><dd>${time(app.revoked_at)}</dd>` : ''}</dl>

<h2>Redirect URIs</h2>
${manage ? html`<form method="post" action="${base}/redirects" class="stack">${csrfField(c)}
<textarea name="redirect_uris" rows="3" spellcheck="false">${(app.redirect_uris || []).join('\n')}</textarea>
<p class="muted small">Exact match. https only (http://localhost, 127.0.0.1 and [::1] for sandbox apps). At most 10. To try sign-in before your callback exists, add <code>${config.baseUrl}/oauth/test-callback</code> (<a href="/oauth?client_id=${app.id}">helper</a>).</p>
<button type="submit">Save redirect URIs</button></form>` : table(['URI'], (app.redirect_uris || []).map((u) => [code(u)]), { empty: 'None.' })}

<h2>Credentials</h2>
${app.client_type === 'public' ? html`<p>Public apps have no secret: they use authorization code + PKCE only.</p>` : (creds.ok ? html`
${table(['Credential', 'Ends with', 'State', 'Created', 'Expires', 'Last used', ''], (creds.data.credentials || []).map((cr) => [
                code(cr.id), code(`…${cr.hint}`), badge(cr.state, cr.state === 'active' ? 'ok' : (cr.state === 'revoked' || cr.state === 'expired' ? 'bad' : 'warn')),
                time(cr.created_at), time(cr.expires_at), time(cr.last_used_at),
                manage && (cr.state === 'active' || cr.state === 'expiring') ? html`<form method="post" action="${base}/credentials/${cr.id}/revoke" class="inline-form">${csrfField(c)}<button type="submit" class="danger">Revoke now</button></form>` : '',
            ]), { empty: 'No credentials.' })}
<p class="muted small">Only the last four characters are ever shown: the secret itself was displayed once when it was made. A revoked secret stops working at once; tokens already issued with it end within 5 minutes.</p>
${manage ? html`<form method="post" action="${base}/credentials/rotate" class="inline-form">${csrfField(c)}
<label>Keep the previous secret valid for <select name="overlap_seconds"><option value="0">0 (stop at once)</option><option value="3600">1 hour</option><option value="86400" selected>24 hours</option><option value="604800">7 days</option></select></label>
<button type="submit">Rotate secret</button></form>` : ''}` : problemBox(creds.problem, { title: 'Credentials could not be loaded' }))}

<h2>Grants</h2>
${grants.ok ? table(['Capability', 'Audience', 'Status', 'Requested', 'Decided', ''], grantRows.map((g) => [
                html`<a href="/docs/capabilities/${g.capability}"><code>${g.capability}</code></a>`, code(g.audience), badge(g.status, g.status === 'approved' ? 'ok' : (g.status === 'requested' ? 'warn' : 'bad')),
                time(g.requested_at), time(g.decided_at),
                decide ? grantActions(base, g, c, project) : '',
            ]), { empty: 'No grants yet: this app can call nothing.' }) : problemBox(grants.problem, { title: 'Grants could not be loaded' })}

<h3 id="request">Request a capability</h3>
${catalog.ok ? html`<p class="muted small">Only capabilities apps can be granted are offered: active and <code>public</code>, or <code>partner</code> when staff put one in this project's allowance. A request outside the allowance waits until staff add it; owners and admins get requests inside it approved at once.</p>
${table(['Capability', 'Owner', 'Visibility', 'Description', 'Allowance', ''], offer.map((o) => {
                const g = byCap.get(o.id);
                return [
                    html`<a href="/docs/capabilities/${o.id}"><code>${o.id}</code></a>`, html`${o.owner}<br><code class="small">${o.audience}</code>`, o.visibility, o.description,
                    o.inAllowance ? badge('in allowance', 'ok') : badge('outside allowance'),
                    g && (g.status === 'approved' || g.status === 'requested') ? g.status
                        : (atLeast(role, 'developer') && !app.revoked_at ? html`<form method="post" action="${base}/grants" class="inline-form">${csrfField(c)}<input type="hidden" name="capability" value="${o.id}"><button type="submit">Request</button></form>` : ''),
                ];
            }), { cls: 'scope-editor', empty: 'Network offers no grantable capabilities.' })}` : problemBox(catalog.problem, { title: 'The capability catalog could not be loaded' })}

<h2>Playground</h2>
<p><a href="${base}/playground">Try calls with this app's own credentials</a> — it can do only what this app is granted.</p>

<h2>Releases</h2>
${table(['Version', 'Kind', 'Status', 'Created', 'Published'], rels.map((x) => [html`<a href="/releases/${x.id}">${x.version}</a>`, x.kind, statusBadge(x.status), time(x.created_at), time(x.published_at)]), { empty: 'No releases yet.' })}
${manage ? html`<p><a class="button" href="${base}/releases/new">New release</a> <a href="/apps/${app.id}">Public page</a></p>` : html`<p><a href="/apps/${app.id}">Public page</a></p>`}

${manage ? html`<h2>Revoke this app</h2><form method="post" action="${base}/revoke" class="stack">${csrfField(c)}
<label><input type="checkbox" name="confirm" value="1" required> Revoking stops every credential and pending code at once and cannot be undone</label>
<button type="submit" class="danger">Revoke app</button></form>` : ''}`,
        });
    });

    function grantActions(base, g, c, project) {
        const f = (action, label, cls = '') => html`<form method="post" action="${base}/grants/${g.capability}/${action}" class="inline-form">${csrfField(c)}<button type="submit" class="${cls}">${label}</button></form>`;
        if (g.status === 'requested') {
            const inside = (project.allowance || []).includes(g.capability);
            return html`${inside ? f('approve', 'Approve') : html`<span class="muted small">outside the allowance</span> `}${f('deny', 'Deny')}`;
        }
        if (g.status === 'approved') return f('revoke', 'Revoke', 'danger');
        return '';
    }

    const appBase = (req) => `/projects/${req.params.project}/apps/${req.params.app}`;
    r.post('/:project/apps/:app/redirects', idParams, B('services.app.manage'), form, guard, async (req, res) => {
        const got = await net(req, res, (t) => network.projects.updateApp(t, req.params.project, req.params.app, { redirect_uris: redirectList(req.body.redirect_uris) }));
        after(req, res, got, appBase(req), 'Redirect URIs saved');
    });
    r.post('/:project/apps/:app/revoke', idParams, B('services.app.manage'), form, guard, async (req, res) => {
        if (req.body.confirm !== '1') return problemPage(req, res, { status: 422, code: 'services.confirm', detail: 'tick the box to confirm' }, { back: appBase(req) });
        const got = await net(req, res, (t) => network.projects.revokeApp(t, req.params.project, req.params.app));
        after(req, res, got, appBase(req), 'App revoked');
    });
    r.post('/:project/apps/:app/credentials/rotate', idParams, B('services.app.credential'), form, guard, async (req, res) => {
        const n = Number(req.body.overlap_seconds);
        const body = Number.isInteger(n) && n >= 0 && n <= 604800 ? { overlap_seconds: n } : {};
        const got = await net(req, res, (t) => network.projects.rotate(t, req.params.project, req.params.app, body));
        if (!got.ok) return problemPage(req, res, got.problem, { title: 'Rotate secret', back: appBase(req) });
        const appInfo = await net(req, res, (t) => network.projects.app(t, req.params.project, req.params.app));
        secretPage(req, res, {
            project: req.params.project, app: appInfo.ok ? appInfo.data : { id: req.params.app, name: req.params.app },
            credential: got.data.credential, rotated: true, previous: got.data.previous || [],
        });
    });
    r.post('/:project/apps/:app/credentials/:credential/revoke', idParams, B('services.app.credential'), form, guard, async (req, res) => {
        if (!CRD_RE.test(req.params.credential)) return problemPage(req, res, { status: 404, code: 'credential.not_found', detail: 'no such credential' }, { back: appBase(req) });
        const got = await net(req, res, (t) => network.projects.revokeCredential(t, req.params.project, req.params.app, req.params.credential));
        after(req, res, got, appBase(req), 'Credential revoked');
    });

    r.post('/:project/apps/:app/grants', idParams, B('services.app.manage'), form, guard, async (req, res) => {
        const capability = String(req.body.capability || '');
        // Re-derive what the scope editor offers and refuse anything else before Network sees it.
        const [project, catalog] = await Promise.all([
            net(req, res, (t) => network.projects.get(t, req.params.project)),
            net(req, res, (t) => network.projects.catalog(t)),
        ]);
        if (!project.ok) return problemPage(req, res, project.problem, { back: appBase(req) });
        if (!catalog.ok) return problemPage(req, res, catalog.problem, { back: appBase(req) });
        if (!offered(catalog.data, project.data).some((o) => o.id === capability)) {
            return problemPage(req, res, { status: 422, code: 'services.not_grantable', detail: `${capability.slice(0, 80) || 'that'} is not a capability apps can be granted (only public ones, or partner ones in this project's allowance)` }, { title: 'Request a capability', back: appBase(req) });
        }
        const got = await net(req, res, (t) => network.projects.requestGrant(t, req.params.project, req.params.app, capability));
        after(req, res, got, appBase(req), got.ok ? `${capability}: ${got.data.status}` : '');
    });
    for (const [action, decision] of [['approve', 'approved'], ['deny', 'denied'], ['revoke', 'revoked']]) {
        r.post(`/:project/apps/:app/grants/:capability/${action}`, idParams, B('services.app.manage'), form, guard, async (req, res) => {
            if (!CAP_RE.test(req.params.capability)) return problemPage(req, res, { status: 404, code: 'grant.not_found', detail: 'no such grant' }, { back: appBase(req) });
            const got = await net(req, res, (t) => network.projects.decideGrant(t, req.params.project, req.params.app, req.params.capability, decision));
            after(req, res, got, appBase(req), `${req.params.capability}: ${decision}`);
        });
    }

    // ── Playgrounds ─────────────────────────────────────────
    async function playgroundPage(req, res, { result = null, kind = null, values = {}, status = 200 } = {}) {
        const loaded = await loadApp(req, res);
        if (!loaded) return;
        const { project, app } = loaded;
        const base = `/projects/${project.id}/apps/${app.id}`;
        const c = csrf(req);
        const events = playground.precheck(app, 'events');
        const media = playground.precheck(app, 'media');
        // The AI playground (AI Exchange P8, SERVICES_AI_PLAYGROUND): models from OpenVibe AI's catalog when it is the
        // source; until then only the dynamic name that runs today.
        const ai = config.playground.ai ? playground.precheck(app, 'ai') : null;
        let aiModels = [{ id: 'openvibe', name: 'Auto (OpenVibe picks)' }];
        if (ai && modelCatalog.source === 'ai') {
            const cat = await modelCatalog.list().catch(() => ({ models: [], aliases: [] }));
            aiModels = [...cat.aliases, ...cat.models.filter((m) => m.availability === 'available')].map((m) => ({ id: m.id, name: m.name, variant: m.variant }));
        }
        const credFields = html`<fieldset><legend>The app's credential (used for this request only, never stored)</legend>
<label><input type="radio" name="credential_type" value="client_secret" checked> client secret — Services asks Network for a 5-minute token with it</label>
<label><input type="radio" name="credential_type" value="access_token"> access token you minted for this app</label>
<input type="password" name="credential" value="" autocomplete="off" required aria-label="Credential"></fieldset>`;
        const pre = (p) => (p.ok ? '' : html`<div class="notice ${p.stage === 'grant' ? 'warn' : 'bad'}"><strong>Cannot run:</strong> ${p.detail}${p.missing && p.grantable ? html` <a href="${base}#request">Request it</a>.` : ''}</div>`);
        const runs = await playground.runsFor(app.id);
        page(req, res, {
            title: `Playground · ${app.name}`,
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: `/projects/${project.id}` }, { label: app.name, href: base }, { label: 'Playground' }],
            body: html`<h1>Playground</h1>
<p>Calls here run <strong>as the app</strong>, with its own token, against the real services: the playground can do exactly what this app is granted and nothing more. Services' own credentials are never used. Sandbox apps only.</p>
${result ? runResult(result) : ''}
<h2>${playground.KINDS.events.label}</h2>
<p class="muted small">Needs <code>events.app.publish</code> (audience <code>openvibe.events</code>). This app may publish types starting with <code>app.${playground.projectKey(project.id)}.</code> with source <code>${playground.appSource(app.id)}</code>; sandbox events reach sandbox subscriptions only. Endpoint: <code>${config.playground.eventsUrl}</code>.</p>
${pre(events)}${events.ok ? html`<form method="post" action="${base}/playground/events" class="stack">${csrfField(c)}
<label>Event type <input name="event_type" required value="${values.event_type || `app.${playground.projectKey(project.id)}.test.ping`}"></label>
<label>Subject type <input name="subject_type" value="${values.subject_type || 'test'}"></label>
<label>Subject id <input name="subject_id" value="${values.subject_id || 'test-1'}"></label>
<label>Payload (JSON object) <textarea name="payload" rows="4" spellcheck="false">${values.payload || '{}'}</textarea></label>
${credFields}<button type="submit">Publish test event</button></form>` : ''}
<h2>${playground.KINDS.media.label}</h2>
<p class="muted small">Needs <code>media.object.upload</code> (audience <code>openvibe.media</code>) for the project's namespace <code>${project.id}</code>. Endpoint: <code>${config.playground.mediaUrl}</code>. At most ${config.playground.maxUploadBytes} bytes.</p>
${pre(media)}${media.ok ? html`<form method="post" action="${base}/playground/media" enctype="multipart/form-data" class="stack" data-ov-upload>${csrfField(c)}
<label>File <input type="file" name="file" required></label>${credFields}<button type="submit">Upload</button></form>` : ''}
${ai ? html`<h2>${playground.KINDS.ai.label}</h2>
<p class="muted small">Needs <code>ai.app.run</code> (audience <code>openvibe.ai</code>). One reply, not streamed. The prompt and the answer are shown here once and never stored; the run log keeps the outcome only. Endpoint: <code>${config.playground.aiUrl}/v1/chat/completions</code>.</p>
${pre(ai)}${ai.ok ? html`<form method="post" action="${base}/playground/ai" class="stack">${csrfField(c)}
<label>Model <select name="model" data-ov-title="Model">${aiModels.map((m) => html`<option value="${m.id}"${values.model === m.id ? raw(' selected') : ''}${m.variant ? raw(` data-desc="${m.variant}"`) : ''}>${m.name}</option>`)}</select></label>
<label>Prompt <textarea name="prompt" rows="4" maxlength="4000" required>${values.prompt || 'Say hello in five words.'}</textarea></label>
<label>Longest reply (tokens) <input name="max_tokens" type="number" min="1" max="1024" value="${values.max_tokens || 256}"></label>
${credFields}<button type="submit">Ask</button></form>` : ''}` : ''}
<h2>Recent runs</h2>
${table(['When', 'Playground', 'Credential', 'Outcome', 'Stage', 'HTTP', 'Code', 'Detail', 'Result'], runs.map((x) => [
                time(x.at), x.kind, x.credential, badge(x.outcome, x.outcome === 'ok' ? 'ok' : (x.outcome === 'failed' ? 'bad' : 'warn')), x.stage, x.http_status || '', x.code ? code(x.code) : '', x.detail, x.ref ? code(x.ref) : '',
            ]), { empty: 'No runs yet.' })}`,
        }, status);
    }

    function runResult(r) {
        return html`<div class="result ${r.outcome === 'ok' ? 'ok' : 'bad'}" role="status"><p><strong>${r.outcome === 'ok' ? 'Done.' : (r.outcome === 'refused' ? 'Refused.' : 'Failed.')}</strong> ${r.detail}</p>
<p class="muted small">stage ${r.stage}${r.http_status ? ` · HTTP ${r.http_status}` : ''}${r.code ? html` · <code>${r.code}</code>` : ''}${r.runId ? html` · run <code>${r.runId}</code>` : ''}</p>
${r.result && r.kind === 'ai' ? aiResult(r.result) : r.result ? html`<pre tabindex="0"><code>${JSON.stringify(r.result, null, 2)}</code></pre>` : ''}</div>`;
    }

    /** An AI reply: the answer, which model really answered and why (the x_openvibe disclosure), and the tokens. */
    function aiResult(x) {
        const o = x.openvibe || {};
        const u = x.usage || {};
        return html`<div class="ai-reply"><p class="muted small">Answered by <code>${o.resolved_model || x.model}</code>${o.revision ? html` @ <code>${o.revision}</code>` : ''}${o.provider_access ? html` · ${o.provider_access}` : ''}${o.policy ? html` · policy ${o.policy}` : ''}${o.fallback_reason ? html` · ${o.fallback_reason}` : ''}</p>
<blockquote class="ai-answer">${x.reply || '(an empty reply)'}</blockquote>
<p class="muted small">${u.prompt_tokens != null ? `${u.prompt_tokens} tokens in · ${u.completion_tokens} out` : 'No usage reported'}${x.finish_reason ? ` · ended: ${x.finish_reason}` : ''}${o.rate_version ? html` · price version <code>${o.rate_version}</code>` : ''}</p></div>`;
    }

    const statusFor = (out) => (out.outcome === 'ok' ? 200 : (out.stage === 'grant' || out.stage === 'app' ? 403 : (out.stage === 'input' ? 422 : (out.stage === 'rate' ? 429 : (out.stage === 'token' ? (out.http_status && out.http_status >= 400 ? out.http_status : 401) : 502)))));

    // ── Balance (D12, the D9 page renamed): the project's prepaid dollars and what they paid for; Billing is the authority ──
    const balanceReader = ctx.balanceReader || require('../domain/balance').createBalanceReader({});
    // The old address keeps working: /credits was the page's name before D12.
    r.get('/:project/credits', idParams, (req, res) => res.redirect(301, `/projects/${encodeURIComponent(req.params.project)}/balance`));
    r.get('/:project/balance', idParams, async (req, res, next) => {
        if (!config.modelExplorer) return next();
        const project = await net(req, res, (t) => network.projects.get(t, req.params.project));
        if (!project.ok) return problemPage(req, res, project.problem, { back: '/projects' });
        const { usd } = require('../domain/model-catalog');
        const { daily } = require('../domain/balance');
        let st = null; let problem = null;
        try { st = await sso.asViewer(req, res, (t) => balanceReader.statement(t, req.params.project)); } catch (e) {
            problem = { status: e.status || 502, code: e.code || 'services.billing_unavailable', detail: e.status === 404 ? 'Balance is not open yet.' : String(e.message || 'Billing did not answer').slice(0, 200) };
        }
        const base = `/projects/${req.params.project}`;
        const tile = (label, nano, note) => html`<div class="cr-tile"><span>${label}</span><b>${usd(nano)}</b>${note ? html`<small>${note}</small>` : ''}</div>`;
        let bodyMain;
        if (!st) {
            bodyMain = html`<div class="mx-note${problem && problem.status === 404 ? '' : ' is-bad'}" role="status">${problem.detail}</div>`;
        } else {
            const days = daily(st.charges, 30);
            const max = days.reduce((m, d) => (d.nano > m ? d.nano : m), 1n);
            const total = days.reduce((m, d) => m + d.nano, 0n);
            const n = (x) => Number(x || 0).toLocaleString('en-US');
            // Sandbox Balance (D10) is its own account: it pays only for sandbox apps' test requests, never a real one.
            const box = st.sandbox && st.sandbox.available_nano_usd != null ? st.sandbox : null;
            bodyMain = html`<div class="cr-tiles">${tile('Balance', st.balance_nano_usd)}${tile('Held now', st.held_nano_usd, 'by requests still running')}${tile('Available', st.available_nano_usd)}</div>
${box ? html`<p class="cr-sandbox"><span class="mx-badge">Sandbox</span> <span><b>${usd(box.available_nano_usd)}</b> of test Balance for your sandbox apps. It is not part of your balance and never pays for a real request.</span></p>` : ''}
<section class="mx-card"><h2>Spent in the last 30 days <small class="cr-total">${usd(total)}</small></h2>
<div class="cr-chart" role="img" aria-label="${`Spend per day for 30 days, ${usd(total)} in all`}">${days.map((d) => html`<span class="cr-bar" title="${`${d.day}: ${usd(d.nano)}`}"><span style="height:${d.nano === 0n ? 0 : Math.max(3, Number((d.nano * 100n) / max))}%"></span></span>`)}</div>
<p class="mx-hint">${days[0].day} to ${days[days.length - 1].day}, UTC.</p></section>
<section class="mx-card"><h2>Recent requests</h2>
${st.charges.length ? html`<div class="mx-table-wrap"><table class="mx-table"><thead><tr><th scope="col">When</th><th scope="col">Model</th><th scope="col" class="mx-num">Tokens in · cached · out</th><th scope="col" class="mx-num">Charge</th></tr></thead><tbody>
${st.charges.map((c) => { const u = c.usage || {}; return html`<tr><td data-label="When">${/Z$/.test(String(c.at || '')) ? time(c.at, 'day') : `${String(c.at || '').replace('T', ' ').slice(0, 16)} UTC`}</td><td data-label="Model"><code class="mx-id">${c.model || c.service}</code>${c.byok ? html` <span class="mx-badge is-new">Your key</span>` : ''}${c.shortfall_nano_usd && c.shortfall_nano_usd !== '0' ? html` <span class="mx-badge is-warn">Short ${usd(c.shortfall_nano_usd)}</span>` : ''}</td><td class="mx-num" data-label="Tokens">${n(u.input_tokens)} · ${n(u.cached_read_tokens)} · ${n(u.output_tokens)}</td><td class="mx-num mx-strong" data-label="Charge">${usd(c.charge_nano_usd)}</td></tr>`; })}
</tbody></table></div>` : html`<p class="mx-empty">No requests yet. <a href="/docs/ai#start">Make the first one</a>.</p>`}</section>`;
        }
        page(req, res, {
            title: `Balance · ${project.data.name}`, css: ['css/models.css'], scripts: ['js/models.js'],
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.data.name, href: base }, { label: 'Balance' }],
            body: html`<div class="mx"><header class="mx-hero is-small"><p class="mx-eye">Balance</p><h1>${project.data.name}</h1><p class="mx-lede">The prepaid dollars this project's AI requests spend, exact to the nano-dollar. Each request holds at most its cap, then is charged only what it used.</p>
<p class="cr-topup"><button type="button" class="mx-apply" disabled>Add money</button> <span class="mx-hint">Adding money opens when Balance launches.</span></p></header>${bodyMain}</div>`,
        });
    });

    // ── Start with OpenVibe AI (AI Exchange P8): the steps to a first call, each read live, nothing stored ──
    r.get('/:project/ai', idParams, async (req, res, next) => {
        if (!config.modelExplorer) return next();
        const project = await loadProject(req, res);
        if (!project) return;
        const base = `/projects/${project.id}`;
        const got = await net(req, res, (t) => network.projects.apps(t, project.id));
        const list = got.ok ? (Array.isArray(got.data) ? got.data : (got.data && got.data.apps) || []) : [];
        const sandbox = list.filter((a) => a.environment === 'sandbox' && !a.revoked_at);
        const app = sandbox.find((a) => (a.grants || []).includes('ai.app.run')) || sandbox[0] || null;
        const granted = !!(app && (app.grants || []).includes('ai.app.run'));
        const runs = app ? await playground.runsFor(app.id).catch(() => []) : [];
        const called = runs.some((x) => x.kind === 'ai' && x.outcome === 'ok');
        let balance = null;
        try { balance = await sso.asViewer(req, res, (t) => balanceReader.statement(t, project.id)); } catch { balance = null; }
        const { usd } = require('../domain/model-catalog');
        const funded = !!(balance && balance.balance_nano_usd && balance.balance_nano_usd !== '0');
        const c = csrf(req);
        const steps = [
            { done: !!app, title: 'A sandbox app', text: app ? html`<b>${app.name}</b> runs in the sandbox: it can try everything and spend nothing real.` : html`An app is what calls the API. Make a sandbox one first; production comes when you are ready.`, action: app ? '' : html`<a class="mx-apply" href="${base}#apps">Make a sandbox app</a>` },
            { done: granted, title: 'Permission to call AI', text: html`The app needs <code>ai.app.run</code>. Sandbox apps get it at once.`, action: app && !granted ? html`<form method="post" action="${base}/apps/${app.id}/grants">${csrfField(c)}<input type="hidden" name="capability" value="ai.app.run"><button class="mx-apply" type="submit">Ask for it</button></form>` : '' },
            { done: !!app, title: 'Its key', text: html`The app's secret was shown once when it was made; OpenVibe keeps only its hash. Lost it? Rotate it on the app's page.`, action: app ? html`<a class="mx-copy" href="${base}/apps/${app.id}">The app's page</a>` : '' },
            { done: called, title: 'A first call', text: html`Ask anything in the playground, as the app: you see the answer, the model that gave it, and what it cost.`, action: app && granted ? html`<a class="mx-apply" href="${base}/apps/${app.id}/playground#ai">Open the playground</a>` : '' },
            { done: funded, title: 'Balance', text: balance ? html`Balance <b>${usd(balance.balance_nano_usd)}</b>. Paid models spend Balance; your own keys and the sandbox never do.` : html`Balance is not open yet: the sandbox and your own keys work without them.`, action: html`<a class="mx-copy" href="${base}/balance">See Balance</a>` },
        ];
        const nextStep = steps.findIndex((x) => !x.done);
        const done = steps.filter((x) => x.done).length;
        page(req, res, {
            title: `Start with AI · ${project.name}`, css: ['css/models.css'], scripts: ['js/models.js'],
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: base }, { label: 'AI' }],
            body: html`<div class="mx"><header class="mx-hero is-small"><p class="mx-eye">Start with OpenVibe AI</p><h1>From nothing to a first answer</h1>
<p class="mx-lede">${done} of ${steps.length} done. Each step checks itself; come back any time.</p>
<div class="ob-bar" role="progressbar" aria-label="Steps done" aria-valuemin="0" aria-valuemax="${steps.length}" aria-valuenow="${done}"><span style="width:${Math.round((done / steps.length) * 100)}%"></span></div></header>
<ol class="ob-steps">${steps.map((x, i) => html`<li class="mx-card ob-step${x.done ? ' is-done' : ''}${i === nextStep ? ' is-next' : ''}"><span class="ob-n" aria-hidden="true">${x.done ? '✓' : i + 1}</span><div class="ob-body"><h2>${x.title}${x.done ? html` <span class="mx-badge is-ok">Done</span>` : i === nextStep ? html` <span class="mx-badge is-new">Next</span>` : ''}</h2><p>${x.text}</p>${x.action ? html`<div class="ob-action">${x.action}</div>` : ''}</div></li>`)}</ol>
<section class="mx-card"><h2>Then, from your code</h2><p>The base URL is <code>https://ai.openvibe.services/v1</code> for the OpenAI SDK. <a href="/docs/ai">The guide</a> has every SDK, the model names and the prices; <a href="/models">the models</a> are all here.</p></section></div>`,
        });
    });

    r.get('/:project/apps/:app/playground', idParams, async (req, res) => await playgroundPage(req, res));

    r.post('/:project/apps/:app/playground/events', idParams, B('services.playground.run'), form, guard, async (req, res) => {
        const got = await net(req, res, (t) => network.projects.app(t, req.params.project, req.params.app));
        if (!got.ok) return problemPage(req, res, got.problem, { back: appBase(req) });
        const b = req.body || {};
        const out = await playground.run({
            actor: `user:${req.viewer.subject}`, app: got.data, kind: 'events',
            credential: { type: b.credential_type === 'access_token' ? 'access_token' : 'client_secret', value: typeof b.credential === 'string' ? b.credential.trim() : '' },
            input: { event_type: b.event_type, subject_type: b.subject_type, subject_id: b.subject_id, payload: b.payload },
        });
        // The credential is NOT passed back: the form comes back with it empty.
        return await playgroundPage(req, res, { result: out, values: { event_type: b.event_type, subject_type: b.subject_type, subject_id: b.subject_id, payload: b.payload }, status: statusFor(out) });
    });

    r.post('/:project/apps/:app/playground/ai', idParams, B('services.playground.run'), form, guard, async (req, res) => {
        const got = await net(req, res, (t) => network.projects.app(t, req.params.project, req.params.app));
        if (!got.ok) return problemPage(req, res, got.problem, { back: appBase(req) });
        const b = req.body || {};
        const out = await playground.run({
            actor: `user:${req.viewer.subject}`, app: got.data, kind: 'ai',
            credential: { type: b.credential_type === 'access_token' ? 'access_token' : 'client_secret', value: typeof b.credential === 'string' ? b.credential.trim() : '' },
            input: { model: b.model, prompt: b.prompt, max_tokens: b.max_tokens },
        });
        return await playgroundPage(req, res, { result: { ...out, kind: 'ai' }, values: { model: b.model, prompt: b.prompt, max_tokens: b.max_tokens }, status: statusFor(out) });
    });

    r.post('/:project/apps/:app/playground/media', idParams, B('services.playground.run'), async (req, res) => {
        if (!sameOrigin(config, req)) return page(req, res, { title: 'Forbidden', body: html`<h1>Forbidden</h1>` }, 403);
        let parsed;
        try { parsed = await readMultipart(req, config.playground.maxUploadBytes); } catch (err) {
            return page(req, res, { title: 'Upload', body: problemBox({ status: 413, code: 'playground.too_large', detail: err.message }) }, 413);
        }
        if (!checkCsrf(config, req.viewer, parsed.fields.csrf)) return page(req, res, { title: 'Form expired', body: html`<h1>This form has expired</h1><p>Reload the page and try again.</p>` }, 403);
        const got = await net(req, res, (t) => network.projects.app(t, req.params.project, req.params.app));
        if (!got.ok) return problemPage(req, res, got.problem, { back: appBase(req) });
        const out = await playground.run({
            actor: `user:${req.viewer.subject}`, app: got.data, kind: 'media',
            credential: { type: parsed.fields.credential_type === 'access_token' ? 'access_token' : 'client_secret', value: String(parsed.fields.credential || '').trim() },
            file: parsed.file,
        });
        return await playgroundPage(req, res, { result: out, status: statusFor(out) });
    });

    // ── Releases (Services-owned) ──────────────────────────────
    async function editorPage(req, res, { status = 200, kind, text, notes = '', validation = null, parseError = null, problem = null } = {}) {
        const loaded = await loadApp(req, res);
        if (!loaded) return;
        const { project, app } = loaded;
        const k = kind === 'mod' ? 'mod' : 'app';
        const base = `/projects/${project.id}/apps/${app.id}`;
        const starter = JSON.stringify(manifestsLib.template(k, { appId: app.id, projectId: project.id, environment: app.environment, name: app.name, subject: req.viewer.subject }), null, 2);
        page(req, res, {
            title: `New release · ${app.name}`,
            crumbs: [{ label: 'Projects', href: '/projects' }, { label: project.name, href: `/projects/${project.id}` }, { label: app.name, href: base }, { label: 'New release' }],
            body: html`<h1>New release</h1>
<p>A release is Services' record of a version of this app (or of a mod it publishes): a validated manifest, compatibility ranges and a status. Versions are immutable. Publishing announces <code>services.app.published</code>; a manifest's capabilities are only a request — grants in Network stay the authority.</p>
<p class="muted small">Start from: <a href="${base}/releases/new?kind=app">app manifest</a> · <a href="${base}/releases/new?kind=mod">mod manifest</a> (<code>mods.mod-manifest@1</code>)</p>
${problem ? problemBox(problem, { title: 'Not created' }) : ''}${parseError ? notice(parseError, 'bad') : ''}${validation ? validationResult(validation) : ''}
<form method="post" action="${base}/releases" class="stack">${csrfField(csrf(req))}
<input type="hidden" name="kind" value="${k}">
<label>${k === 'mod' ? 'Mod' : 'App'} manifest (JSON) <textarea name="manifest" rows="22" spellcheck="false">${text != null ? text : starter}</textarea></label>
<label>Release notes (public) <textarea name="notes" rows="3" maxlength="2000">${notes}</textarea></label>
<div class="buttons"><button type="submit" name="intent" value="validate">Validate only</button> <button type="submit" name="intent" value="create">Create draft</button></div></form>`,
        }, status);
    }

    r.get('/:project/apps/:app/releases/new', idParams, async (req, res) => await editorPage(req, res, { kind: req.query.kind }));
    r.post('/:project/apps/:app/releases', idParams, B('services.release.create'), form, guard, async (req, res) => {
        const b = req.body || {};
        const kind = b.kind === 'mod' ? 'mod' : 'app';
        const p = manifestsLib.parse(b.manifest);
        if (p.error) return await editorPage(req, res, { status: 422, kind, text: b.manifest || '', notes: b.notes, parseError: p.error });
        const [project, app] = await Promise.all([
            net(req, res, (t) => network.projects.get(t, req.params.project)),
            net(req, res, (t) => network.projects.app(t, req.params.project, req.params.app)),
        ]);
        if (!project.ok || !app.ok) return problemPage(req, res, (project.ok ? app : project).problem, { back: appBase(req) });
        if (b.intent !== 'create') {
            const v = manifestsLib.validate(kind, p.manifest, { app: app.data, viewerSubject: req.viewer.subject, eventTypes: docs.eventTypes });
            return await editorPage(req, res, { status: v.valid ? 200 : 422, kind, text: b.manifest, notes: b.notes, validation: v });
        }
        try {
            const out = await releases.createDraft({
                actor: { kind: 'user', label: `user:${req.viewer.subject}`, subject: req.viewer.subject, role: project.data.role, staff: req.viewer.staff, traceparent: req.ov.traceparent },
                app: app.data, kind, manifest: p.manifest, notes: b.notes, eventTypes: docs.eventTypes,
            });
            res.redirect(303, `/releases/${out.release.id}`);
        } catch (err) {
            if (!(err instanceof ReleaseError)) return unexpected(req, res, err);
            return await editorPage(req, res, { status: err.status, kind, text: b.manifest, notes: b.notes, validation: err.validation || null, problem: err.validation ? null : { status: err.status, code: err.code, detail: err.detail } });
        }
    });

    return r;
}

/**
 * Release actions (/releases/:id/publish|deprecate|revoke): the actor's role comes from Network,
 * asked with the actor's own token for the release's project and app.
 */
function createReleaseActionRoutes(ctx) {
    const { config, network, sso, releases, log, actorLimits } = ctx;
    const r = asyncRouter();
    const form = express.urlencoded({ extended: false, limit: '16kb' });
    // Per-actor limit (http/actor-limits.js) before the form is read; the API's release actions share it.
    const manage = actorLimits.budget('services.release.manage');
    const page = (req, res, o, status) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });

    for (const action of ['publish', 'deprecate', 'revoke']) {
        r.post(`/:id/${action}`, manage, form, async (req, res) => {
            if (req.viewer.kind !== 'user' || !req.viewer.subject) return page(req, res, { title: 'Sign in', body: html`<h1>Sign in first</h1>` }, 401);
            if (!sameOrigin(config, req) || !checkCsrf(config, req.viewer, req.body && req.body.csrf)) return page(req, res, { title: 'Form expired', body: html`<h1>This form has expired</h1>` }, 403);
            if (!REL_RE.test(req.params.id)) return page(req, res, { title: 'Not found', body: html`<h1>Not found</h1>` }, 404);
            const rel = await releases.get(req.params.id);
            if (!rel) return page(req, res, { title: 'Not found', body: html`<h1>Not found</h1>` }, 404);
            let project = null;
            let app = null;
            try {
                [project, app] = await Promise.all([
                    sso.asViewer(req, res, (t) => network.projects.get(t, rel.project_id)),
                    sso.asViewer(req, res, (t) => network.projects.app(t, rel.project_id, rel.app_id)),
                ]);
            } catch (err) {
                const p = network.problemOf(err);
                // Services staff may revoke a release of a project they cannot see in Network.
                if (!(action === 'revoke' && req.viewer.staff && p.status === 404)) {
                    log.warn(`[Services] network ${p.status} ${p.code}`);
                    return page(req, res, { title: 'Release', body: problemBox(p, { title: `OpenVibe.Network answered ${p.status}` }) }, p.status);
                }
            }
            const actor = { kind: 'user', label: `user:${req.viewer.subject}`, subject: req.viewer.subject, role: project ? project.role : null, staff: req.viewer.staff, traceparent: req.ov.traceparent };
            try {
                if (action === 'publish') await releases.publish({ actor, releaseId: rel.id, app });
                else if (action === 'deprecate') await releases.deprecate({ actor, releaseId: rel.id, app, reason: req.body.reason, replacement: req.body.replacement || null });
                else {
                    if (req.body.confirm !== '1') throw new ReleaseError(422, 'services.confirm', 'tick the box to confirm');
                    await releases.revoke({ actor, releaseId: rel.id, app, reason: req.body.reason });
                }
                res.redirect(303, `/releases/${rel.id}?done=${action === 'publish' ? 'published' : (action === 'deprecate' ? 'deprecated' : 'revoked')}`);
            } catch (err) {
                if (!(err instanceof ReleaseError)) return unexpected(req, res, err);
                page(req, res, { title: 'Release', body: html`${problemBox({ status: err.status, code: err.code, detail: err.detail }, { title: 'Not done' })}<p><a href="/releases/${rel.id}">Back</a></p>` }, err.status);
            }
        });
    }
    return r;
}

/** An unexpected error in an async handler: logged without the request body, a plain 500 page. */
function unexpected(req, res, err) {
    const log = req.app.locals.ctx.log;
    log.error('[Services]', err && err.message ? err.message.slice(0, 300) : err);
    if (res.headersSent) return;
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    res.status(500).type('text/plain').send('Something went wrong on our side. Try again in a moment.');
}

/** multipart/form-data → { fields, file: { buffer, filename, mimeType } | null }; rejects past the limit. */
function readMultipart(req, maxBytes) {
    return new Promise((resolve, reject) => {
        let bb;
        try { bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: maxBytes, fields: 10, fieldSize: 16 * 1024 } }); } catch (err) { reject(new Error('expected multipart/form-data')); return; }
        const fields = {};
        let file = null;
        let tooBig = false;
        bb.on('field', (name, value) => { fields[name] = value; });
        bb.on('file', (name, stream, info) => {
            const chunks = [];
            stream.on('data', (d) => chunks.push(d));
            stream.on('limit', () => { tooBig = true; });
            stream.on('end', () => { if (name === 'file') file = { buffer: Buffer.concat(chunks), filename: String(info.filename || 'file').slice(0, 200), mimeType: info.mimeType || 'application/octet-stream' }; });
        });
        bb.on('close', () => (tooBig ? reject(new Error(`playground uploads are at most ${maxBytes} bytes`)) : resolve({ fields, file })));
        bb.on('error', () => reject(new Error('the upload could not be read')));
        req.pipe(bb);
    });
}

module.exports = { createPortalRoutes, createReleaseActionRoutes };
