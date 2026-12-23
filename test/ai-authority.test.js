'use strict';
/**
 * Plan item 212: Services finds AI's batches once a Contracts release turns ai.resource.read active, with no code
 * change here. At the pin AI's manifest lists the capability, still planned, so AI is not an authority. The same
 * pinned manifests with only that capability active make AI an authority at its manifest origin (read only, no
 * control), and its batches (kind ai.batch, a bat_ id, no OVRN) show on "Your resources" and on their project's page:
 * a person sees only their own, a project only its own, nobody gets a button AI would refuse, and each state has
 * its colour.
 *
 *   node test/ai-authority.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { loadConfig } = require('../server/config');
const { createAuthorities } = require('../server/authorities');
const { startAuthority, registryOf } = require('./helpers/stubs');
const { boot, check, done } = require('./helpers/boot');

const quiet = { warn() {}, log() {}, error() {} };
const CAP = 'ai.resource.read';
// The pinned contracts as the release that turns ai.resource.read active will ship them: nothing else differs.
const activated = {
    services: contracts.services,
    capabilities: { get: (id) => (id === CAP ? { ...contracts.capabilities.get(CAP), status: 'active' } : contracts.capabilities.get(id)) },
};

(async () => {
    await check('at the pin AI lists ai.resource.read, still planned, so Services does not read AI yet', () => {
        assert.ok(contracts.services.get('ai').capabilities.includes(CAP), 'the AI manifest lists it');
        const status = contracts.capabilities.get(CAP).status;
        assert.ok(['planned', 'active'].includes(status), status);
        const ai = createAuthorities(loadConfig({}), { log: quiet }).get('ai');
        if (status === 'planned') assert.strictEqual(ai, null, 'a planned capability is not an authority');
        else assert.ok(ai, 'the pin bump that activates it adds AI with no code change');
    });

    await check('the same pins with ai.resource.read active make AI an authority: its origin, its audience, read only', () => {
        const before = createAuthorities(loadConfig({}), { log: quiet }).ids().filter((id) => id !== 'ai');
        const registry = createAuthorities(loadConfig({}), { log: quiet, contracts: activated });
        assert.deepStrictEqual(registry.ids().filter((id) => id !== 'ai'), before, 'nothing else changes');
        const ai = registry.get('ai');
        assert.ok(ai, 'AI is an authority');
        assert.strictEqual(ai.internalOrigin, contracts.services.get('ai').internalOrigin);
        assert.strictEqual(ai.audience, 'openvibe.ai');
        assert.strictEqual(ai.capability, CAP);
        assert.strictEqual(ai.control, null, 'AI takes no control requests: the console offers no button on a batch');
        const moved = createAuthorities(loadConfig({ SERVICES_AI_URL: 'http://127.0.0.1:4799' }), { log: quiet, contracts: activated });
        assert.strictEqual(moved.get('ai').internalOrigin, 'http://127.0.0.1:4799', 'SERVICES_AI_URL moves it like any other');
    });

    // AI's index as OpenVibe.AI serves it (OpenVibe.AI #1036): metadata only, a bat_ id, no OVRN.
    const at = '2026-12-22T12:00:00Z';
    const batch = (id, extra) => ({ id: `bat_${id}`, kind: 'ai.batch', service: 'ai', created_at: at, ...extra });
    const ai = await startAuthority({ id: 'ai' });
    const registry = createAuthorities(loadConfig({ SERVICES_AI_URL: ai.url }), { log: quiet, contracts: activated });
    // Only AI is served here: the other authorities' loopback origins are not this test's.
    const t = await boot({ authorities: registryOf([registry.get('ai')]) });
    const owner = t.network.addUser('ona');
    const other = t.network.addUser('oto');
    const projectId = await t.project(owner, 'Batches');
    const otherProject = await t.project(other, 'Elsewhere');
    const app = 'app_01K6R2Z8C4V7M9Q3T5W1X2Y3Z4';
    ai.resources.push(
        batch('0123456789abcdef01234567', { name: '12 prompts', state: 'succeeded', owner: { type: 'user', id: owner.subject } }),
        batch('1123456789abcdef01234567', { name: '3 prompts', state: 'running', owner: { type: 'user', id: owner.subject } }),
        batch('2123456789abcdef01234567', { name: '7 prompts', state: 'expired', owner: { type: 'user', id: other.subject } }),
        batch('3123456789abcdef01234567', { name: '40 prompts', state: 'failed', project_id: projectId, owner: { type: 'app', id: app } }),
        batch('4123456789abcdef01234567', { name: '99 prompts', state: 'queued', project_id: otherProject, owner: { type: 'app', id: app } }),
    );

    await check('Your resources lists the person\'s own batches with coloured states, and no buttons', async () => {
        const r = await t.get('/projects/mine', { as: owner });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.match(r.text, /12 prompts<br><code class="small">bat_0123456789abcdef01234567<\/code>/);
        assert.match(r.text, /<code>ai\.batch<\/code>/);
        assert.match(r.text, /<span class="badge ok">succeeded<\/span>/);
        assert.match(r.text, /<span class="badge warn">running<\/span>/);
        for (const hidden of ['7 prompts', '40 prompts', '99 prompts']) assert.ok(!r.text.includes(hidden), `${hidden} is not this person's own`);
        assert.ok(!r.text.includes('/projects/mine/resources/control'), 'AI takes no control requests');
        assert.ok(!/Not on this page/.test(r.text), 'AI was read');
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/resources' && /^Bearer /.test(c.authorization || '')), 'with a token');
        const other7 = await t.get('/projects/mine', { as: other });
        assert.match(other7.text, /<span class="badge bad">expired<\/span>/);
        assert.ok(!other7.text.includes('12 prompts'));
    });

    await check('a project\'s page lists its apps\' batches and nothing of another project, with no buttons', async () => {
        const r = await t.get(`/projects/${projectId}/resources?service=ai`, { as: owner });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.match(r.text, /40 prompts/);
        assert.match(r.text, /<span class="badge bad">failed<\/span>/);
        assert.ok(!r.text.includes('99 prompts'), 'another project\'s batch never appears');
        assert.ok(!r.text.includes(`/projects/${projectId}/resources/control`), 'a batch has no OVRN and AI takes no control');
    });

    await ai.close();
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
