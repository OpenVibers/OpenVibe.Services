'use strict';
// Plan-public-chat-1218 piece 4: the public archive search MCP tool on the network server. It is anonymous,
// only calls the Chat origin from the Network frame, validates the archive filters before asking, refuses
// unknown fields, and returns each public message with a citable /logs/m/<ref> permalink.
//   node test/network-mcp-chat-archive.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { createNetworkMcp, TOOLS } = require('../server/http/network-mcp');

const calls = [];
// Built without naming it: a platform value from an older service, and the removed platform's name.
const LEGACY_PLATFORM = 'r' + 's';
const REMOVED_NAME = ['robot', 'streamer'].join('');
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
async function fakeFetch(url, opts = {}) {
    calls.push({ url: String(url), opts });
    const u = new URL(url);
    if (u.href === 'https://openvibe.network/api/frame') return json({ nav: [{ url: 'https://openvibe.chat/' }, { url: 'https://openvibe.deals/' }] });
    if (u.host === 'openvibe.chat' && u.pathname === '/.well-known/agent.json') {
        return json({ id: 'chat', name: 'OpenVibe.Chat', purpose: 'Chat.', home: 'https://openvibe.chat', api: '/api/v1' });
    }
    if (u.host === 'openvibe.deals' && u.pathname === '/.well-known/agent.json') {
        return json({ id: 'deals', name: 'OpenVibe.Deals', purpose: 'Deals.', home: 'https://openvibe.deals', api: '/api/v1', openapi: 'https://openvibe.deals/openapi.json' });
    }
    if (u.origin === 'https://openvibe.chat' && u.pathname === '/api/v1/archive/search') {
        const q = u.searchParams.get('q');
        if (q === 'throw') throw new Error('socket closed');
        if (q === 'redirect') return new Response(null, { status: 301, headers: { location: 'https://elsewhere.example/' } });
        if (q === 'badjson') return new Response('not json', { status: 200, headers: { 'content-type': 'text/plain' } });
        if (q === 'fail') return json({ ok: false, error: 'Archive unavailable' }, 503);
        if (q === 'huge') return new Response('x'.repeat(300 * 1024), { status: 200, headers: { 'content-type': 'application/json' } });
        if (q === 'legacyplatform') return json({
            ok: true,
            messages: [
                { ref: 'old1', source: 'log', scope: 'relay', relayChannel: { platform: LEGACY_PLATFORM, id: '1234' }, author: { name: 'alex' }, text: 'refund old', timestamp: '2026-12-17T10:02:00.000Z' },
            ],
            nextCursor: null,
        });
        if (q === 'many') return json({
            ok: true,
            messages: Array.from({ length: 50 }, (_, i) => ({
                ref: `m${i}`, source: 'chat', scope: 'global', author: { name: 'alex' },
                text: `refund please ${'refund '.repeat(60)}${i}`, timestamp: '2026-12-17T10:00:00.000Z', editedAt: null, replyToRef: null,
            })),
            nextCursor: 'cur_50',
        });
        return json({
            ok: true,
            messages: [
                { ref: 'c42', source: 'chat', scope: 'global', author: { name: 'alex' }, text: 'refund please', timestamp: '2026-12-17T10:00:00.000Z', editedAt: null, replyToRef: null },
                { ref: 'l9001', source: 'log', scope: 'relay', relayChannel: { platform: 'twitch', id: 'somechannel' }, author: { name: 'alex' }, text: 'refund shipped', timestamp: '2026-12-17T10:01:00.000Z' },
            ],
            nextCursor: 'cur_2',
        });
    }
    return json({ error: 'not found' }, 404);
}

(async () => {
    const app = express().use(createNetworkMcp({ config: { network: { url: 'https://openvibe.network' } }, fetchImpl: fakeFetch, log: { warn() {} } }));
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const rpc = async (body, headers = {}) => {
        const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return r.status === 202 ? null : await r.json();
    };
    const call = async (args, headers = {}) => (await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'chat_archive_search', arguments: args } }, headers)).result;
    const chatCalls = () => calls.filter((c) => c.url.startsWith('https://openvibe.chat/api/v1/archive/search'));
    try {
        const tool = TOOLS.find((t) => t.name === 'chat_archive_search');
        assert.ok(tool, 'the public archive search tool is listed');
        assert.deepStrictEqual(tool.inputSchema.required, ['q']);
        assert.strictEqual(tool.inputSchema.additionalProperties, false);
        assert.deepStrictEqual(tool.inputSchema.properties.scope.enum, ['global', 'room', 'relay']);
        assert.strictEqual(Object.hasOwn(tool.inputSchema.properties, 'channel'), false, 'no Live channel filter is offered');
        assert.deepStrictEqual(tool.inputSchema.dependentRequired, { channelSlug: ['serverSlug'], relayChannel: ['platform'] });
        assert.deepStrictEqual(tool.inputSchema.dependentSchemas, { relayChannel: { required: ['scope', 'platform'], properties: { scope: { const: 'relay' } } } });

        // A legal 50-message page can be larger than the generic text budget: legacy text must stay complete valid
        // JSON so its cursor and later permalinks are not lost.
        const manyLegacy = await call({ q: 'many' });
        assert.strictEqual(manyLegacy.isError, false, JSON.stringify(manyLegacy));
        assert.ok(manyLegacy.content[0].text.length > 20000, 'the fixture is larger than the generic text budget');
        const legacyMany = JSON.parse(manyLegacy.content[0].text);
        assert.strictEqual(legacyMany.messages.length, 50, 'every message is in the legacy text');
        assert.strictEqual(legacyMany.nextCursor, 'cur_50', 'paging survives in the legacy text');
        assert.strictEqual(legacyMany.messages[49].permalink, 'https://openvibe.chat/logs/m/m49', 'later permalinks survive');
        assert.strictEqual(manyLegacy.structuredContent.messages.length, 50);
        assert.strictEqual(manyLegacy.structuredContent.nextCursor, 'cur_50');

        const ok = await call({ q: 'refund', scope: 'relay', platform: 'twitch', relayChannel: 'somechannel', limit: 5 }, { authorization: 'Bearer tok-person-0123456789' });
        assert.strictEqual(ok.isError, false, JSON.stringify(ok));
        assert.strictEqual(ok.structuredContent.messages.length, 2);
        assert.strictEqual(ok.structuredContent.nextCursor, 'cur_2');
        assert.deepStrictEqual(ok.structuredContent.messages.map((m) => m.permalink), [
            'https://openvibe.chat/logs/m/c42',
            'https://openvibe.chat/logs/m/l9001',
        ], 'every result carries a citable permalink');
        assert.strictEqual(ok.structuredContent.messages[0].text, 'refund please', 'the message fields pass through');
        const sent = chatCalls()[chatCalls().length - 1];
        const u = new URL(sent.url);
        assert.strictEqual(u.origin + u.pathname, 'https://openvibe.chat/api/v1/archive/search');
        assert.deepStrictEqual(Object.fromEntries(u.searchParams), { q: 'refund', scope: 'relay', relayChannel: 'somechannel', platform: 'twitch', limit: '5' });
        assert.strictEqual(sent.opts.method, 'GET');
        assert.ok(!('Authorization' in (sent.opts.headers || {})) && !('authorization' in (sent.opts.headers || {})) && !('cookie' in (sent.opts.headers || {})), 'anonymous: the caller credential is never sent');
        assert.strictEqual(sent.opts.redirect, 'manual');

        // The other relay platforms still work, nothing in the tool listing names the removed platform,
        // and a legacy platform value from an older service is accepted unnamed, never an error.
        const toolText = JSON.stringify(tool);
        assert.ok(!new RegExp(REMOVED_NAME, 'i').test(toolText), 'the tool listing does not name the removed platform');
        assert.ok(!new RegExp(`\\b${LEGACY_PLATFORM}\\b`).test(toolText), 'the tool listing does not name the removed platform id');
        assert.match(tool.description, /Twitch/);
        assert.match(tool.description, /Kick/);
        assert.match(tool.description, /YouTube/);
        assert.match(tool.inputSchema.properties.platform.description, /twitch, kick or youtube \(yt\)/);
        for (const platform of ['twitch', 'kick', 'youtube', 'yt']) {
            const out = await call({ q: 'refund', scope: 'relay', platform, relayChannel: 'somechannel' });
            assert.strictEqual(out.isError, false, `${platform}: ${JSON.stringify(out)}`);
            assert.strictEqual(out.structuredContent.messages.length, 2, platform);
            const forwarded = new URL(chatCalls()[chatCalls().length - 1].url);
            assert.strictEqual(forwarded.searchParams.get('platform'), platform, platform);
        }
        const legacyIn = await call({ q: 'refund', scope: 'relay', platform: LEGACY_PLATFORM, relayChannel: '1234' });
        assert.strictEqual(legacyIn.isError, false, 'a legacy platform value is accepted');
        assert.strictEqual(new URL(chatCalls()[chatCalls().length - 1].url).searchParams.get('platform'), LEGACY_PLATFORM, 'a legacy platform value is forwarded unnamed');
        const legacyOut = await call({ q: 'legacyplatform', scope: 'relay', platform: LEGACY_PLATFORM, relayChannel: '1234' });
        assert.strictEqual(legacyOut.isError, false, 'a legacy platform message is accepted');
        assert.strictEqual(legacyOut.structuredContent.messages[0].relayChannel.platform, LEGACY_PLATFORM, 'a legacy platform message passes through');
        assert.strictEqual(legacyOut.structuredContent.messages[0].permalink, 'https://openvibe.chat/logs/m/old1');

        // Validation refuses before asking Chat (the same rules as openvibe-sdk/chat's MCP tool).
        const before = chatCalls().length;
        for (const [args, why] of [
            [{}, 'q is required'],
            [{ q: '   ' }, 'q is blank'],
            [{ q: 'hello', scope: 'channel' }, 'Live channel scope is not supported'],
            [{ q: 'hello', scope: 'nope' }, 'scope is an allowed value'],
            [{ q: 'hello', order: 'up' }, 'order is asc or desc'],
            [{ q: 'hello', limit: 0 }, 'limit is at least 1'],
            [{ q: 'hello', limit: 201 }, 'limit is at most 200'],
            [{ q: 'hello', limit: 1.5 }, 'limit is an integer'],
            [{ q: 'hello', roomSlug: 'builders', serverSlug: 'open-lab' }, 'a room slug and server slug are not one filter'],
            [{ q: 'hello', channelSlug: 'general' }, 'channelSlug needs serverSlug'],
            [{ q: 'hello', relayChannel: '1234' }, 'relayChannel needs scope relay'],
            [{ q: 'hello', scope: 'relay', relayChannel: '1234' }, 'relayChannel needs a platform'],
            [{ q: 'hello', scope: 'relay', platform: 'kick', relayChannel: 'x'.repeat(121) }, 'relayChannel is at most 120 characters'],
            [{ q: 'hello', scope: 'relay', platform: 'kick', relayChannel: 'somechannel', roomSlug: 'builders' }, 'relay scope cannot mix with room filters'],
            [{ q: 'hello', scope: 'global', roomSlug: 'builders' }, 'global scope cannot mix with room filters'],
            [{ q: 'hello', channel: 'alice' }, 'an unknown field is refused'],
            [{ q: 'hello', ignored: 'x' }, 'an unknown field is refused'],
            [{ q: 'hello', scope: 42 }, 'a field of the wrong type is refused'],
            [{ q: 'hello', scope: null }, 'explicit null is a wrong type, not an omission'],
            [{ q: 'hello', order: false }, 'explicit false is a wrong type, not an omission'],
            [{ q: 'hello', roomSlug: null }, 'explicit null roomSlug is refused'],
            [{ q: 'hello', limit: null }, 'explicit null limit is refused'],
            [{ q: 'hello', platform: false }, 'explicit false platform is refused'],
            [{ q: 'hello', relayChannel: true }, 'a boolean relayChannel is refused'],
        ]) {
            const out = await call(args);
            assert.strictEqual(out.isError, true, why);
        }
        assert.strictEqual(chatCalls().length, before, 'validation failures never contact Chat');

        // Chat answers and outages are MCP tool errors, never crashes or redirects followed.
        for (const [q, expected] of [
            ['fail', /Archive unavailable/],
            ['redirect', /redirected/],
            ['badjson', /answered 200/],
            ['throw', /did not answer/],
            ['huge', /too large/],
        ]) {
            const out = await call({ q });
            assert.strictEqual(out.isError, true, q);
            assert.match(out.content[0].text, expected, q);
        }
        assert.ok(!calls.some((c) => c.url.startsWith('https://elsewhere.example')), 'redirects are never followed');

        // The streamable-HTTP modern era wraps the same tool result as complete.
        const mcpKit = require('openvibe-sdk/mcp');
        const built = mcpKit.modernRequest({ id: 50, method: 'tools/call', params: { name: 'chat_archive_search', arguments: { q: 'hello' } }, clientInfo: { name: 'test', version: '1' } });
        const modern = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...built.headers }, body: JSON.stringify(built.body) });
        const modernBody = await modern.json();
        assert.deepStrictEqual([modern.status, modernBody.result.resultType, modernBody.result.isError], [200, 'complete', false]);
        assert.strictEqual(modernBody.result.structuredContent.messages[0].permalink, 'https://openvibe.chat/logs/m/c42');
        const builtMany = mcpKit.modernRequest({ id: 51, method: 'tools/call', params: { name: 'chat_archive_search', arguments: { q: 'many' } }, clientInfo: { name: 'test', version: '1' } });
        const modernMany = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...builtMany.headers }, body: JSON.stringify(builtMany.body) });
        const modernManyBody = await modernMany.json();
        assert.deepStrictEqual([modernMany.status, modernManyBody.result.resultType, modernManyBody.result.isError], [200, 'complete', false]);
        const modernManyText = JSON.parse(modernManyBody.result.content[0].text);
        assert.strictEqual(modernManyText.messages.length, 50, 'modern text carries the complete page too');
        assert.strictEqual(modernManyText.nextCursor, 'cur_50');
        assert.strictEqual(modernManyText.messages[49].permalink, 'https://openvibe.chat/logs/m/m49');
        assert.deepStrictEqual([modernManyBody.result.structuredContent.messages.length, modernManyBody.result.structuredContent.nextCursor], [50, 'cur_50']);

        // A failing Chat agent manifest is never consulted for the archive: the canonical host comes from the frame.
        const manifestDownCalls = [];
        const manifestDownFetch = async (url, opts = {}) => {
            manifestDownCalls.push(String(url));
            const u = new URL(url);
            if (u.host === 'openvibe.chat' && u.pathname === '/.well-known/agent.json') return json({ error: 'manifest down' }, 503);
            return fakeFetch(url, opts);
        };
        const app2 = express().use(createNetworkMcp({ config: { network: { url: 'https://openvibe.network' } }, fetchImpl: manifestDownFetch, log: { warn() {} } }));
        const server2 = await new Promise((resolve) => { const s = http.createServer(app2).listen(0, '127.0.0.1', () => resolve(s)); });
        try {
            const base2 = `http://127.0.0.1:${server2.address().port}`;
            const r = await fetch(`${base2}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'chat_archive_search', arguments: { q: 'refund' } } }) });
            const out = await r.json();
            assert.strictEqual(out.result.isError, false, JSON.stringify(out));
            assert.strictEqual(out.result.structuredContent.messages[0].permalink, 'https://openvibe.chat/logs/m/c42');
            assert.ok(!manifestDownCalls.some((u) => u.includes('/.well-known/agent.json')), 'no agent manifest was fetched');
            assert.ok(manifestDownCalls.some((u) => u.startsWith('https://openvibe.chat/api/v1/archive/search?q=refund')), 'the healthy archive was reached');
        } finally { server2.close(); }
        // Cold and refreshed: a slow Chat or unrelated Deals manifest must never delay a healthy archive; the host
        // comes straight from the Network frame, and no manifest is fetched by chat_archive_search.
        {
            let clock = 1_700_000_000_000;
            let frameCalls = 0, manifestCalls = 0;
            const stalled = (url, opts = {}) => {
                const u = new URL(url);
                if (u.pathname === '/.well-known/agent.json') { manifestCalls++; return new Promise(() => {}); }
                if (u.href === 'https://openvibe.network/api/frame') frameCalls++;
                return fakeFetch(url, opts);
            };
            const app3 = express().use(createNetworkMcp({ config: { network: { url: 'https://openvibe.network' } }, fetchImpl: stalled, now: () => clock, log: { warn() {} } }));
            const server3 = await new Promise((resolve) => { const s = http.createServer(app3).listen(0, '127.0.0.1', () => resolve(s)); });
            try {
                const base3 = `http://127.0.0.1:${server3.address().port}/mcp`;
                const hit = async () => (await (await fetch(base3, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'chat_archive_search', arguments: { q: 'refund' } } }) })).json()).result;
                const cold = await hit();
                assert.strictEqual(cold.isError, false, JSON.stringify(cold));
                assert.strictEqual(cold.structuredContent.messages[0].permalink, 'https://openvibe.chat/logs/m/c42');
                clock += 60 * 60 * 1000 + 1;   // expire the frame cache: refresh path
                const fresh = await hit();
                assert.strictEqual(fresh.isError, false, JSON.stringify(fresh));
                assert.strictEqual(fresh.structuredContent.messages[0].permalink, 'https://openvibe.chat/logs/m/c42');
                assert.strictEqual(frameCalls, 2, 'frame fetched on cold and refresh');
                assert.strictEqual(manifestCalls, 0, 'no agent manifest is needed for the archive');
            } finally { server3.close(); }
        }
        console.log('network mcp chat archive: ok');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
