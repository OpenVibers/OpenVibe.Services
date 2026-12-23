'use strict';
/**
 * Cloud account setup (plan new 332): /internal/cloud-setup.
 *
 *   - services.config.manage is required, and a check names the owner who made it;
 *   - each of account, funding, region and tier is checked only with its own proof (a https link or a note);
 *   - funding, region and tier wait for the account, and go stale when the account is checked again;
 *   - capacity is reported only once all four rows are checked; taking one back hides it again;
 *   - the rows are not writable through the generic /internal/config routes (no forged checked_by).
 *
 *   node test/cloud-setup.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const CAP = ['services.config.manage'];
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const call = (t, method, p, o = {}) => t.call(method, p, { cap: CAP, sub: 'svc:network', headers: { 'x-ov-subject': OWNER }, ...o });
const put = (t, step, body, o) => call(t, 'POST', `/internal/cloud-setup/${step}`, { body, ...o });
const row = (r, step) => r.json.rows.find((x) => x.step === step);

(async () => {
    const t = await boot();
    try {
        await check('nothing checked: four rows, account needed, the rest wait, no capacity reported', async () => {
            const r = await call(t, 'GET', '/internal/cloud-setup');
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.deepStrictEqual(r.json.rows.map((x) => x.step), ['account', 'funding', 'region', 'tier']);
            assert.deepStrictEqual(r.json.rows.map((x) => x.state), ['needed', 'waits', 'waits', 'waits']);
            assert.strictEqual(r.json.ready, false);
            assert.strictEqual(r.json.capacity.usable, false);
            assert.ok(!('region' in r.json.capacity), 'no region or tier is claimed');
        });

        await check('a service token without services.config.manage, or an app token, is refused', async () => {
            assert.strictEqual((await call(t, 'GET', '/internal/cloud-setup', { cap: ['services.resource.read'] })).status, 403);
            const app = (await call(t, 'GET', '/internal/cloud-setup', { sub: 'app:someone' })).status;
            assert.ok(app === 401 || app === 403, `an app token: ${app}`);
            assert.strictEqual((await call(t, 'GET', '/internal/cloud-setup', { token: null })).status, 401);
        });

        await check('a check without proof, or with a plain http link, is refused; one without the owner too', async () => {
            let r = await put(t, 'account', { value: 'OVHcloud Public Cloud, project openvibe' });
            assert.strictEqual(r.status, 422, r.text.slice(0, 300));
            assert.strictEqual(r.json.code, 'cloud_setup.evidence_required');
            r = await put(t, 'account', { value: 'OVHcloud', evidence: 'http://example.com/welcome' });
            assert.strictEqual(r.status, 422);
            r = await put(t, 'account', { value: 'OVHcloud', evidence: 'welcome mail 12-08' }, { headers: {} });
            assert.strictEqual(r.status, 403);
            assert.strictEqual(r.json.code, 'config.actor_required');
            assert.strictEqual((await call(t, 'GET', '/internal/cloud-setup')).json.rows[0].state, 'needed');
        });

        await check('funding, region and tier wait for the account', async () => {
            const r = await put(t, 'funding', { value: 'prepaid', evidence: 'billing page shows a balance' });
            assert.strictEqual(r.status, 409, r.text.slice(0, 300));
            assert.strictEqual(r.json.code, 'cloud_setup.account_first');
            assert.strictEqual((await put(t, 'quota', { value: 'x', evidence: 'y' })).status, 404);
        });

        await check('the account is checked with its proof and the owner; capacity is still not reported', async () => {
            const r = await put(t, 'account', { value: 'OVHcloud Public Cloud, project openvibe', evidence: 'https://www.ovh.com/manager/#/public-cloud/pci/projects' });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            const a = row(r, 'account');
            assert.strictEqual(a.state, 'checked');
            assert.strictEqual(a.checked.by, OWNER);
            assert.ok(/^\d{4}-\d\d-\d\dT/.test(a.checked.at));
            assert.strictEqual(a.checked.evidence.link, 'https://www.ovh.com/manager/#/public-cloud/pci/projects');
            assert.deepStrictEqual(r.json.missing, ['funding', 'region', 'tier']);
            assert.strictEqual(r.json.capacity.usable, false);
        });

        await check('a funding check holds no amount, and a value outside the list is refused', async () => {
            const bad = await put(t, 'funding', { value: 'gold', evidence: 'note' });
            assert.ok(bad.status >= 400 && bad.status < 500, `${bad.status} ${bad.text.slice(0, 200)}`);
            const r = await put(t, 'funding', { value: 'card', evidence: 'Billing page lists the card as default' });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.strictEqual(row(r, 'funding').value_label, 'Card on file');
            assert.strictEqual(row(r, 'funding').checked.evidence.note, 'Billing page lists the card as default');
            assert.strictEqual((await put(t, 'region', { value: 'US-WEST-OR-1', evidence: 'console starts a server there' })).status, 200);
        });

        await check('all four checked: capacity is reported with its region and tier', async () => {
            const r = await put(t, 'tier', { value: 'b3-16', evidence: 'quota page shows b3-16 in US-WEST-OR-1' });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.strictEqual(r.json.ready, true);
            assert.deepStrictEqual(r.json.capacity, { usable: true, region: 'US-WEST-OR-1', tier: 'b3-16', funding: 'card' });
        });

        await check('a new account check makes funding, region and tier stale, and capacity goes away', async () => {
            await t.wait(5);
            const r = await put(t, 'account', { value: 'Another provider, project two', evidence: 'welcome mail of 12-22' });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.deepStrictEqual(r.json.rows.map((x) => x.state), ['checked', 'stale', 'stale', 'stale']);
            assert.strictEqual(r.json.capacity.usable, false);
            for (const s of ['funding', 'region', 'tier']) {
                const v = { funding: 'free_tier', region: 'eu-west-1', tier: 'free' }[s];
                assert.strictEqual((await put(t, s, { value: v, evidence: `checked ${s} again` })).status, 200);
            }
            assert.strictEqual((await call(t, 'GET', '/internal/cloud-setup')).json.capacity.usable, true);
        });

        await check('taking a row back hides capacity; every check is a revision naming its actor', async () => {
            const r = await call(t, 'DELETE', '/internal/cloud-setup/tier');
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.strictEqual(row(r, 'tier').state, 'needed');
            assert.strictEqual(r.json.capacity.usable, false);
            assert.ok(t.logs.join('\n').includes(`services.cloud_setup revision`), 'the change is logged');
            assert.ok(t.logs.join('\n').includes(`by user:${OWNER}`));
        });

        await check('the generic /internal/config routes do not serve the cloud rows', async () => {
            const r = await call(t, 'POST', '/internal/config/services.cloud_setup', { body: { values: { tier: { value: 'x', evidence: 'y', checked_at: '2020-01-01', checked_by: 'usr_forged', account_at: 'z' } } } });
            assert.ok(r.status === 404 || r.status === 400, `${r.status} ${r.text.slice(0, 200)}`);
            assert.strictEqual(row(await call(t, 'GET', '/internal/cloud-setup'), 'tier').state, 'needed');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
