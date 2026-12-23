'use strict';
/**
 * Webhook signature verification, v2 only (v1 was retired on 2026-09-28, shim C-61): correct against
 * independent HMACs, rejects tampering, wrong secrets, lengths and malformed headers, applies the
 * ±300 s window exactly as openvibe-sdk's parseDelivery(..., { requireV2: true }) does, refuses a
 * delivery that carries only the retired v1 header, compares in constant time
 * (crypto.timingSafeEqual), and sample deliveries carry v2 only, which the SDK receiver accepts.
 * The no-JS path works through the server and offers no v1 field. The page puts both jump links above a closed
 * "How signing works" fold (#488) that is as wide as the forms (760 px), on the page and on both no-JS answers.
 */
const assert = require('assert');
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const { verifyDeliveryV2, parseDelivery } = require('openvibe-sdk/events');
const webhooks = require('../server/domain/webhooks');
const { boot, check, done } = require('./helpers/boot');

/** A value in the retired v1 format (sha256=<HMAC of the body alone>): the tester must ignore it. */
const hmacV1 = (body, secret) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

(async () => {
    const secret = 'whsec_' + crypto.randomBytes(16).toString('hex');
    const body = JSON.stringify({ event: { event_id: contracts.ids.newId('event'), event_type: 'network.app.created', version: 1, source: 'network', actor: { type: 'system', id: 'network' }, timestamp: new Date().toISOString(), subject: { type: 'app', id: 'app_1' }, payload: {} } });

    // A clock 0.7 s into a second: ages are whole seconds, the window is checked on the exact time.
    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = nowSec * 1000 + 700;
    const v2 = (b, sec, ts) => `t=${ts},v2=${crypto.createHmac('sha256', sec).update(`${ts}.${b}`).digest('hex')}`;

    await check('v2: a fresh, correct signature is accepted (independent HMAC of "<t>.<raw body>")', async () => {
        const v = webhooks.inspect({ rawBody: body, signatureV2: v2(body, secret, nowSec), timestamp: String(nowSec), secret, now: nowMs });
        assert.strictEqual(v.accepted, true);
        assert.strictEqual(v.v2.valid, true);
        assert.strictEqual(v.v2.signatureValid, true);
        assert.strictEqual(v.v2.withinWindow, true);
        assert.strictEqual(v.v2.timestampsAgree, true);
        assert.strictEqual(v.v2.timestamp, nowSec);
        assert.strictEqual(v.v2.expected, v2(body, secret, nowSec));
        assert.strictEqual(v.v2.windowSec, 300);
        assert.strictEqual(v.parsed.event_type, 'network.app.created');
        assert.strictEqual('seq' in v.parsed, false, 'Events sends no sequence number (ADR-042)');
        assert.strictEqual(v.bodyBytes, Buffer.byteLength(body));
    });

    await check('the result is v2 only: { accepted, v2, bodyBytes, parsed }, with no v1 anywhere', async () => {
        const v = webhooks.inspect({ rawBody: body, signature: hmacV1(body, secret), signatureV2: v2(body, secret, nowSec), secret, now: nowMs });
        assert.deepStrictEqual(Object.keys(v).sort(), ['accepted', 'bodyBytes', 'parsed', 'v2']);
        assert.strictEqual(v.v1, undefined);
        assert.ok(!JSON.stringify(v).includes('sha256='), 'no v1 value is computed or echoed');
        assert.ok(!/v1/i.test(Object.keys(v.v2).join(',')), 'the v2 check has no v1 fields');
        const unusable = webhooks.inspect({ rawBody: '', signatureV2: v2(body, secret, nowSec), secret });
        assert.deepStrictEqual(Object.keys(unusable).sort(), ['accepted', 'reason']);
        assert.strictEqual(unusable.accepted, false);
        assert.deepStrictEqual(Object.keys(webhooks.inspect({ rawBody: body, secret: '' })).sort(), ['accepted', 'reason']);
    });

    await check('v2: the ±300 s window, both directions, with the signature told apart from the time', async () => {
        const at = (ts) => webhooks.inspect({ rawBody: body, signatureV2: v2(body, secret, ts), secret, now: nowMs });
        assert.strictEqual(at(nowSec - 299).accepted, true);
        assert.strictEqual(at(nowSec + 299).accepted, true);
        const stale = at(nowSec - 301);
        assert.strictEqual(stale.accepted, false);
        assert.strictEqual(stale.v2.signatureValid, true, 'the HMAC matches; only the time is wrong');
        assert.strictEqual(stale.v2.withinWindow, false);
        assert.strictEqual(stale.v2.ageSec, 301);
        assert.match(stale.v2.reason, /301 s in the past, outside the ±300 s window/);
        const future = at(nowSec + 400);
        assert.strictEqual(future.accepted, false);
        assert.strictEqual(future.v2.withinWindow, false);
        assert.match(future.v2.reason, /in the future/);
        // Agrees with the SDK a receiver uses.
        for (const ts of [nowSec - 301, nowSec - 299, nowSec + 299, nowSec + 301]) {
            const headers = { 'x-openvibe-signature-v2': v2(body, secret, ts) };
            assert.strictEqual(at(ts).accepted, parseDelivery(body, headers, secret, { requireV2: true, now: nowMs }) !== null, `t offset ${ts - nowSec}`);
        }
    });

    await check('v2: wrong secret, tampered body, a v2 signed for another t, malformed and mismatched headers: refused', async () => {
        const good = v2(body, secret, nowSec);
        const run = (o) => webhooks.inspect({ rawBody: body, signatureV2: good, secret, now: nowMs, ...o });
        const wrongSecret = run({ secret: secret + 'x' });
        assert.strictEqual(wrongSecret.accepted, false);
        assert.strictEqual(wrongSecret.v2.signatureValid, false);
        assert.match(wrongSecret.v2.reason, /does not match/);
        assert.strictEqual(run({ rawBody: body.replace('"source":"network"', '"source":"netw0rk"') }).accepted, false);
        // The HMAC for one time moved onto another: the time is covered by the signature.
        const moved = run({ signatureV2: good.replace(`t=${nowSec}`, `t=${nowSec - 1}`) });
        assert.strictEqual(moved.accepted, false);
        assert.strictEqual(moved.v2.signatureValid, false);
        for (const bad of ['v2=abc', `t=${nowSec}`, `t=x,v2=${'0'.repeat(64)}`, 'nonsense', `t=${nowSec},t=${nowSec},v2=${'0'.repeat(64)}`]) {
            const r = run({ signatureV2: bad });
            assert.strictEqual(r.accepted, false, bad);
            assert.match(r.v2.reason, /t=<unix seconds>,v2=/, bad);
        }
        const short = run({ signatureV2: good.slice(0, -2) });
        assert.match(short.v2.reason, /wrong length/);
        const mismatch = run({ timestamp: String(nowSec - 5) });
        assert.strictEqual(mismatch.accepted, false);
        assert.strictEqual(mismatch.v2.signatureValid, true);
        assert.strictEqual(mismatch.v2.timestampsAgree, false);
        assert.match(mismatch.v2.reason, /X-OpenVibe-Timestamp \(\d+\) is not the t=/);
    });

    await check('a delivery with only the retired v1 header is refused as having no X-OpenVibe-Signature-V2', async () => {
        const v1Only = webhooks.inspect({ rawBody: body, signature: hmacV1(body, secret), secret, now: nowMs });
        assert.strictEqual(v1Only.accepted, false);
        assert.strictEqual(v1Only.v2.present, false);
        assert.match(v1Only.v2.reason, /no X-OpenVibe-Signature-V2/);
        assert.strictEqual(v1Only.v1, undefined);
        // The SDK receiver every consumer runs refuses it too.
        assert.strictEqual(parseDelivery(body, { 'x-openvibe-signature': hmacV1(body, secret) }, secret, { requireV2: true, now: nowMs }), null);
        // A stale v2 stays refused whatever else the delivery carries.
        assert.strictEqual(webhooks.inspect({ rawBody: body, signature: hmacV1(body, secret), signatureV2: v2(body, secret, nowSec - 3600), secret, now: nowMs }).accepted, false);
    });

    await check('the comparisons are constant-time (crypto.timingSafeEqual on equal-length buffers)', async () => {
        const orig = crypto.timingSafeEqual;
        let calls = 0;
        crypto.timingSafeEqual = (a, b) => { calls++; assert.strictEqual(a.length, b.length); return orig(a, b); };
        try {
            webhooks.inspect({ rawBody: body, signatureV2: v2(body, secret, nowSec), secret, now: nowMs });
            assert.strictEqual(calls, 2, 'the signature alone and the receiver check both go through timingSafeEqual');
            calls = 0;
            webhooks.inspect({ rawBody: body, signatureV2: v2(body, 'other', nowSec), secret, now: nowMs });
            assert.strictEqual(calls, 2, 'a wrong v2 is compared in constant time too');
        } finally { crypto.timingSafeEqual = orig; }
    });

    await check('a generated sample carries X-OpenVibe-Timestamp and v2 only (no X-OpenVibe-Signature), and the SDK receiver requiring v2 accepts it', async () => {
        const s = webhooks.sample({ eventType: 'media.object.ready', secret, producer: 'media', now: nowMs });
        assert.strictEqual(s.envelopeValid, true, JSON.stringify(s.envelopeErrors));
        const headers = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v]));
        assert.ok(!('x-openvibe-signature' in headers), 'no v1 header');
        assert.deepStrictEqual(Object.keys(headers).filter((k) => /signature/.test(k)), ['x-openvibe-signature-v2']);
        assert.ok(!Object.values(headers).some((v) => String(v).startsWith('sha256=')), 'no v1 value under any name');
        assert.strictEqual(headers['x-openvibe-timestamp'], String(nowSec));
        assert.strictEqual(headers['x-openvibe-signature-v2'], v2(s.body, secret, nowSec));
        assert.strictEqual(verifyDeliveryV2(s.body, headers, secret, { now: nowMs }), true);
        const parsed = parseDelivery(s.body, headers, secret, { requireV2: true, now: nowMs });
        assert.strictEqual(parsed.event.event_type, 'media.object.ready');
        assert.strictEqual('seq' in JSON.parse(s.body), false, 'the sample is { event }, like Events sends it');
        assert.strictEqual(headers['x-openvibe-seq'], undefined, 'and no X-OpenVibe-Seq');
        assert.strictEqual(contracts.validate('events.event-envelope@1', parsed.event).valid, true);
        assert.strictEqual(parseDelivery(s.body, headers, secret, { requireV2: true, now: nowMs + 301_000 }), null, 'the sample goes stale after 300 s');
        assert.strictEqual(parseDelivery(s.body, headers, 'wrong', { requireV2: true, now: nowMs }), null);
        assert.deepStrictEqual(JSON.parse(s.body).event.payload, {}, 'no invented payload');
        // What the tester says about its own sample.
        const v = webhooks.inspect({ rawBody: s.body, signatureV2: headers['x-openvibe-signature-v2'], timestamp: headers['x-openvibe-timestamp'], secret, now: nowMs });
        assert.strictEqual(v.accepted, true);
    });

    const t = await boot();

    await check('no-JS path: the server checks v2, shows the window, and says why a delivery is refused', async () => {
        const ts = Math.floor(Date.now() / 1000);
        const ok = await t.get('/tools/webhooks/verify', { form: { body, signature_v2: v2(body, secret, ts), timestamp: String(ts), secret } });
        assert.strictEqual(ok.status, 200);
        assert.match(ok.text, /Accepted: v2 verifies and is inside the window\./);
        assert.match(ok.text, /badge ok">inside</);
        assert.doesNotMatch(ok.text, /<h3>v1/);
        const stale = await t.get('/tools/webhooks/verify', { form: { body, signature_v2: v2(body, secret, ts - 600), secret } });
        assert.strictEqual(stale.status, 422);
        assert.match(stale.text, /Refused: a receiver that requires v2 rejects this delivery\./);
        assert.match(stale.text, /badge warn">stale</);
        assert.match(stale.text, /badge bad">outside</);
        // A request carrying only a v1 value (the old field) is refused for want of v2, and the v1 value is not echoed.
        const v1Only = await t.get('/tools/webhooks/verify', { form: { body, signature: hmacV1(body, secret), secret } });
        assert.strictEqual(v1Only.status, 422);
        assert.match(v1Only.text, /no X-OpenVibe-Signature-V2 value given/);
        assert.ok(!v1Only.text.includes(hmacV1(body, secret)));
        assert.doesNotMatch(v1Only.text, /sha256=[0-9a-f]{64}/);
        const bad = await t.get('/tools/webhooks/verify', { form: { body, signature_v2: v2(body, 'nope', ts), secret } });
        assert.strictEqual(bad.status, 422);
        assert.match(bad.text, /v2 \(X-OpenVibe-Signature-V2\) <span class="badge bad">NOT valid/);
        for (const r of [ok, stale, v1Only, bad]) {
            assert.ok(!r.text.includes(secret));
            assert.match(r.text, /<input type="password" name="secret" value=""/);
        }
        assert.ok(ok.text.includes(`value="${v2(body, secret, ts)}"`), 'the v2 header comes back in the form');
    });

    await check('no-JS path: sample generation for an event type from the contracts catalog, v2 only', async () => {
        const r = await t.get('/tools/webhooks/sample', { form: { event_type: 'network.credential.rotated', secret } });
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /X-OpenVibe-Signature-V2/);
        assert.match(r.text, /X-OpenVibe-Timestamp/);
        assert.match(r.text, /<td[^>]*><code>X-OpenVibe-Signature-V2<\/code><\/td>/);
        assert.doesNotMatch(r.text, /<td[^>]*><code>X-OpenVibe-Signature<\/code><\/td>/, 'no v1 header row in the sample');
        assert.match(r.text, /X-OpenVibe-Signature-V2: t=\d+,v2=[0-9a-f]{64}/, 'the curl replay carries v2');
        assert.doesNotMatch(r.text, /X-OpenVibe-Signature: /, 'no v1 header in the curl replay');
        assert.doesNotMatch(r.text, /sha256=[0-9a-f]{64}/);
        assert.match(r.text, /The envelope validates/);
        const unknown = await t.get('/tools/webhooks/sample', { form: { event_type: 'made.up.event', secret } });
        assert.strictEqual(unknown.status, 422);
    });

    await check('the page has no v1 input and lists only the timestamp and v2 headers', async () => {
        const r = await t.get('/tools/webhooks');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<input name="signature_v2"/);
        assert.match(r.text, /<input name="timestamp"/);
        assert.doesNotMatch(r.text, /name="signature"/, 'no v1 field');
        assert.doesNotMatch(r.text, /placeholder="sha256=/);
        // The list in "How signing works", not the page's first list: the jump links above it are a list too.
        const prose = r.text.indexOf('<summary>How signing works</summary>');
        const headerList = r.text.slice(r.text.indexOf('<ul>', prose), r.text.indexOf('</ul>', prose));
        assert.deepStrictEqual([...headerList.matchAll(/<code>(X-OpenVibe-[A-Za-z0-9-]+):/g)].map((m) => m[1]), ['X-OpenVibe-Timestamp', 'X-OpenVibe-Signature-V2']);
        assert.match(r.text, /retired on 2026-09-28/);
        assert.match(r.text, /300 seconds/);
    });

    // Plan 213: the setup steps come first. Both jump links sit above "How signing works", which is closed (#488), and the
    // folded reference is as wide as the tester's forms, not the page. The verify and sample answers draw the same page.
    await check('both jump links come before a closed "How signing works", on the page and on both answers', async () => {
        const pages = {
            page: await t.get('/tools/webhooks'),
            verify: await t.get('/tools/webhooks/verify', { form: { body, signature_v2: 't=1,v2=00', secret } }),
            sample: await t.get('/tools/webhooks/sample', { form: { event_type: 'network.app.created', secret } }),
        };
        for (const [name, r] of Object.entries(pages)) {
            assert.ok(r.status === 200 || r.status === 422, `${name}: ${r.status}`);
            const folds = [...r.text.matchAll(/<details\b([^>]*)>\s*<summary>How signing works<\/summary>/g)];
            assert.strictEqual(folds.length, 1, `${name}: one "How signing works" fold`);
            const [tag, attrs] = folds[0];
            assert.match(attrs, /\bclass="webhook-prose"/, `${name}: the fold is .webhook-prose`);
            assert.doesNotMatch(attrs, /\bopen\b/, `${name}: the fold is closed`);
            const fold = folds[0].index;
            assert.ok(r.text.indexOf('</details>', fold) > fold + tag.length, `${name}: the fold ends`);
            for (const id of ['verify-delivery', 'sample-delivery']) {
                const links = [...r.text.matchAll(new RegExp(`<a href="#${id}">`, 'g'))].map((m) => m.index);
                assert.strictEqual(links.length, 1, `${name}: one link to #${id}`);
                assert.ok(links[0] < fold, `${name}: the #${id} link comes before the fold`);
                const target = r.text.indexOf(`id="${id}"`);
                assert.ok(target > r.text.indexOf('</details>', fold), `${name}: #${id} is after the fold, outside it`);
            }
        }
    });

    await check('.webhook-prose stays at the 760 px width of the tester\'s forms', async () => {
        const r = await t.get('/tools/webhooks');
        const sheets = [...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1].replace(/&amp;/g, '&')).filter((h) => h.startsWith('/'));
        assert.ok(sheets.some((h) => h.startsWith('/css/services.css?')), 'the page links services.css');
        // Every leaf rule of every stylesheet the page links, with the at-rules around it.
        const rules = [];
        for (const href of sheets) {
            const css = await t.get(href);
            assert.strictEqual(css.status, 200, href);
            const src = css.text.replace(/\/\*[\s\S]*?\*\//g, '');
            const stack = [];
            let buf = '';
            for (const ch of src) {
                if (ch === '{') { stack.push(buf.trim()); buf = ''; } else if (ch === '}') {
                    const sel = stack.pop();
                    if (buf.includes(':') && !buf.includes('{')) rules.push({ href, sel, at: stack.filter((s) => s.startsWith('@')), decls: buf });
                    buf = '';
                } else if (ch === ';' && !stack.length) buf = ''; else buf += ch;
            }
        }
        const maxWidth = (rule) => { const m = rule.decls.match(/(?:^|;)\s*max-width\s*:\s*([^;!]+)/); return m ? m[1].trim() : null; };
        const forms = rules.filter((x) => x.sel.split(',').some((s) => s.trim() === 'form.stack') && maxWidth(x));
        assert.deepStrictEqual(forms.map((x) => [x.at, maxWidth(x)]), [[[], '760px']], 'form.stack is 760 px, at every width');
        const prose = rules.filter((x) => /\.webhook-prose\b/.test(x.sel));
        assert.ok(prose.length >= 1, 'a .webhook-prose rule exists');
        const widths = prose.filter((x) => /(?:^|;)\s*(?:max-)?width\s*:/.test(x.decls));
        assert.deepStrictEqual(widths.map((x) => [x.sel, x.at, maxWidth(x)]), [['.webhook-prose', [], '760px']], 'one width rule, the form width, at every screen size');
        assert.ok(!/(?:^|;)\s*width\s*:/.test(widths[0].decls), 'no fixed width that would scroll sideways on a phone');
    });

    await check('the page offers only event types some service manifest produces', async () => {
        const r = await t.get('/tools/webhooks');
        const offered = [...r.text.matchAll(/<option(?: selected)?>([^<]+)<\/option>/g)].map((m) => m[1]).sort();
        const expected = [...new Set(contracts.services.manifests.flatMap((m) => m.eventsProduced || []))].sort();
        assert.deepStrictEqual(offered, expected);
    });

    await t.close();
    done();
})();
