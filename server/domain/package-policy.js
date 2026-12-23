'use strict';

/**
 * Auditable package policy for the first-party `openvibe` CLI (plan new 342).
 *
 * A project's dependencies are installed only after its package.json and package-lock.json agree and every
 * resolved package is pinned to an exact version with a sha512 integrity hash from an allowed origin:
 *
 *   - registry.npmjs.org for npm registry packages;
 *   - git.openvibe.codes `/api/v1/repos/openvibers/<repo>/archive/v<semver>.tar.gz` for first-party releases.
 *
 * Git, file, link, alias and untrusted tarball sources are refused, as is any lock entry without sha512
 * integrity. verifyProject({ dir }) returns a deterministic report with a digest of the verified package set;
 * `openvibe packages install` records that report before running `npm ci --ignore-scripts --no-audit --no-fund`.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POLICY_VERSION = 1;
const ALLOWED_HOSTS = new Set(['registry.npmjs.org', 'git.openvibe.codes']);
const FIRST_PARTY_ARCHIVE = /^https:\/\/git\.openvibe\.codes\/api\/v1\/repos\/openvibers\/[a-z0-9._-]+\/archive\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\.tar\.gz$/;
const INTEGRITY = /^sha512-([A-Za-z0-9+/]+={0,2})$/;
const EXACT_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SPEC_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const DIRECT_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const MAP_FIELDS = [...SPEC_FIELDS, 'peerDependencies', 'peerDependenciesMeta'];
const META_FIELDS = ['name', 'version', 'license', 'engines'];

function readJson(file, label, problems) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch { problems.push(`${label} is missing or unreadable`); return null; }
    if (Buffer.byteLength(text) > 1024 * 1024) { problems.push(`${label} is larger than 1 MB`); return null; }
    try { return JSON.parse(text); }
    catch (e) { problems.push(`${label} is not valid JSON: ${e.message}`); return null; }
}

function canon(v) {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
    return v;
}
function sameJson(a, b) {
    return JSON.stringify(canon(a === undefined || a === null ? {} : a)) === JSON.stringify(canon(b === undefined || b === null ? {} : b));
}
function sameSpecs(a, b) {
    const names = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    return [...names].filter((name) => (a || {})[name] !== (b || {})[name]).sort();
}

function verifyResolved(resolved) {
    let url;
    try { url = new URL(String(resolved || '')); }
    catch { return 'resolved must be an https URL'; }
    if (url.protocol !== 'https:') return 'resolved must use https';
    if (!ALLOWED_HOSTS.has(url.hostname)) return `resolved host ${url.hostname} is not allowed`;
    if (url.hostname === 'git.openvibe.codes' && !FIRST_PARTY_ARCHIVE.test(url.href)) return 'resolved first-party archive is not a pinned vX.Y.Z.tar.gz';
    if (url.username || url.password) return 'resolved must not carry credentials';
    return null;
}

/**
 * Verify one project directory.
 * → { policy_version, ok, digest, packages, files, problems, package, version }
 */
function verifyProject({ dir = process.cwd() } = {}) {
    const root = path.resolve(dir);
    const problems = [];
    const pkg = readJson(path.join(root, 'package.json'), 'package.json', problems);
    const lock = readJson(path.join(root, 'package-lock.json'), 'package-lock.json', problems);
    const entries = [];
    if (pkg && lock) {
        if (![2, 3].includes(lock.lockfileVersion)) problems.push(`package-lock.json lockfileVersion ${lock.lockfileVersion} is not supported (need 2 or 3)`);
        if (!lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) problems.push('package-lock.json carries no packages map');
        const lockRoot = lock.packages && lock.packages[''];
        if (!lockRoot || typeof lockRoot !== 'object') problems.push('package-lock.json has no root package entry');
        if (typeof pkg.name !== 'string' || !pkg.name.trim()) problems.push('package.json has no package name');
        if (typeof pkg.version !== 'string' || !EXACT_VERSION.test(pkg.version)) problems.push(`package.json version ${pkg.version === undefined ? '(missing)' : pkg.version} is not an exact version`);
        if (pkg && lockRoot) {
            for (const field of META_FIELDS) {
                const a = pkg[field], b = lockRoot[field];
                if (field === 'name' || field === 'version') {
                    if (a !== b) problems.push(`package.json and package-lock.json disagree on ${field}: ${a === undefined ? '(missing)' : a} vs ${b === undefined ? '(missing)' : b}`);
                } else if (a !== undefined || b !== undefined) {
                    if (!sameJson(a, b)) problems.push(`package.json and package-lock.json disagree on ${field}`);
                }
            }
            for (const field of MAP_FIELDS) {
                if (field === 'peerDependenciesMeta') {
                    if (!sameJson(pkg[field], lockRoot[field])) problems.push(`package.json and package-lock.json disagree on ${field}`);
                    continue;
                }
                const diff = sameSpecs(pkg[field], lockRoot[field]);
                if (diff.length) problems.push(`package.json and package-lock.json disagree on ${field}: ${diff.join(', ')}`);
            }
            for (const field of MAP_FIELDS) {
                if (field === 'peerDependenciesMeta') continue;
                for (const name of Object.keys(pkg[field] || {})) {
                    const spec = String(pkg[field][name] || '');
                    if (/^(git\+|file:|link:|portal:|workspace:|npm:)/.test(spec)) problems.push(`${field}.${name} uses a refused source spec (${spec})`);
                }
            }
        }
        if (lock.packages && typeof lock.packages === 'object') {
            for (const [key, entry] of Object.entries(lock.packages)) {
                if (!key) continue;
                const name = key.replace(/^.*node_modules\//, '');
                if (!entry || typeof entry !== 'object') { problems.push(`${key} has no lock entry`); continue; }
                if (entry.link === true) problems.push(`${key} is a link (refused)`);
                if (typeof entry.version !== 'string' || !EXACT_VERSION.test(entry.version)) problems.push(`${key} has no exact version`);
                const integrity = typeof entry.integrity === 'string' ? entry.integrity : '';
                const m = INTEGRITY.exec(integrity);
                if (!m) problems.push(`${key} lacks sha512 integrity`);
                else if (Buffer.from(m[1], 'base64').length !== 64) problems.push(`${key} has a malformed sha512 integrity`);
                const resolved = typeof entry.resolved === 'string' ? entry.resolved : '';
                const why = verifyResolved(resolved);
                if (why) problems.push(`${key}: ${why}`);
                const archive = FIRST_PARTY_ARCHIVE.exec(resolved);
                if (archive && archive[1] !== entry.version) problems.push(`${key} version ${entry.version} does not match its archive tag v${archive[1]}`);
                entries.push({ name, version: entry.version || '', resolved, integrity });
            }
        }
        // Every direct dependency must resolve at the top level of the lock.
        for (const field of DIRECT_FIELDS) {
            for (const name of Object.keys(pkg[field] || {})) {
                const key = `node_modules/${name}`;
                if (!lock.packages || !lock.packages[key]) problems.push(`${field}.${name} is not resolved in package-lock.json`);
            }
        }
    }
    entries.sort((a, b) => (a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)));
    const digest = crypto.createHash('sha256')
        .update(entries.map((e) => `${e.name}@${e.version} ${e.resolved} ${e.integrity}`).join('\n'))
        .digest('hex');
    return {
        policy_version: POLICY_VERSION,
        ok: problems.length === 0,
        digest,
        packages: entries.length,
        files: ['package.json', 'package-lock.json'],
        problems,
        package: pkg && typeof pkg.name === 'string' ? pkg.name : null,
        version: pkg && typeof pkg.version === 'string' ? pkg.version : null,
    };
}

module.exports = { POLICY_VERSION, ALLOWED_HOSTS, verifyProject };
