'use strict';
/**
 * The crawler behind the security suites (roadmap WS-R task 5): lists every route of the booted
 * Wiki app (walking Express's router stack, so a route added later is crawled without anyone
 * listing it), fills route parameters with seeded values, and GETs each path as several people,
 * reporting any response whose body or headers carry a value that person must never see.
 * Not a test itself (no .test.js); used with test/helpers/boot.js.
 */

/** The path an Express 4 layer is mounted at ('' for app-level middleware), or null when it is a pattern. */
function mountPath(layer) {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    let src = layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '').replace(/\/\?\(\?=\/\|\$\)$/i, '');
    let i = 0;
    src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${(layer.keys[i++] || {}).name || 'param'}`);
    src = src.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\\-/g, '-');
    return /[\\^$()|[\]*+?]/.test(src) ? null : src;
}

/** Every route of the booted Services app (captured from createApp): [{ path, methods }]. */
function listRoutes(app) {
    if (!app || !app._router) throw new Error('no Express app');
    const out = [];
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
                for (const p of [].concat(layer.route.path)) if (typeof p === 'string') out.push({ path: prefix + p, methods });
            } else if (layer.handle && Array.isArray(layer.handle.stack)) {
                const mp = mountPath(layer);
                if (mp !== null) walk(layer.handle.stack, prefix + mp);
            } else {
                const mp = mountPath(layer);
                if (mp) out.push({ path: prefix + mp, methods: ['_all'] });
            }
        }
    };
    walk(app._router.stack, '');
    const seen = new Set();
    return out.filter((r) => { const k = `${r.methods.join(',')} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Concrete paths for a template: candidate i of every parameter, for each i (no cross product). */
function expand(template, values) {
    const names = [];
    const t = `/${template.replace(/^\/+/, '')}`.replace(/\*/g, 'x').replace(/:([A-Za-z0-9_]+)\??(\([^)]*\))?/g, (m, n) => { names.push(n); return `:${n}`; });
    if (!names.length) return [t];
    const lists = names.map((n) => values(n));
    const width = Math.max(...lists.map((l) => l.length));
    const paths = new Set();
    for (let i = 0; i < width; i++) {
        let j = 0;
        paths.add(t.replace(/:([A-Za-z0-9_]+)/g, () => { const l = lists[j++]; return encodeURIComponent(String(l[Math.min(i, l.length - 1)])); }));
    }
    return [...paths];
}

/** Every GET path: each GET route expanded, also with `query` appended, plus `extra`. */
function getPaths(app, values, { query = '', extra = [] } = {}) {
    const paths = new Set();
    for (const r of listRoutes(app)) {
        if (!r.methods.includes('get') && !r.methods.includes('_all')) continue;
        for (const p of expand(r.path, values)) {
            paths.add(p);
            if (query && !p.includes('?')) paths.add(`${p}?${query}`);
        }
    }
    for (const p of extra) paths.add(p);
    return [...paths];
}

/** Which of `needles` ({ label: value }) a response carries: [{ label, where }]. */
function leaks(res, needles) {
    const found = [];
    const headerText = [...(res.headers && typeof res.headers.entries === 'function' ? res.headers.entries() : Object.entries(res.headers || {}))].map(([k, v]) => `${k}: ${v}`).join('\n');
    for (const [label, value] of Object.entries(needles)) {
        if (!value) continue;
        if (res.text && res.text.includes(value)) found.push({ label, where: 'body' });
        if (headerText.includes(value)) found.push({ label, where: 'headers' });
    }
    return found;
}

/** A fresh client address per request (TRUST_PROXY is on in tests): the per-address rate limits are not what is being read. */
let seq = 0;
function nextAddress() { seq++; return `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${seq & 255}`; }

/**
 * The number of requests this repo's crawl asks at a time. The GET crawl asks GET_CONCURRENCY
 * requests at a time (one person at a time), and the write half asks WRITE_CONCURRENCY broken
 * bodies at a time. Both numbers are this repo's own measurement - the PR body of the change that
 * added this file carries the measurement behind them - and test/security-crawl-concurrency.test.js
 * measures the requests really in flight against them, so the claim cannot drift from the code again.
 */
const GET_CONCURRENCY = 6;
const WRITE_CONCURRENCY = 24;

/**
 * GET every path as every person ({ who: user | token | null }) through t.get (a user object signs
 * in with the session cookie, a string is a bearer token). `needlesFor(who)` names what that person
 * must never see. Resolves { found, answered, statuses }.
 */
async function crawl(t, paths, people, needlesFor, { concurrency = GET_CONCURRENCY, headers = {} } = {}) {
    const found = [];
    const statuses = {};
    let answered = 0;
    let asked = 0;
    const missed = [];
    for (const [who, as] of Object.entries(people)) {
        const needles = needlesFor(who);
        const queue = [...paths];
        await Promise.all(Array.from({ length: concurrency }, async () => {
            while (queue.length) {
                const p = queue.shift();
                asked++;
                let r;
                try { r = await t.get(p, { ...(as ? { as } : {}), headers: { ...headers, 'x-forwarded-for': nextAddress() } }); } catch (e) { r = { status: 0, text: '', headers: {} }; missed.push(who + ' GET ' + p); }
                if (r.status) answered++;
                const cls = r.status ? `${String(r.status)[0]}xx` : 'none';
                statuses[cls] = (statuses[cls] || 0) + 1;
                for (const l of leaks(r, needles)) found.push(`${who}: GET ${p} → ${r.status} carries ${l.label} in its ${l.where}`);
            }
        }));
    }
    return { found, answered, asked, missed, statuses };
}

/** Every write route of the app with its parameters filled: [{ method, path }], one per route and path. */
function writePaths(app, values, { extra = [] } = {}) {
    const out = [];
    for (const route of listRoutes(app)) {
        for (const method of route.methods.filter((m) => ["post", "put", "patch", "delete"].includes(m))) {
            for (const p of expand(route.path, values)) out.push({ method, path: p });
        }
    }
    for (const e of extra) out.push(typeof e === 'string' ? { method: 'post', path: e } : e);
    return out;
}

/**
 * Every write route with every body, as every person: the same matrix as the crawl (every write route
 * and path, every person, one address per request) and the same counted requests. The write half was the
 * other way the file reached a secret. A request that never reached the app is counted as asked but not as
 * answered, and the test says every one of them must have been answered.
 */
const BROKEN = '{"broken": ';
/** A body the route itself has to answer: the broken body is what the parser refuses, this one the handler sees. */
const WELL_FORMED = JSON.stringify({ title: 'x', body: 'x', visibility: 'public' });
/** The answers of a write that was turned away instead of the route doing its work: the shared share
 *  router refuses a cookie-authenticated write that carries neither the browser's same-site marker nor
 *  x-requested-with (`share.csrf` - a guard mounted in front of the routes), and a service refuses a signed-in
 *  write that does not come from this site (`request.cross_site` - the route's own cross-site check). */
const GUARD_CODES = ['share.csrf', 'request.cross_site'];
/**
 * The three bodies a write can arrive in, and the case each one is counted as: the body the parser refuses
 * (no browser sends it), the one a browser sends (a form, with the token the app issued for the person who
 * sends it) and the one an API client sends (JSON). Every write route is asked all three, as every person,
 * and the answer each one gets says what the route did with it: the route's own answer, a refusal the app
 * names, or the app's own error page.
 */
const BODIES = [
    { name: 'broken', body: BROKEN },
    { name: 'form', form: { name: 'x', environment: 'sandbox', value: 'v', capability: 'services.resource.read' } },
    { name: 'json', body: WELL_FORMED },
];
/** The content type of an answer, as a lower-case string ('' when the answer did not say). */
function contentType(r) {
    try { return String((r.headers && r.headers.get && r.headers.get('content-type')) || '').toLowerCase(); } catch { return ''; }
}
/** The JSON body of an answer, when it has one (null otherwise). */
function jsonOf(text) {
    if (!text || text[0] !== '{') return null;
    try { return JSON.parse(text); } catch { return null; }
}
/**
 * The name the app gives its answer: the code of a JSON answer (or the error it names), the title of a page,
 * or the answer's own text. Every answer is named, so a refusal can be told apart from the route's own
 * answer without guessing.
 */
function nameOf(r) {
    const text = r && typeof r.text === 'string' ? r.text : '';
    if (!text) return '(empty)';
    const type = contentType(r);
    const body = jsonOf(text);
    if (body) {
        if (typeof body.code === 'string') return body.code;
        if (typeof body.error === 'string') return body.error;
        if (typeof body.type === 'string') return String(body.type).split('/').pop();
        return '(json)';
    }
    const m = /<title>([^<]*)<\/title>/i.exec(text);
    if (m) return m[1].trim().replace(/ \u00b7 [^\u00b7]+$/, '');
    if (type && !type.startsWith('text/')) return '(' + type.split('/').pop() + ')';
    return text.replace(/\s+/g, ' ').trim().slice(0, 64) || '(empty)';
}
/**
 * What the answer was: the route's own answer, a refusal the app names (a guard in front of the route), the
 * app's own error page, or a first-party guard's answer. The name is what the app called it, so a refusal
 * can be told apart from the handler's answer without guessing.
 */
function kindOf(r, refusals) {
    const name = nameOf(r);
    if (GUARD_CODES.includes(codeOf(r))) return { kind: 'guarded', name };
    if ((refusals || []).includes(name)) return { kind: 'refused', name };
    if (r.status >= 500) return { kind: 'error', name };
    return { kind: 'own', name };
}
async function crawlWrites(t, app, values, people, needles, { concurrency = WRITE_CONCURRENCY, bodies = BODIES, origin = null, extra = [], refusals = [] } = {}) {
    if (!origin) throw new Error('crawlWrites needs the app origin (config.baseUrl): a write without it is not the request a browser makes');
    // The bodies are the cases: the body the parser refuses, the body a browser sends and the body an API
    // client sends are three, and the matrix counts them apart, so a crawl that asked one body only was
    // never the matrix it claimed to be.
    const list = Array.isArray(bodies) && bodies.length ? bodies : BODIES;
    const tasks = [];
    for (const { method, path: p } of writePaths(app, values, { extra })) {
        for (const [who, as] of Object.entries(people)) {
            for (let bi = 0; bi < list.length; bi++) tasks.push({ who, as, method, path: p, body: list[bi], bi });
        }
    }
    const found = [];
    const statuses = {};
    const codes = {};
    const guarded = [];
    // The cases, counted apart, and the routes and the people inside each of them: what each answer was, so
    // the claim can say which routes reached their own handler and which ones were turned away.
    const cases = list.map((b) => ({ name: b.name, expected: 0, answered: 0, own: 0, refused: 0, guarded: 0, error: 0, names: {}, refusals: {}, routes: {} }));
    let answered = 0;
    let asked = 0;
    const missed = [];
    const queue = [...tasks];
    const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (queue.length) {
            const task = queue.shift();
            asked++;
            // The body the route can read: a form goes as a form (the harness adds the token the app issued
            // for that person), a JSON body as JSON.
            const headers = { origin, 'sec-fetch-site': 'same-origin', 'x-forwarded-for': nextAddress() };
            const opts = { method: task.method.toUpperCase(), ...(task.as ? { as: task.as } : {}), headers };
            if (task.body.form) opts.form = task.body.form;
            else { opts.body = task.body.body; headers['content-type'] = 'application/json'; }
            let r;
            try { r = await t.get(task.path, opts); } catch (e) { r = { status: 0, text: '', headers: {} }; missed.push(task.who + ' ' + task.method + ' ' + task.path + ' ' + task.body.name); }
            if (r.status) answered++;
            const cls = r.status ? String(r.status)[0] + 'xx' : 'none';
            statuses[cls] = (statuses[cls] || 0) + 1;
            // Which handler answered, and what it called itself.
            const code = codeOf(r);
            if (code) codes[code] = (codes[code] || 0) + 1;
            const { kind, name } = kindOf(r, refusals);
            if (kind === 'guarded') guarded.push(task.who + ' ' + task.method + ' ' + task.path);
            // The case, and the route and the person inside it: the outcome belongs to a method, a path, an
            // actor and a body case.
            const rec = cases[task.bi];
            rec.expected++;
            if (r.status) rec.answered++;
            bump(rec, kind);
            bump(rec.names, name);
            if (kind === 'refused') bump(rec.refusals, name);
            const key = task.method.toUpperCase() + ' ' + task.path;
            const route = rec.routes[key] || (rec.routes[key] = { own: 0, refused: 0, guarded: 0, error: 0, names: {}, refusals: {}, actors: {}, statuses: {} });
            bump(route, kind);
            bump(route.names, name);
            if (kind === 'refused') bump(route.refusals, name);
            route.statuses[r.status] = (route.statuses[r.status] || 0) + 1;
            const actor = route.actors[task.who] || (route.actors[task.who] = { own: 0, refused: 0, guarded: 0, error: 0, names: {}, refusals: {} });
            bump(actor, kind);
            bump(actor.names, name);
            if (kind === 'refused') bump(actor.refusals, name);
            for (const l of leaks(r, needles)) found.push(task.who + ': ' + task.method + ' ' + task.path + ' (' + task.body.name + ') to ' + r.status + ' carries ' + l.label + ' in its ' + l.where);
        }
    }));
    return { found, answered, asked, missed, expected: tasks.length, statuses, codes, guarded, cases };
}
/** The code an answer carries in its JSON body, when it has one ('' otherwise). */
function codeOf(r) {
    const text = r && typeof r.text === 'string' ? r.text : '';
    if (!text || text[0] !== '{') return '';
    try { const b = JSON.parse(text); return b && typeof b.code === 'string' ? b.code : ''; } catch { return ''; }
}
module.exports = { GET_CONCURRENCY, WRITE_CONCURRENCY, writePaths, crawlWrites, listRoutes, expand, getPaths, leaks, crawl, nextAddress, BROKEN, WELL_FORMED, BODIES, GUARD_CODES, nameOf, kindOf, contentType };
