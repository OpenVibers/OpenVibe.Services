'use strict';

/**
 * The authority registry (ADR-048, plan T13 step 6): which services Services may aggregate and call,
 * and where each one listens.
 *
 * An authority is a service whose released openvibe-contracts manifest lists `<id>.resource.read` as
 * `active`. At v0.113.0 that is network, media, events and host (and Services itself, in process); the moment a service's manifest
 * (and its capability manifest) turn that on, it is in this registry on the next boot — nothing here is
 * hand-maintained, and nothing here is another service's data. Services itself is never an authority:
 * it reads authorities, it does not index itself. A `retired` or `placeholder` service is not called.
 *
 * The loopback origin comes from the manifest (`internalOrigin`, e.g. http://127.0.0.1:4100 for Media);
 * SERVICES_<ID>_URL overrides it for the operator (config.authorityOrigins). The audience Services
 * mints a token for is openvibe.<id> — the Network client-credentials audience of that service.
 *
 * `contracts` defaults to the pinned package; a test passes another view of it (the same manifests with one
 * capability turned active) to show what the next pin bump does without a code change here.
 */
const pinned = require('openvibe-contracts');

const RESOURCE_READ = /^([a-z][a-z0-9-]{0,31})\.resource\.read$/;
const trim = (u) => String(u || '').replace(/\/+$/, '');

function createAuthorities(config, { log = console, contracts = pinned } = {}) {
    const byId = new Map();
    for (const m of contracts.services.manifests) {
        if (!m || typeof m.id !== 'string') continue;
        if (m.id === 'services') continue;                                   // Services reads authorities, not itself
        if (m.status === 'retired' || m.status === 'placeholder') continue;
        const capId = `${m.id}.resource.read`;
        if (!Array.isArray(m.capabilities) || !m.capabilities.includes(capId)) continue;
        const manifest = RESOURCE_READ.test(capId) ? contracts.capabilities.get(capId) : null;
        if (!manifest || manifest.status !== 'active') continue;             // listed but not active: not an authority yet
        const internalOrigin = trim((config.authorityOrigins && config.authorityOrigins[m.id]) || m.internalOrigin);
        if (!internalOrigin) {
            log.warn(`[Services] ${m.id} lists ${capId} but names no internalOrigin: it is left out of the registry`);
            continue;
        }
        // The control side (ADR-048, plan T13 step 10): an authority takes control requests only when its manifest lists
        // <id>.resource.control and contracts has it active. Otherwise Services answers its control requests unsupported.
        const controlId = `${m.id}.resource.control`;
        const controlCap = m.capabilities.includes(controlId) ? contracts.capabilities.get(controlId) : null;
        byId.set(m.id, Object.freeze({
            id: m.id,
            name: m.name || m.id,
            internalOrigin,
            publicOrigin: m.publicOrigin || null,
            audience: `openvibe.${m.id}`,
            capability: capId,
            control: controlCap && controlCap.status === 'active' ? controlId : null,
            manifestVersion: m.version || null,
            contractsRange: (m.contractRanges || {})['openvibe-contracts'] || null,
            status: m.status,
        }));
    }
    const list = () => [...byId.values()];
    return {
        list,
        get: (id) => byId.get(id) || null,
        ids: () => [...byId.keys()],
        size: () => byId.size,
    };
}

module.exports = { createAuthorities, RESOURCE_READ };
