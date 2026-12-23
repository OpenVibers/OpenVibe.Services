'use strict';
/**
 * server/authorities/index.js against the REAL pinned openvibe-contracts (v0.134.0): the registry is
 * derived from the released service manifests — every non-placeholder service whose manifest lists an
 * active <id>.resource.read — and never hand-maintained. The ten authorities of the pin (0.130.0 added
 * watch, actor, bot and chat, 0.131.0 OpenRestream, 0.134.0 Community; plan T13 step 8 phase 2), their manifest
 * loopback origins and their audiences; Services itself (read in process: server/registry/self-authority.js),
 * Codes (retired codes.resource.read at 0.113.0, when its portal moved here), placeholders and services without
 * the capability are not authorities.
 *
 *   node test/authorities.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { loadConfig } = require('../server/config');
const { createAuthorities } = require('../server/authorities');
const { check, done } = require('./helpers/app');

const quiet = { warn() {}, log() {}, error() {} };
// Static hosting's index is Space's since contracts 0.150.0 (the engine moved from Host, plan T20); Zone's zones since 0.173.0.
// AI's batches (plan item 212) join when a Contracts release turns ai.resource.read active: still planned at the pinned
// contracts, so the pin bump that activates it passes here unchanged (test/ai-authority.test.js shows what it adds).
// The registry keeps the manifests' order (actor, ai, bot, ...) and the capability ids are sorted: AI comes after actor in both.
const CAP = 'ai.resource.read';
const AI_ACTIVE = contracts.capabilities.get(CAP).status === 'active';
const authoritiesWith = (ai) => ['actor', ...(ai ? ['ai'] : []), 'bot', 'chat', 'community', 'events', 'media', 'network', 'openre', 'space', 'watch', 'zone'];
const readIdsWith = (ai) => ['actor.resource.read', ...(ai ? [CAP] : []), 'bot.resource.read', 'chat.resource.read', 'community.resource.read',
    'events.resource.read', 'media.resource.read', 'network.resource.read', 'openre.resource.read', 'services.resource.read', 'space.resource.read',
    'watch.resource.read', 'zone.resource.read'];
const AUTHORITIES = authoritiesWith(AI_ACTIVE);
const activeReadIds = (caps) => caps.filter((c) => /^([a-z][a-z0-9-]{0,31})\.resource\.read$/.test(c.id) && c.status === 'active').map((c) => c.id).sort();
// The pinned contracts as the release that turns ai.resource.read active will ship them: nothing else differs.
const flip = (c) => (c && c.id === CAP ? { ...c, status: 'active' } : c);
const activated = {
    services: contracts.services,
    capabilities: { manifests: contracts.capabilities.manifests.map(flip), get: (id) => flip(contracts.capabilities.get(id)) },
};

async function main() {
    await check('the pin lists twelve active <id>.resource.read capabilities (thirteen with AI), all but Services authorities', () => {
        assert.deepStrictEqual(activeReadIds(contracts.capabilities.manifests), readIdsWith(AI_ACTIVE));
        assert.strictEqual(contracts.capabilities.get('host.resource.read').status, 'retired', 'Host serves no hosting index since 0.150.0');
        assert.strictEqual(contracts.capabilities.get('codes.resource.read').status, 'retired', 'Codes owns no resources since 0.113.0');
        // services.resource.read is Services' own id; Services is never its own authority (the next check).
        assert.ok(!createAuthorities(loadConfig({}), { log: quiet }).ids().includes('services'));
    });

    await check('the registry is built from those manifests, with the manifest origins and audiences', () => {
        const registry = createAuthorities(loadConfig({}), { log: quiet });
        assert.deepStrictEqual(registry.ids(), AUTHORITIES);
        const expected = {
            network: 'http://127.0.0.1:4000',
            media: 'http://127.0.0.1:4100',
            events: 'http://127.0.0.1:4300',
            space: 'http://127.0.0.1:4940',
            watch: 'http://127.0.0.1:4730',
            actor: 'http://127.0.0.1:4950',
            bot: 'http://127.0.0.1:4630',
            chat: 'http://127.0.0.1:4400',
            openre: 'http://127.0.0.1:4500',
            community: 'http://127.0.0.1:4200',
            zone: 'http://127.0.0.1:5050',
            ...(AI_ACTIVE ? { ai: 'http://127.0.0.1:4700' } : {}),
        };
        for (const [id, origin] of Object.entries(expected)) {
            const a = registry.get(id);
            assert.ok(a, `${id} is an authority`);
            assert.strictEqual(a.internalOrigin, origin);
            assert.strictEqual(a.audience, `openvibe.${id}`);
            assert.strictEqual(a.capability, `${id}.resource.read`);
            assert.strictEqual(a.name, contracts.services.get(id).name);
            assert.strictEqual(a.manifestVersion, contracts.services.get(id).version);
            assert.strictEqual(a.publicOrigin, contracts.services.get(id).publicOrigin);
        }
        assert.strictEqual(registry.get('nope'), null);
        assert.strictEqual(registry.size(), AUTHORITIES.length);
    });

    await check('the pin bump that turns ai.resource.read active matches these expectations unchanged: AI after actor', () => {
        assert.deepStrictEqual(activeReadIds(activated.capabilities.manifests), readIdsWith(true), 'sorted, ai.resource.read follows actor.resource.read');
        const registry = createAuthorities(loadConfig({}), { log: quiet, contracts: activated });
        assert.deepStrictEqual(registry.ids(), authoritiesWith(true), 'the registry keeps the manifests\' order: actor, ai, bot, ...');
        assert.strictEqual(registry.get('ai').internalOrigin, 'http://127.0.0.1:4700');
        assert.deepStrictEqual(createAuthorities(loadConfig({ SERVICES_MEDIA_URL: 'http://127.0.0.1:4999' }), { log: quiet, contracts: activated }).ids(), authoritiesWith(true));
    });

    await check('Services, placeholders and services without the capability are not authorities', () => {
        const registry = createAuthorities(loadConfig({}), { log: quiet });
        for (const id of ['services', 'codes', 'run', 'host', 'tools', 'actor-console', 'sites']) {
            if (!contracts.services.get(id)) continue;
            assert.strictEqual(registry.get(id), null, `${id} must not be an authority`);
        }
        // Services' own resources are read in process (server/registry/self-authority.js), never over HTTP.
        assert.ok(!registry.ids().includes('services'));
    });

    await check('SERVICES_<ID>_URL overrides one origin, and never invents an authority', () => {
        const registry = createAuthorities(loadConfig({ SERVICES_MEDIA_URL: 'http://127.0.0.1:4999', SERVICES_RUN_URL: 'http://127.0.0.1:4888' }), { log: quiet });
        assert.strictEqual(registry.get('media').internalOrigin, 'http://127.0.0.1:4999');
        assert.strictEqual(registry.get('run'), null, 'an override for a service without the capability changes nothing');
        assert.deepStrictEqual(registry.ids(), AUTHORITIES);
    });

    await check('every registry entry satisfies the rule the registry claims', () => {
        for (const a of createAuthorities(loadConfig({}), { log: quiet }).list()) {
            const service = contracts.services.get(a.id);
            assert.ok(service.capabilities.includes(a.capability), `${a.id} lists its capability`);
            assert.strictEqual(contracts.capabilities.get(a.capability).status, 'active');
            assert.ok(service.internalOrigin, `${a.id} has a loopback origin`);
            assert.ok(!['retired', 'placeholder'].includes(service.status), `${a.id} is served`);
        }
    });

    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
