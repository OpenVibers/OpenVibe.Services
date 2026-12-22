'use strict';
/**
 * First-party `openvibe` CLI entry point (plan new 342): scoped product reads against a stand-in
 * Services origin, manifest validation, and the auditable package policy across verify, refusal and
 * install (a fake npm records that only verified projects ever reach npm).
 *
 *   node test/cli.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { check, done } = require('./helpers/app');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'openvibe.js');
const pkg = require('../package.json');
const APP = 'app_01MAEMC34475TD0QGCGBY4PNAN';
const REL = 'rel_01MAEMC3440W0JN6MRBVMEX6SA';
const ARCHIVE = 'https://git.openvibe.codes/api/v1/repos/openvibers/openvibe.shared/archive/v4.486.0.tar.gz';

function run(args, { env = {}, cwd = ROOT } = {}) {
    return spawnSync(process.execPath, [CLI, ...args], {
        cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30_000,
    });
}

/** A child process that does not block this process's stand-in HTTP server. */
function runAsync(args, { env = {}, cwd = ROOT } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env } });
        let stdout = '', stderr = '';
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`openvibe ${args.join(' ')} timed out`)); }, 30_000);
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });
}

function validFixture() {
    const readme = { name: 'fixture', version: '1.0.0', dependencies: { 'openvibe-shared': ARCHIVE } };
    const lock = {
        name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true,
        packages: {
            '': { name: 'fixture', version: '1.0.0', dependencies: { 'openvibe-shared': ARCHIVE } },
            'node_modules/openvibe-shared': {
                version: '4.486.0', resolved: ARCHIVE,
                integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
            },
        },
    };
    return { readme, lock };
}

function writeFixture(base, mutate = () => {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-cli-'));
    const { readme, lock } = validFixture();
    mutate(readme, lock);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(readme));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
    return dir;
}

async function main() {
    const requests = [];
    let validation = { valid: true, warnings: [], errors: [], contracts_version: '0.484.0' };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let parsed = null;
            try { parsed = body ? JSON.parse(body) : null; } catch { /* raw */ }
            requests.push({ method: req.method, url: req.url, body: parsed });
            const json = (status, doc) => { res.writeHead(status, { 'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json' }); res.end(JSON.stringify(doc)); };
            if (req.method === 'GET' && req.url === '/api/v1/docs/versions') return json(200, { contracts: '0.484.0', contracts_tag: 'v0.484.0', sdk: '0.234.0', sdk_tag: 'v0.234.0', generated_at: '2026-12-22T00:00:00.000Z', contracts_count: 42, capabilities_count: 9 });
            const pathname = decodeURIComponent(req.url || '');
            if (req.method === 'GET' && (pathname === '/docs/contracts/errors.problem.json' || pathname === '/docs/contracts/errors.problem@1.json')) return json(200, { $id: 'errors.problem', title: 'Problem' });
            if (req.method === 'GET' && req.url === '/docs/api/services.json') return json(200, { openapi: '3.1.0', info: { title: 'Services' } });
            if (req.method === 'GET' && req.url === `/api/v1/apps/${APP}/releases`) return json(200, { app_id: APP, trust: { tier: 'first-party' }, releases: [{ id: REL, version: '1.2.3', status: 'published', published_at: '2026-12-01T00:00:00.000Z' }] });
            if (req.method === 'GET' && req.url === `/api/v1/releases/${REL}`) return json(200, { release: { id: REL, app_id: APP, name: 'Fixture', version: '1.2.3', status: 'published', kind: 'app', trust: { tier: 'first-party' } }, manifest: { name: 'Fixture' } });
            if (req.method === 'GET' && req.url === `/api/v1/releases/rel_01MAEMC3440W0JN6MRBVMEX6SB`) return json(404, { code: 'release.not_found', detail: 'no such release', status: 404 });
            if (req.method === 'POST' && req.url === '/api/v1/manifests/validate') return json(validation.valid ? 200 : 422, validation);
            return json(404, { code: 'route.not_found', detail: 'no such route' });
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const env = { OPENVIBE_URL: base };
    const dirs = [];
    try {
        await check('entry point is wired as the package binary and exposes product and tooling scopes', async () => {
            assert.strictEqual(pkg.bin && pkg.bin.openvibe, 'bin/openvibe.js');
            assert.ok((fs.statSync(CLI).mode & 0o111) !== 0, 'bin/openvibe.js is executable');
            const help = run(['--help']);
            assert.strictEqual(help.status, 0, help.stderr);
            assert.match(help.stdout, /Product/);
            assert.match(help.stdout, /Tooling/);
            assert.match(help.stdout, /packages install/);
            assert.match(help.stdout, /Exit codes: 0 ok/);
            const version = run(['--version']);
            assert.deepStrictEqual([version.status, version.stdout.trim()], [0, `openvibe ${pkg.version}`]);
            const bad = run(['nope']);
            assert.strictEqual(bad.status, 2);
            assert.match(bad.stderr, /unknown scope/);
        });

        await check('product commands read the scoped public routes and validate arguments first', async () => {
            const before = requests.length;
            const versions = await runAsync(['docs', 'versions'], { env });
            assert.strictEqual(versions.status, 0, versions.stderr);
            assert.match(versions.stdout, /openvibe-contracts v0\.484\.0/);
            assert.match(versions.stdout, /42 contracts, 9 capabilities/);
            assert.strictEqual(requests.at(-1).url, '/api/v1/docs/versions');

            const contract = await runAsync(['docs', 'contract', 'errors.problem'], { env });
            assert.strictEqual(contract.status, 0, contract.stderr);
            assert.strictEqual(JSON.parse(contract.stdout).$id, 'errors.problem');
            assert.strictEqual(requests.at(-1).url, '/docs/contracts/errors.problem.json');

            const explicit = await runAsync(['docs', 'contract', 'errors.problem@1'], { env });
            assert.strictEqual(explicit.status, 0, explicit.stderr);
            assert.strictEqual(JSON.parse(explicit.stdout).$id, 'errors.problem');
            assert.strictEqual(decodeURIComponent(requests.at(-1).url), '/docs/contracts/errors.problem@1.json');

            const api = await runAsync(['docs', 'api', 'services'], { env });
            assert.strictEqual(api.status, 0, api.stderr);
            assert.strictEqual(requests.at(-1).url, '/docs/api/services.json');

            const n = requests.length;
            for (const args of [['docs', 'api', 'Bad/Service'], ['docs', 'contract', '../../etc'], ['docs', 'contract', 'errors.problem@x'], ['releases', 'not-an-app'], ['release', 'rel_nope']]) {
                const r = await runAsync(args, { env });
                assert.strictEqual(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
            }
            assert.strictEqual(requests.length, n, 'invalid identifiers never make a request');
            const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-cli-'));
            dirs.push(extraDir);
            const manifest = path.join(extraDir, 'manifest.json');
            fs.writeFileSync(manifest, JSON.stringify({ name: 'Fixture' }));
            const surplus = [
                ['docs', 'versions', 'extra'], ['docs', 'contract', 'errors.problem', 'extra'],
                ['docs', 'api', 'services', 'extra'], ['releases', APP, 'extra'], ['release', REL, 'extra'],
                ['validate', 'app', manifest, 'extra'],
            ];
            const beforeSurplus = requests.length;
            for (const args of surplus) {
                const r = await runAsync(args, { env });
                assert.strictEqual(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
            }
            assert.strictEqual(requests.length, beforeSurplus, 'surplus operands never make a request');
            assert.strictEqual(requests.length, before + 4);
        });

        await check('releases, release details and API problems keep the server’s code and exit status', async () => {
            const releases = await runAsync(['releases', APP], { env });
            assert.strictEqual(releases.status, 0, releases.stderr);
            assert.match(releases.stdout, new RegExp(`${REL}.*1\\.2\\.3.*published`));
            assert.match(releases.stdout, /trust tier first-party/);
            const one = await runAsync(['release', REL], { env });
            assert.strictEqual(one.status, 0, one.stderr);
            assert.match(one.stdout, /Fixture 1\.2\.3 · published/);
            assert.match(one.stdout, /"name": "Fixture"/);
            const missing = await runAsync(['release', 'rel_01MAEMC3440W0JN6MRBVMEX6SB'], { env });
            assert.strictEqual(missing.status, 1);
            assert.match(missing.stderr, /404 release\.not_found: no such release/);
            assert.strictEqual(missing.stdout, '');
        });

        await check('validate posts the manifest and reports valid and invalid results honestly', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-cli-'));
            dirs.push(dir);
            const file = path.join(dir, 'manifest.json');
            fs.writeFileSync(file, JSON.stringify({ name: 'Fixture' }));
            const ok = await runAsync(['validate', 'app', file], { env });
            assert.strictEqual(ok.status, 0, ok.stderr);
            assert.match(ok.stdout, /Valid app manifest against openvibe-contracts 0\.484\.0/);
            assert.deepStrictEqual(requests.at(-1).body, { kind: 'app', manifest: { name: 'Fixture' } });
            const unsupported = await runAsync(['validate', 'robot', file], { env });
            assert.strictEqual(unsupported.status, 2);
            assert.strictEqual((await runAsync(['validate', 'app', path.join(dir, 'missing.json')], { env })).status, 2);
            validation = { valid: false, warnings: [], errors: [{ path: '/name', message: 'is required' }], contracts_version: '0.484.0' };
            const bad = await runAsync(['validate', 'mod', file], { env });
            assert.strictEqual(bad.status, 1);
            assert.match(bad.stdout, /Invalid mod manifest/);
            assert.match(bad.stdout, /"path":"\/name"/);
            validation = { valid: true, warnings: [], errors: [], contracts_version: '0.484.0' };
        });

        await check('package policy verifies this repository and refuses missing integrity, untrusted sources and spec drift', async () => {
            const repo = run(['packages', 'verify', ROOT]);
            assert.strictEqual(repo.status, 0, repo.stdout + repo.stderr);
            assert.match(repo.stdout, /Package policy v1: \d+ packages verified for openvibe-services@0\.1\.0; digest [0-9a-f]{64}/);

            const good = writeFixture(null);
            dirs.push(good);
            const goodRun = run(['packages', 'verify', good, '--json']);
            assert.strictEqual(goodRun.status, 0, goodRun.stderr);
            const report = JSON.parse(goodRun.stdout);
            assert.deepStrictEqual([report.ok, report.policy_version, report.packages], [true, 1, 1]);

            const peer = writeFixture(null, (p, l) => {
                p.peerDependencies = { react: '>=18' };
                p.peerDependenciesMeta = { react: { optional: true } };
                l.packages[''].peerDependencies = { react: '>=18' };
                l.packages[''].peerDependenciesMeta = { react: { optional: true } };
            });
            dirs.push(peer);
            const peerRun = run(['packages', 'verify', peer, '--json']);
            assert.strictEqual(peerRun.status, 0, peerRun.stdout + peerRun.stderr);
            assert.deepStrictEqual([JSON.parse(peerRun.stdout).ok, JSON.parse(peerRun.stdout).packages], [true, 1]);

            const cases = [
                ['missing integrity', (p, l) => { delete l.packages['node_modules/openvibe-shared'].integrity; }, /lacks sha512 integrity/],
                ['untrusted host', (p, l) => { l.packages['node_modules/openvibe-shared'].resolved = 'https://evil.example/openvibe-shared.tgz'; }, /not allowed/],
                ['first-party tag mismatch', (p, l) => { l.packages['node_modules/openvibe-shared'].version = '4.487.0'; }, /does not match its archive tag/],
                ['file dependency', (p, l) => { p.dependencies['openvibe-shared'] = 'file:../shared.tar.gz'; l.packages[''].dependencies['openvibe-shared'] = 'file:../shared.tar.gz'; }, /refused source spec/],
                ['root spec drift', (p, l) => { p.dependencies['openvibe-shared'] = '^4.486.0'; }, /disagree on dependencies/],
                ['link entry', (p, l) => { l.packages['node_modules/openvibe-shared'].link = true; }, /is a link/],
                ['loose lock version', (p, l) => { l.packages['node_modules/openvibe-shared'].version = '4.x'; }, /has no exact version/],
                ['loose root version', (p, l) => { p.version = '1.x'; l.packages[''].version = '1.x'; }, /version 1\.x is not an exact version/],
                ['root version drift', (p, l) => { l.packages[''].version = '2.0.0'; }, /disagree on version/],
                ['root name drift', (p, l) => { l.packages[''].name = 'other'; }, /disagree on name/],
                ['peer spec drift', (p, l) => { p.peerDependencies = { react: '>=18' }; l.packages[''].peerDependencies = { react: '>=19' }; }, /disagree on peerDependencies/],
                ['refused peer spec', (p, l) => { p.peerDependencies = { react: 'git+https://evil.example/react.git' }; l.packages[''].peerDependencies = { react: 'git+https://evil.example/react.git' }; }, /refused source spec/],
            ];
            for (const [name, mutate, pattern] of cases) {
                const dir = writeFixture(null, mutate);
                dirs.push(dir);
                const r = run(['packages', 'verify', dir]);
                assert.strictEqual(r.status, 3, `${name}: ${r.stdout}${r.stderr}`);
                assert.match(r.stdout, pattern, name);
            }
        });

        await check('packages install verifies first, records an audit line and runs only the lockfile install', async () => {
            const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-cli-bin-'));
            const good = writeFixture(null);
            const bad = writeFixture(null, (p, l) => { delete l.packages['node_modules/openvibe-shared'].integrity; });
            dirs.push(fake, good, bad);
            const marker = path.join(fake, 'npm-called.txt');
            const fakeNpm = path.join(fake, 'npm');
            fs.writeFileSync(fakeNpm, `#!/bin/sh\nprintf '%s\\n' "$@" > "$NPM_MARKER"\nexit 0\n`);
            fs.chmodSync(fakeNpm, 0o755);
            const installEnv = { PATH: `${fake}:${process.env.PATH}`, NPM_MARKER: marker };
            const audit = path.join(fake, 'audit.jsonl');

            const refused = run(['packages', 'install', bad, '--audit-file', audit], { env: installEnv });
            assert.strictEqual(refused.status, 3, refused.stdout + refused.stderr);
            assert.strictEqual(fs.existsSync(marker), false, 'npm never runs for a refused project');
            assert.strictEqual(fs.existsSync(audit), false, 'refused policy writes no audit line');

            const dry = run(['packages', 'install', good, '--dry-run', '--audit-file', audit], { env: installEnv });
            assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
            assert.strictEqual(fs.existsSync(marker), false, '--dry-run stops before npm');
            const dryAudit = JSON.parse(fs.readFileSync(audit, 'utf8').trim());
            assert.deepStrictEqual([dryAudit.dry_run, dryAudit.policy_version, dryAudit.packages], [true, 1, 1]);

            const installed = run(['packages', 'install', good, '--audit-file', audit], { env: installEnv });
            assert.strictEqual(installed.status, 0, installed.stdout + installed.stderr);
            assert.strictEqual(installed.stdout.includes('Install audit: policy v1'), true);
            assert.deepStrictEqual(fs.readFileSync(marker, 'utf8').trim().split('\n'), ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
            const lines = fs.readFileSync(audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
            assert.strictEqual(lines.length, 2, 'one dry-run entry and one install entry');
            const last = lines[1];
            assert.deepStrictEqual([last.policy_version, last.packages, last.dry_run, last.command], [1, 1, false, 'npm ci --ignore-scripts --no-audit --no-fund']);
            assert.match(last.digest, /^[0-9a-f]{64}$/);
            assert.strictEqual(path.isAbsolute(last.dir), true);

            const noisyNpm = `#!/bin/sh\nprintf 'npm stdout noise\\n'\nprintf 'npm stderr noise\\n' >&2\nexit 2\n`;
            fs.writeFileSync(fakeNpm, noisyNpm);
            fs.chmodSync(fakeNpm, 0o755);
            const jsonFail = run(['packages', 'install', good, '--json'], { env: installEnv });
            assert.strictEqual(jsonFail.status, 1, 'npm status 2 is not this CLI\'s usage code');
            const one = JSON.parse(jsonFail.stdout);
            assert.strictEqual(one.ok, true);
            assert.strictEqual(one.install.status, 2);
            assert.match(one.install.stdout, /npm stdout noise/);
            assert.match(one.install.stderr, /npm stderr noise/);
            assert.ok(!jsonFail.stdout.includes('npm stdout noise\nnpm'), 'subprocess output is inside the JSON, never mixed around it');
            assert.strictEqual(jsonFail.stdout.trim()[0], '{');
            assert.strictEqual(jsonFail.stdout.trim().slice(-1), '}');
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
        for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
    return done();
}

main().catch((e) => { console.error(e); process.exit(1); });
