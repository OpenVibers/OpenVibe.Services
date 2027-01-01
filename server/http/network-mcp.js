'use strict';
/**
 * POST /mcp: the OpenVibe network as one read-only MCP server (AGT-2). Revision 2025-06-18, Streamable HTTP, stateless:
 * one JSON-RPC 2.0 request (or a batch) answered once as JSON, no sessions.
 *
 *   openvibe_sites        every open site of the network: id, name, purpose, home, API, OpenAPI document, docs and MCP,
 *                         as each site's own /.well-known/agent.json says
 *   openvibe_operations   { site } → the site's documented GET operations, from its /openapi.json: path, summary, the
 *                         path and query parameters
 *   openvibe_get          { site, path, query? } → one documented GET operation, called anonymously: status, content
 *                         type and body (JSON when it is JSON), cut at 256 KB
 *   chat_archive_search   { q, scope?, ... } → the public OpenVibe.Chat archive search (plan-public-chat piece 4):
 *                         global chat, public rooms and relay logs, each message with its /logs/m/<ref> permalink
 *
 * What keeps it safe:
 *   - The sites are the Network frame's list (https origins only); a site is named by its id or host, never a URL.
 *   - A call is a GET of a path that matches one of the site's documented GET operations (its {params} filled with
 *     one path segment each), on that site's own origin. No other method, host or path.
 *   - It carries no credential: no cookie, no Authorization, nothing of the caller's. What it reads is what anyone
 *     reads. A redirect is reported, not followed.
 *   - Bounded: 15 s and 256 KB a call, 20 query keys of at most 500 characters, and the endpoint's own per-address limit
 *     (60 a minute, server/app.js). The frame, the manifests and the documents are cached for an hour.
 *   - A tool error is a result the caller can read (isError), per MCP; a bad message is a JSON-RPC error.
 */
const express = require('express');
const pkg = require('../../package.json');

const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
// MCP 2026-07-28 (stateless: the version and the method on every request, server/discover) beside the handshake era.
const mcp = require('openvibe-sdk/mcp');
const CACHE_MS = 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 15_000;
const MAX_BODY = 256 * 1024;
const MAX_TEXT = 20_000;
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

const TOOLS = [
    {
        name: 'openvibe_sites',
        title: 'OpenVibe sites',
        description: 'List every open site of the OpenVibe network with what it is for and where its API, OpenAPI document, docs and MCP server are. Use a site\'s id with openvibe_operations and openvibe_get.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'openvibe_operations',
        title: 'A site\'s operations',
        description: 'List the GET operations one OpenVibe site documents in its OpenAPI document: path template, summary, path and query parameters.',
        inputSchema: { type: 'object', properties: { site: { type: 'string', description: 'A site id or host from openvibe_sites, e.g. "deals" or "openvibe.deals"' } }, required: ['site'], additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'openvibe_get',
        title: 'Read from a site',
        description: 'Call one documented GET operation of an OpenVibe site, anonymously (public data only). The path must match a path template from openvibe_operations, with each {parameter} filled.',
        inputSchema: {
            type: 'object',
            properties: {
                site: { type: 'string', description: 'A site id or host from openvibe_sites' },
                path: { type: 'string', description: 'The full path, e.g. /api/v1/deals/hot or /api/v1/games/blackjack' },
                query: { type: 'object', description: 'Query parameters (strings, numbers or booleans)', additionalProperties: { type: ['string', 'number', 'boolean'] } },
            },
            required: ['site', 'path'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // The network's tools in two (plan §AD.26 step 2, server/http/network-code.js): every site's own MCP tools.
    {
        name: 'openvibe_search',
        title: 'Find tools across the network',
        description: 'Find tools from every OpenVibe site that serves MCP (Design, Vision, Tools, Compare …) by what you want to do ("audit a page", "check a screenshot", "dns lookup"). Answers each as a typed signature, the way openvibe_execute calls it, with its site and description. Search before you write code.',
        inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'what you want to do, in a few words' }, limit: { type: 'integer', description: 'how many tools at most (12 when left out, 30 at most)' } }, required: ['query'], additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'openvibe_execute',
        title: 'Run code over the network\'s tools',
        description: 'Run JavaScript that calls OpenVibe tools and returns only what you need (code mode). Each tool is an async function on `tools`, called with one object, the way openvibe_search shows it: `const a = await tools.design_openvibe_design_audit_page({ url: "https://example.com" }); return a.findings.filter((f) => f.severity === "high");`. Chain, loop and filter in one step; console.log lines come back too. Only the returned value (8 KB at most) reaches you. No network, files or require: only `tools`. 30 seconds and 30 calls a script. Each site sees your OpenVibe sign-in when your client sends one, and decides what you may do; without one, calls are anonymous.',
        inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'the body of an async function: use await, and return the value you need' } }, required: ['code'], additionalProperties: false },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    // Plan-public-chat-1218 piece 4: the permitted public archive search, with permalinks agents can cite.
    {
        name: 'chat_archive_search',
        title: 'Search the public chat archive',
        description: 'Search the public OpenVibe.Chat archive (global chat, public rooms and the relay logs: what people said in public on Twitch, Kick and YouTube; removed, private and opted-out messages are never returned). Returns messages with their permalink refs (/logs/m/<ref>) and a cursor for older results.',
        inputSchema: {
            type: 'object',
            properties: {
                q: { type: 'string', minLength: 1, description: 'Whole-word search words.' },
                scope: { type: 'string', enum: ['global', 'room', 'relay'], description: 'Global chat, public rooms, or relay logs (public chat on other platforms). Live channel archives are not available yet.' },
                roomSlug: { type: 'string', description: 'Standalone room slug (with scope=room or no scope).' },
                serverSlug: { type: 'string', description: 'Public server slug; required with channelSlug.' },
                channelSlug: { type: 'string', description: 'A public server channel slug (needs serverSlug; a server room, never a Live username).' },
                relayChannel: { type: 'string', minLength: 1, maxLength: 120, description: 'With scope=relay and a platform: one channel on that platform (a Twitch channel, a Kick channel).' },
                person: { type: 'string' },
                // Free-form on purpose: a platform value from an older service is forwarded unnamed, never refused here.
                platform: { type: 'string', description: 'Relay platform: twitch, kick or youtube (yt).' },
                after: { type: 'string' },
                before: { type: 'string' },
                cursor: { type: 'string' },
                order: { type: 'string', enum: ['asc', 'desc'] },
                limit: { type: 'integer', minimum: 1, maximum: 200 },
            },
            required: ['q'],
            dependentRequired: { channelSlug: ['serverSlug'], relayChannel: ['platform'] },
            dependentSchemas: { relayChannel: { required: ['scope', 'platform'], properties: { scope: { const: 'relay' } } } },
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
];

const INSTRUCTIONS = 'Use OpenVibe\'s tools: openvibe_search finds tools across every site that serves MCP, and openvibe_execute runs a short script that calls them and returns only what you need. Read the OpenVibe network: openvibe_sites lists the sites, openvibe_operations lists one site\'s documented GET operations, and openvibe_get calls one of them anonymously. chat_archive_search searches the public OpenVibe.Chat archive and returns permalinks. Only public data is reachable; nothing is written.';

const CHAT_ARCHIVE_OPTIONAL = ['scope', 'roomSlug', 'serverSlug', 'channelSlug', 'relayChannel', 'person', 'platform', 'after', 'before', 'cursor', 'order', 'limit'];
const CHAT_ARCHIVE_ALLOWED = new Set(['q', ...CHAT_ARCHIVE_OPTIONAL]);
/** The public archive search query, checked before Chat is asked (the same rules as openvibe-sdk/chat's MCP tool). */
function chatArchiveQuery(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'chat_archive_search needs an object of search filters.' };
    for (const key of Object.keys(args)) if (!CHAT_ARCHIVE_ALLOWED.has(key)) return { error: `Unknown chat_archive_search field "${String(key).slice(0, 40)}".` };
    if (typeof args.q !== 'string' || !args.q.trim() || args.q.length > 500) return { error: 'chat_archive_search needs { q }: what to search for, at most 500 characters.' };
    const clean = { q: args.q.trim() };
    for (const key of CHAT_ARCHIVE_OPTIONAL) {
        const value = args[key];
        if (value === undefined) continue;   // genuine omission; explicit null/false are wrong types, never dropped
        if (key === 'limit') {
            if (!Number.isInteger(value) || value < 1 || value > 200) return { error: 'limit must be an integer from 1 to 200.' };
            clean.limit = value;
            continue;
        }
        if (typeof value !== 'string' || !value.length || value.length > 500) return { error: `${key} must be a short non-empty string.` };
        clean[key] = value;
    }
    if (clean.scope !== undefined && !['global', 'room', 'relay'].includes(clean.scope)) return { error: 'scope must be global, room or relay; Live channel archives are not available yet.' };
    if (clean.order !== undefined && !['asc', 'desc'].includes(clean.order)) return { error: 'order must be asc or desc.' };
    const roomGiven = ['roomSlug', 'serverSlug', 'channelSlug'].some((key) => clean[key] !== undefined);
    if (clean.scope === 'relay' && roomGiven) return { error: 'Relay scope cannot be combined with room filters.' };
    if (clean.relayChannel !== undefined && (clean.scope !== 'relay' || !clean.platform || !clean.platform.trim() || !clean.relayChannel.trim() || clean.relayChannel.length > 120)) {
        return { error: 'relayChannel needs scope=relay, a platform and a channel of 1 to 120 characters.' };
    }
    if (clean.scope === 'global' && roomGiven) return { error: 'room filters need scope=room or no scope, not scope=global.' };
    if (clean.roomSlug && clean.serverSlug) return { error: 'roomSlug names a standalone room; pair serverSlug with channelSlug instead.' };
    if (clean.channelSlug && !clean.serverSlug) return { error: 'channelSlug needs serverSlug.' };
    return { query: clean };
}

const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
/**
 * Legacy MCP content text. A cut JSON string is not usable (it loses cursors and later items), so an oversized
 * answer falls back to compact JSON, and if that is still too long to a valid JSON envelope pointing at
 * structuredContent. Tools whose legal result can be larger than the generic text budget (the public archive page)
 * pass `whole`, which keeps the complete compact JSON text.
 */
const toolText = (value, { compact = false, whole = false } = {}) => {
    const s = compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
    if (whole || s.length <= MAX_TEXT) return s;
    const c = JSON.stringify(value);
    if (c.length <= MAX_TEXT) return c;
    return JSON.stringify({
        truncated: true,
        note: `The answer is larger than ${MAX_TEXT} characters; read structuredContent for the whole answer.`,
        preview: c.slice(0, MAX_TEXT - 240),
    });
};
const fail = (id, message) => result(id, { content: [{ type: 'text', text: message }], isError: true });

function createNetworkMcp({ config, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, runCode } = {}) {
    const networkUrl = String((config && config.network && config.network.url) || 'https://openvibe.network').replace(/\/+$/, '');
    const cache = new Map();   // key → { at, value }

    async function cached(key, load) {
        const hit = cache.get(key);
        if (hit && now() - hit.at < CACHE_MS) return hit.value;
        try {
            const value = await load();
            cache.set(key, { at: now(), value });
            return value;
        } catch (err) {
            if (hit) return hit.value;   // the last good answer outlives a failed refresh
            throw err;
        }
    }

    async function getJson(url, ms = 8000) {
        const r = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe network MCP (openvibe.services)' }, redirect: 'manual', signal: AbortSignal.timeout(ms) });
        if (r.status !== 200) throw new Error(`${new URL(url).host} answered ${r.status}`);
        return await r.json();
    }

    /** The Network frame's site origins (cached once an hour): never waits on any site's agent manifest. */
    const frameOrigins = () => cached('frame-origins', async () => {
        const frame = await getJson(`${networkUrl}/api/frame`);
        return [...new Set((frame.nav || []).map((x) => x && x.url).filter((u) => typeof u === 'string' && /^https:\/\/[^/]+/.test(u)).map((u) => new URL(u).origin))].sort();
    });

    /** The network's open sites: origin by id and by host. */
    const sites = () => cached('sites', async () => {
        const origins = await frameOrigins();
        const list = await Promise.all(origins.map(async (origin) => {
            let m = null;
            try { m = await getJson(`${origin}/.well-known/agent.json`); } catch { /* a site without a manifest is still listed */ }
            const host = new URL(origin).host;
            const sameOrigin = (u) => { try { return u && new URL(u, origin).origin === origin ? new URL(u, origin).href : null; } catch { return null; } };
            return {
                id: (m && typeof m.id === 'string' && m.id) || host, host, origin,
                name: (m && m.name) || host, purpose: (m && m.purpose) || null,
                api: sameOrigin(m && m.api), openapi: sameOrigin(m && m.openapi) || `${origin}/openapi.json`,
                docs: (m && m.docs) || null, mcp: (m && m.mcp && m.mcp.url) || null,
            };
        }));
        return list;
    });

    const code = require('./network-code').createNetworkCode({ sites, cached, fetchImpl, ...(runCode ? { runCode } : {}) });

    async function siteOf(name) {
        const key = String(name || '').trim().toLowerCase();
        if (!key) return null;
        return (await sites()).find((s) => s.id.toLowerCase() === key || s.host === key) || null;
    }

    /** A site's documented GET operations, with each one's full path (the document's server path prefix included). */
    const operations = (site) => cached(`ops:${site.origin}`, async () => {
        const doc = await getJson(site.openapi, 10000);
        let prefix = '';
        const server = Array.isArray(doc.servers) && doc.servers[0] && doc.servers[0].url;
        if (server) {
            try {
                const u = new URL(server, site.origin);
                if (u.origin === site.origin) prefix = u.pathname.replace(/\/+$/, '');
            } catch { /* a relative or odd server URL: the paths stand alone */ }
        }
        const ops = [];
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const op = item && item.get;
            if (!op) continue;
            const vis = [].concat(op['x-openvibe-visibility'] || []);
            if (vis.length && vis.every((v) => v === 'internal')) continue;
            const params = [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])];
            const full = `${prefix}${p.startsWith('/') ? p : `/${p}`}`;
            ops.push({
                path: full, summary: op.summary || op.description || null,
                path_params: [...full.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]),
                query_params: params.filter((q) => q && q.in === 'query' && q.name).map((q) => q.name),
            });
        }
        ops.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return ops;
    });

    /** The documented operation a concrete path matches, or null: an exact path before a template, fewer {params} first. */
    function matchOperation(ops, path) {
        for (const op of [...ops].sort((a, b) => a.path_params.length - b.path_params.length)) {
            const re = new RegExp(`^${op.path.split(/\{[^}]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/?#]+')}$`);
            if (re.test(path)) return op;
        }
        return null;
    }

    async function readCapped(r) {
        const reader = r.body && r.body.getReader ? r.body.getReader() : null;
        if (!reader) { const t = await r.text(); return { text: t.slice(0, MAX_BODY), truncated: t.length > MAX_BODY }; }
        const chunks = []; let size = 0; let truncated = false;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > MAX_BODY) { chunks.push(value.slice(0, value.length - (size - MAX_BODY))); truncated = true; await reader.cancel().catch(() => {}); break; }
            chunks.push(value);
        }
        return { text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8'), truncated };
    }

    async function callGet(args) {
        const site = await siteOf(args.site);
        if (!site) return { error: `No open OpenVibe site is called "${String(args.site || '').slice(0, 80)}": see openvibe_sites.` };
        const path = String(args.path || '');
        if (!/^\/[^?#\s\\]*$/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path) || /%2e|%2f|%5c/i.test(path)) return { error: 'The path is one absolute path with no query, no fragment and no dot segments.' };
        const ops = await operations(site);
        const op = matchOperation(ops, path);
        if (!op) return { error: `${site.id} documents no GET operation at ${path.slice(0, 200)}: see openvibe_operations.` };
        const q = args.query == null ? {} : args.query;
        if (typeof q !== 'object' || Array.isArray(q)) return { error: 'query is an object of strings, numbers or booleans.' };
        const entries = Object.entries(q);
        if (entries.length > 20) return { error: 'At most 20 query parameters.' };
        const search = new URLSearchParams();
        for (const [k, v] of entries) {
            if (!/^[A-Za-z0-9_.\-[\]]{1,64}$/.test(k) || !['string', 'number', 'boolean'].includes(typeof v) || String(v).length > 500) return { error: `The query parameter "${k.slice(0, 64)}" is not a short string, number or boolean.` };
            search.append(k, String(v));
        }
        const url = `${site.origin}${path}${entries.length ? `?${search}` : ''}`;
        let r;
        try {
            r = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json, text/plain;q=0.8, */*;q=0.1', 'User-Agent': 'OpenVibe network MCP (openvibe.services)' }, redirect: 'manual', signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
        } catch (err) {
            return { error: `${site.id} did not answer (${err && err.name === 'TimeoutError' ? 'it took more than 15 s' : 'the connection failed'}).` };
        }
        const type = String(r.headers.get('content-type') || '');
        if (r.status >= 300 && r.status < 400) return { value: { site: site.id, url, status: r.status, location: r.headers.get('location') || null } };
        const { text, truncated } = await readCapped(r);
        let body = text;
        if (/json/i.test(type) && !truncated) { try { body = JSON.parse(text); } catch { /* the text stands */ } }
        return { value: { site: site.id, url, operation: op.path, status: r.status, content_type: type || null, truncated, body } };
    }

    /** Search Chat's public archive anonymously and return each message with a citable permalink. */
    async function callChatArchiveSearch(args) {
        const parsed = chatArchiveQuery(args);
        if (parsed.error) return { error: parsed.error };
        // Resolve Chat's canonical host straight from the Network frame: no agent-manifest discovery (slow or
        // failing manifests for Chat or any unrelated site) can block a healthy archive.
        const origins = await frameOrigins();
        const origin = origins.find((o) => { try { const h = new URL(o).hostname.toLowerCase().replace(/^www\./, ''); return h === 'openvibe.chat'; } catch { return false; } });
        if (!origin) return { error: 'Chat is not an open site in the network list.' };
        const search = new URLSearchParams();
        for (const key of ['q', ...CHAT_ARCHIVE_OPTIONAL]) if (parsed.query[key] !== undefined) search.append(key, String(parsed.query[key]));
        const url = `${origin}/api/v1/archive/search?${search}`;
        let r;
        try {
            r = await fetchImpl(url, {
                method: 'GET',
                headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe network MCP (openvibe.services)' },
                redirect: 'manual',
                signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
            });
        } catch (err) {
            return { error: `Chat did not answer (${err && err.name === 'TimeoutError' ? 'it took more than 15 s' : 'the connection failed'}).` };
        }
        if (r.status >= 300 && r.status < 400) return { error: `Chat's archive redirected (${r.status}); refusing to follow.` };
        const { text, truncated } = await readCapped(r);
        if (truncated) return { error: 'Chat\'s archive answer was too large.' };
        let body = null;
        try { body = JSON.parse(text); } catch { /* reported below */ }
        if (r.status !== 200 || !body || body.ok !== true || !Array.isArray(body.messages)) {
            const detail = body && typeof body.error === 'string' && body.error ? body.error : `Chat's archive answered ${r.status}`;
            return { error: detail.slice(0, 300) };
        }
        const messages = body.messages
            .filter((m) => m && typeof m === 'object' && typeof m.ref === 'string')
            .map((m) => ({ ...m, permalink: `${origin}/logs/m/${encodeURIComponent(m.ref)}` }));
        return { value: { messages, nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null } };
    }

    async function callTool(id, params, req = null) {
        const name = params.name;
        const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
        try {
            if (name === 'openvibe_search') {
                if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 300) return fail(id, 'openvibe_search needs { query }: what you want to do, in a few words');
                const found = await code.search(args.query, args.limit);
                return result(id, { content: [{ type: 'text', text: toolText(found) }], structuredContent: found, isError: false });
            }
            if (name === 'openvibe_execute') {
                if (typeof args.code !== 'string' || !args.code.trim() || args.code.length > 20000) return fail(id, 'openvibe_execute needs { code }: the body of an async function, at most 20,000 characters');
                const auth = req && typeof req.get === 'function' ? req.get('authorization') || null : null;
                const ran = await code.execute(args.code, { auth, caller: (req && req.ip) || 'anonymous' });
                const out = ran.ok ? { result: ran.value, logs: ran.logs || [], calls: ran.calls || 0 } : { error: ran.error, logs: ran.logs || [], calls: ran.calls || 0 };
                return result(id, { content: [{ type: 'text', text: toolText(out) }], structuredContent: out, isError: !ran.ok });
            }
            if (name === 'openvibe_sites') {
                const list = (await sites()).map(({ origin, ...s }) => s);
                return result(id, { content: [{ type: 'text', text: toolText(list) }], structuredContent: { sites: list }, isError: false });
            }
            if (name === 'openvibe_operations') {
                const site = await siteOf(args.site);
                if (!site) return fail(id, `No open OpenVibe site is called "${String(args.site || '').slice(0, 80)}": see openvibe_sites.`);
                const ops = await operations(site);
                const value = { site: site.id, openapi: site.openapi, operations: ops };
                return result(id, { content: [{ type: 'text', text: toolText(value) }], structuredContent: value, isError: false });
            }
            if (name === 'openvibe_get') {
                const out = await callGet(args);
                if (out.error) return fail(id, out.error);
                return result(id, { content: [{ type: 'text', text: toolText(out.value) }], structuredContent: out.value, isError: out.value.status >= 400 });
            }
            if (name === 'chat_archive_search') {
                const out = await callChatArchiveSearch(args);
                if (out.error) return fail(id, out.error);
                // A legal 50+ message page is larger than MAX_TEXT: keep the legacy text complete, valid JSON so its
                // nextCursor and every permalink survive (modern clients also get structuredContent).
                return result(id, { content: [{ type: 'text', text: toolText(out.value, { compact: true, whole: true }) }], structuredContent: out.value, isError: false });
            }
        } catch (err) {
            log.warn && log.warn(`[network-mcp] ${name}: ${String((err && err.message) || err).slice(0, 200)}`);
            return fail(id, 'The network could not be read just now; try again in a minute.');
        }
        return error(id, -32602, 'Unknown tool');
    }

    const SERVER_INFO = { name: 'openvibe-network', title: 'The OpenVibe network', version: pkg.version };
    /** A 2026-07-28 request: headers checked against the body, every result complete, the tool list cacheable. */
    async function handleModern(msg, params, req) {
        const bad = mcp.checkRequest({ header: (n) => req.get(n), method: msg.method, params });
        if (bad) return { answer: { jsonrpc: '2.0', id: msg.id, error: bad.error }, status: bad.status };
        if (msg.method === 'server/discover') {
            return { answer: result(msg.id, mcp.discoverResult({ serverInfo: SERVER_INFO, capabilities: { tools: {} }, instructions: INSTRUCTIONS, versions: [...mcp.MODERN_VERSIONS, ...SUPPORTED_VERSIONS] })) };
        }
        // The same tools for everyone: a public list, kept an hour.
        if (msg.method === 'tools/list') return { answer: result(msg.id, mcp.listResult('tools', TOOLS, { cacheScope: 'public', ttlMs: 3600000 })) };
        if (msg.method === 'tools/call') {
            const a = await callTool(msg.id, params, req);
            if (a && a.result) a.result = mcp.complete(a.result);
            return { answer: a };
        }
        const nf = mcp.methodNotFound(msg.method);
        return { answer: { jsonrpc: '2.0', id: msg.id, error: nf.error }, status: nf.status };
    }

    async function handleMessage(msg, req) {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(null, -32600, 'Invalid Request');
        const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
        if (hasId && !validId(msg.id)) return error(null, -32600, 'Invalid Request');
        if (!hasId || msg.method.startsWith('notifications/')) return null;   // a notification has no answer
        const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
        if (req && mcp.requestVersion(params)) return handleModern(msg, params, req);
        switch (msg.method) {
            case 'initialize':
                return result(msg.id, {
                    protocolVersion: SUPPORTED_VERSIONS.has(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: SERVER_INFO,
                    instructions: INSTRUCTIONS,
                });
            case 'ping': return result(msg.id, {});
            case 'tools/list': return result(msg.id, { tools: TOOLS });
            case 'tools/call': return await callTool(msg.id, params, req);
            default: return error(msg.id, -32601, 'Method not found');
        }
    }

    const router = express.Router();
    const json = express.json({ limit: '64kb', type: ['application/json', 'application/*+json'], strict: false });
    // MCP clients in a browser exist: anonymous only, so `*` gives nothing away.
    router.use('/mcp', (_req, res, next) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store'); next(); });
    router.options('/mcp', (_req, res) => {
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Mcp-Protocol-Version, Mcp-Method, Mcp-Name');
        res.setHeader('Access-Control-Max-Age', '600');
        res.status(204).end();
    });
    router.get('/mcp', (_req, res) => res.set('Allow', 'POST, OPTIONS').status(405).json(error(null, -32000, 'POST a JSON-RPC message; this server streams nothing')));
    router.post('/mcp', json, async (req, res, next) => {
        try {
            const version = req.get('mcp-protocol-version');
            // A 2026-07-28 version is checked against the body per request (handleModern); an unknown one is refused here.
            if (version && !SUPPORTED_VERSIONS.has(version) && !mcp.MODERN_VERSIONS.includes(version)) return res.status(400).json(error(null, -32600, 'Unsupported protocol version'));
            const body = req.body;
            if (!body || typeof body !== 'object' || (Array.isArray(body) && !body.length)) return res.json(error(null, -32600, 'Invalid Request'));
            if (Array.isArray(body) && body.length > 20) return res.json(error(null, -32600, 'At most 20 messages in a batch'));
            const answers = [];
            let status = 200;
            for (const msg of Array.isArray(body) ? body : [body]) {
                const out = await handleMessage(msg, Array.isArray(body) ? null : req);
                const a = out && out.answer !== undefined ? out.answer : out;
                if (out && out.status && !Array.isArray(body)) status = out.status;   // 2026-07-28: a refusal is a 400, an unknown method a 404
                if (a) answers.push(a);
            }
            if (!answers.length) return res.status(202).end();
            return res.status(status).json(Array.isArray(body) ? answers : answers[0]);
        } catch (err) { return next(err); }
    });
    return router;
}

module.exports = { createNetworkMcp, TOOLS };
