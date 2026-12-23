'use strict';
/**
 * Cloud account setup (plan new 332): the four things a cloud account needs before Services may say it has usable
 * capacity — the account itself, its funding, its region and its tier — each a row of its own with its own proof.
 *
 *   GET    /internal/cloud-setup          the four rows, which are checked, and the capacity readout
 *   POST   /internal/cloud-setup/:step    { value, evidence, account_check? } records one row as checked, by the owner
 *                                         Network names; funding, region and tier name the account check (its checked.id)
 *   DELETE /internal/cloud-setup/:step    takes the check back
 *
 * The rows live in their own config namespace, services.cloud_setup (openvibe-shared/config), so every check is a
 * revision with its actor, history and rollback. That namespace is deliberately not on the generic /internal/config
 * routes: there a caller could write any checked_by, here the checker is always the X-OV-Subject owner and the time
 * is Services' own clock. Loopback only (nginx answers 404 for /internal/), services.config.manage (Network's token).
 *
 * The rules (setup-sweep-2026-12-08: tenant, funding and region/tier are distinct prerequisites):
 *   - a row is checked only with proof: a https link to what shows it, or a short note. A value without proof is
 *     refused, so a sign-up that never confirmed cannot be recorded as an account;
 *   - funding, region and tier are checked for one account check: every account check gets an id of its own
 *     (`checked.id`), a POST of funding, region or tier names it (`account_check`) and is refused when the account
 *     was checked again (or taken back) since, and a new or withdrawn account check makes them stale, never quietly
 *     carried over. The id, not the time, binds them: two account checks in one millisecond (or with the clock set
 *     back) are still two checks, and proof from a page that saw an older account is never filed under a newer one;
 *   - funding records how the account is funded and that it is, never an amount; recording it moves no money;
 *   - capacity is reported only when all four rows are checked; until then it says what is missing.
 * Nothing here creates an account, pays, or changes a provider: it records what the owner checked.
 */
const crypto = require('crypto');
const express = require('express');
const shared = require('openvibe-shared/config');
const { http } = require('openvibe-contracts');
const { capabilityGuard, actor } = require('./ai-config');

const SERVICE = 'services';
const NAMESPACE = 'services.cloud_setup';
const EVIDENCE_MAX = 500;
const FUNDING = Object.freeze({ prepaid: 'Prepaid balance', card: 'Card on file', invoice: 'Invoice', free_tier: 'Free tier' });

/** The four rows, in order. `value` is the JSON schema of what the row records; `proof` is what its proof shows. */
const STEPS = Object.freeze([
    { step: 'account', title: 'Cloud account', value: { type: 'string', minLength: 1, maxLength: 120 },
        asks: 'The provider and the account or project name. Never a password, a key or an id that signs in.',
        proof: 'The account exists: the provider\'s welcome mail or its console page. A sign-up that did not confirm is not an account.' },
    { step: 'funding', title: 'Funding', value: { type: 'string', enum: Object.keys(FUNDING) },
        asks: 'How the account is funded: prepaid, card, invoice or free tier. No amount.',
        proof: 'The provider\'s billing page shows the account can be charged (or is on its free tier).' },
    { step: 'region', title: 'Region', value: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$' },
        asks: 'The region the account can start servers in, as the provider writes it.',
        proof: 'The region is open to this account: the console lets it start a server there.' },
    { step: 'tier', title: 'Tier', value: { type: 'string', minLength: 1, maxLength: 80 },
        asks: 'The plan or machine tier the account can use.',
        proof: 'The tier is allowed for this account in that region: its quota or plan page shows it.' },
]);
const STEP_IDS = STEPS.map((s) => s.step);

const record = (s) => ({
    type: ['object', 'null'],
    additionalProperties: false,
    required: s.step === 'account' ? ['value', 'evidence', 'checked_at', 'checked_by'] : ['value', 'evidence', 'checked_at', 'checked_by', 'account_at'],
    title: s.title,
    description: s.proof,
    properties: {
        value: s.value,
        evidence: { type: 'string', minLength: 1, maxLength: EVIDENCE_MAX },
        checked_at: { type: 'string', maxLength: 40 },
        checked_by: { type: 'string', maxLength: 80 },
        ...(s.step === 'account'
            ? { check: { type: 'string', maxLength: 64 } }
            : { account_at: { type: 'string', maxLength: 40 }, account_check: { type: 'string', maxLength: 64 } }),
    },
});
const SCHEMA = Object.freeze({
    title: 'Cloud account setup',
    description: 'The account, funding, region and tier of a cloud account, each checked with its own proof before Services reports usable capacity.',
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(STEPS.map((s) => [s.step, record(s)])),
});
const DEFAULTS = Object.freeze(Object.fromEntries(STEP_IDS.map((k) => [k, null])));

/** Proof as given: a lone https address is a link, any other text a note; a lone http or odd address is refused. */
function evidenceOf(v) {
    const t = typeof v === 'string' ? v.trim() : '';
    if (!t || t.length > EVIDENCE_MAX) return null;
    if (/\s/.test(t) || !/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return { link: null, note: t };
    try {
        const u = new URL(t);
        return u.protocol === 'https:' && !u.username && !u.password ? { link: u.href, note: null } : null;
    } catch { return null; }
}

/** The four rows and the capacity readout, from the stored values. Pure. */
function readout(values) {
    const v = values || {};
    const account = v.account || null;
    const rows = STEPS.map((s) => {
        const r = v[s.step] || null;
        let state = r ? 'checked' : 'needed';
        if (s.step !== 'account') {
            if (!account) state = r ? 'stale' : 'waits';
            else if (r && !(account.check && r.account_check === account.check)) state = 'stale';
        }
        return {
            step: s.step, title: s.title, asks: s.asks, proof_shows: s.proof, state,
            value: r ? r.value : null,
            value_label: r && s.step === 'funding' ? FUNDING[r.value] || null : null,
            checked: r ? { id: r.check || null, at: r.checked_at, by: r.checked_by, evidence: evidenceOf(r.evidence) } : null,
        };
    });
    const missing = rows.filter((r) => r.state !== 'checked').map((r) => r.step);
    const capacity = missing.length
        ? { usable: false, reason: `Not reported until each row is checked with proof. Missing: ${missing.join(', ')}.` }
        : { usable: true, region: v.region.value, tier: v.tier.value, funding: v.funding.value };
    return { namespace: NAMESPACE, rows, ready: !missing.length, missing, capacity };
}

async function create({ db, keys, config, env = process.env, log = console, now = () => Date.now() }) {
    const store = await shared.createConfigStore({
        db, service: SERVICE, namespace: NAMESPACE, schema: SCHEMA, defaults: DEFAULTS, env, log,
        onChange: ({ keys: changed, actor: who, revision }) => {
            const by = who && who.id ? `${who.type}:${who.id}` : 'unknown';
            (log.info || log.log).call(log, `[config] ${SERVICE} ${NAMESPACE} revision ${revision} by ${by}: ${changed.join(', ')}`);
        },
    });
    const guard = capabilityGuard({ keys, config, log });
    const problem = (req, res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });

    async function write(req, res, step, rec, reason) {
        try {
            await store.apply({ [step]: rec }, { merge: true, actor: actor(req), reason });
            return res.status(200).json(readout(store.get()));
        } catch (err) {
            const status = err && Number.isInteger(err.status) ? err.status : 500;
            if (status >= 500) log.error(`[config] ${NAMESPACE}: ${(err && err.message) || err}`);
            return problem(req, res, status, (err && err.code) || 'internal.error', status >= 500 ? 'the setup row could not be saved' : err.message);
        }
    }

    function stepOf(req, res) {
        const step = String(req.params.step || '');
        if (STEP_IDS.includes(step)) return step;
        problem(req, res, 404, 'cloud_setup.unknown_step', `the rows are ${STEP_IDS.join(', ')}`);
        return null;
    }

    const router = express.Router();
    router.use(express.json({ limit: '16kb' }));
    router.use(guard);
    router.get('/', (req, res) => res.status(200).set('Cache-Control', 'no-store').json(readout(store.get())));
    router.post('/:step', async (req, res) => {
        const step = stepOf(req, res);
        if (!step) return undefined;
        const who = actor(req);
        if (!who) return problem(req, res, 403, 'config.actor_required', 'the request does not name the owner who checked it (X-OV-Subject)');
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (!evidenceOf(body.evidence)) {
            return problem(req, res, 422, 'cloud_setup.evidence_required', `a row is checked only with proof: a https link or a short note (at most ${EVIDENCE_MAX} characters)`);
        }
        const account = store.get('account');
        if (step !== 'account' && !account) return problem(req, res, 409, 'cloud_setup.account_first', 'check the cloud account first: funding, region and tier belong to one account');
        if (step !== 'account' && (!account.check || body.account_check !== account.check)) {
            return problem(req, res, 409, 'cloud_setup.account_changed', 'name the account check this was checked against (account_check, the account row\'s checked.id); the account was checked again or taken back since, so check this row for the account as it is now');
        }
        const rec = { value: body.value, evidence: String(body.evidence).trim(), checked_at: new Date(now()).toISOString(), checked_by: who.id };
        if (step === 'account') rec.check = crypto.randomUUID();
        else { rec.account_at = account.checked_at; rec.account_check = account.check; }
        return write(req, res, step, rec, `cloud setup: ${step} checked`);
    });
    router.delete('/:step', async (req, res) => {
        const step = stepOf(req, res);
        if (!step) return undefined;
        if (!actor(req)) return problem(req, res, 403, 'config.actor_required', 'the request does not name the owner (X-OV-Subject)');
        return write(req, res, step, null, `cloud setup: ${step} taken back`);
    });

    return {
        store, router,
        status: () => readout(store.get()),
        mount(app) { app.use('/internal/cloud-setup', router); },
    };
}

module.exports = { create, readout, evidenceOf, SCHEMA, NAMESPACE, STEPS };
