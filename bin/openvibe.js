#!/usr/bin/env node
'use strict';

/**
 * openvibe — one first-party OpenVibe CLI entry point (plan new 342).
 *
 * Read-only product commands call the public OpenVibe.Services API (https://openvibe.services by default,
 * or OPENVIBE_URL / --base-url); tooling commands verify a project's dependencies against the auditable
 * package policy and run an explicit `npm ci` only after it passes.
 *
 *   openvibe docs versions
 *   openvibe docs contract <id>
 *   openvibe docs api <service>
 *   openvibe releases <app_id>
 *   openvibe release <release_id>
 *   openvibe validate <app|mod> <manifest.json>
 *   openvibe packages verify [dir] [--json]
 *   openvibe packages install [dir] [--audit-file file] [--dry-run] [--json]
 *
 * Global: --base-url URL, --json, --help, --version. Exit 0 ok, 1 request/run failed, 2 usage, 3 package policy refused.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const pkg = require('../package.json');
const { verifyProject, POLICY_VERSION } = require('../server/domain/package-policy');

const EXIT = { OK: 0, ERROR: 1, USAGE: 2, REFUSED: 3 };
const BASE_DEFAULT = 'https://openvibe.services';
const INSTALL_ARGS = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
const CONTRACT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:@[0-9]{1,4})?$/;
const SERVICE_RE = /^[a-z][a-z0-9-]{0,40}$/;
const APP_RE = /^app_[0-9A-HJKMNP-TV-Z]{26}$/;
const REL_RE = /^rel_[0-9A-HJKMNP-TV-Z]{26}$/;

class CliError extends Error {
    constructor(code, message, exit = EXIT.ERROR) {
        super(message);
        this.code = code;
        this.exit = exit;
    }
}

const HELP = `openvibe ${pkg.version} — OpenVibe's first-party command line

Usage: openvibe <scope> <command> [arguments] [options]

Product (public OpenVibe.Services API; default ${BASE_DEFAULT}):
  docs versions                     contracts and SDK versions the reference was generated from
  docs contract <id>                one versioned contract schema (JSON)
  docs api <service>                one service's OpenAPI 3.1 document (JSON)
  releases <app_id>                 an app's public releases and trust tier
  release <release_id>              one public release with its manifest
  validate <app|mod> <file>         validate a manifest with openvibe-contracts

Tooling:
  packages verify [dir]             check package.json + package-lock.json against the package policy
  packages install [dir]            verify, then run npm ci --ignore-scripts --no-audit --no-fund
                                    (--audit-file <path> appends the verified digest; --dry-run stops before npm)

Options:
  --base-url URL   OpenVibe.Services origin (or OPENVIBE_URL)
  --json           machine-readable output where a human summary exists
  --help, -h       this help
  --version, -V    the CLI version

Package policy v${POLICY_VERSION}: every lock entry needs an exact version, sha512 integrity and an allowed
https origin (registry.npmjs.org, or a pinned vX.Y.Z archive on git.openvibe.codes). Install runs with
scripts disabled; the verified policy report and package digest are written before npm starts.
Exit codes: 0 ok · 1 request/run failed · 2 usage · 3 package policy refused.`;

function parseArgv(argv) {
    const opts = { _: [], json: false, help: false, version: false, baseUrl: '', auditFile: '', dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const eq = a.startsWith('--') ? a.indexOf('=') : -1;
        const key = eq > 0 ? a.slice(0, eq) : a;
        const inline = eq > 0 ? a.slice(eq + 1) : null;
        const take = () => {
            if (inline != null) return inline;
            const v = argv[++i];
            if (v == null || v.startsWith('--')) throw new CliError('cli.usage', `${key} needs a value`, EXIT.USAGE);
            return v;
        };
        if (key === '--json') opts.json = true;
        else if (key === '--dry-run') opts.dryRun = true;
        else if (key === '--help' || key === '-h') opts.help = true;
        else if (key === '--version' || key === '-V') opts.version = true;
        else if (key === '--base-url') opts.baseUrl = take();
        else if (key === '--audit-file') opts.auditFile = take();
        else if (a.startsWith('-')) throw new CliError('cli.usage', `unknown option ${a}`, EXIT.USAGE);
        else opts._.push(a);
    }
    if (opts.baseUrl) {
        let url;
        try { url = new URL(opts.baseUrl); } catch { throw new CliError('cli.usage', '--base-url must be an http(s) URL', EXIT.USAGE); }
        if (!/^https?:$/.test(url.protocol)) throw new CliError('cli.usage', '--base-url must be an http(s) URL', EXIT.USAGE);
    }
    return opts;
}

function exactArgs(args, count, usage) {
    if (args.length !== count) throw new CliError('cli.usage', `usage: ${usage}`, EXIT.USAGE);
}

async function request(ctx, method, route, body, acceptStatuses = null) {
    const url = `${ctx.baseUrl}${route}`;
    let res;
    try {
        res = await (ctx.fetchImpl || globalThis.fetch)(url, {
            method,
            headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(15_000),
        });
    } catch (e) {
        const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timed out' : (e && e.message) || 'unreachable';
        throw new CliError('cli.request_failed', `could not reach ${url}: ${why}`, EXIT.ERROR);
    }
    const text = await res.text();
    let doc = null;
    try { doc = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!res.ok && !(acceptStatuses && acceptStatuses.includes(res.status))) {
        const code = doc && typeof doc.code === 'string' ? doc.code : `http_${res.status}`;
        const detail = doc && (doc.detail || doc.title) ? String(doc.detail || doc.title) : (text.slice(0, 200) || res.statusText);
        throw new CliError(code, `${res.status} ${code}: ${detail}`, EXIT.ERROR);
    }
    if (doc === null) throw new CliError('cli.invalid_response', `${url} did not answer JSON`, EXIT.ERROR);
    return doc;
}

function print(ctx, text) { ctx.stdout.write(`${text}\n`); }
function printJson(ctx, value) { ctx.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }

async function productCommand(ctx, scope, command, args, opts) {
    if (scope === 'docs') {
        if (command === 'versions') {
            exactArgs(args, 0, 'openvibe docs versions');
            const v = await request(ctx, 'GET', '/api/v1/docs/versions');
            if (opts.json) return printJson(ctx, v);
            return print(ctx, `OpenVibe.Services reference generated at ${v.generated_at} from openvibe-contracts v${v.contracts}${v.contracts_tag ? ` (${v.contracts_tag})` : ''} and openvibe-sdk v${v.sdk}${v.sdk_tag ? ` (${v.sdk_tag})` : ''}: ${v.contracts_count} contracts, ${v.capabilities_count} capabilities.`);
        }
        if (command === 'contract') {
            exactArgs(args, 1, 'openvibe docs contract <id>[@major]');
            const id = args[0];
            if (!CONTRACT_RE.test(id)) throw new CliError('cli.usage', 'contract id must be letters, digits, dots, dashes or underscores, optionally @major', EXIT.USAGE);
            return printJson(ctx, await request(ctx, 'GET', `/docs/contracts/${encodeURIComponent(id)}.json`));
        }
        if (command === 'api') {
            exactArgs(args, 1, 'openvibe docs api <service>');
            const service = args[0];
            if (!SERVICE_RE.test(service)) throw new CliError('cli.usage', 'service must be lowercase letters, digits or dashes', EXIT.USAGE);
            return printJson(ctx, await request(ctx, 'GET', `/docs/api/${encodeURIComponent(service)}.json`));
        }
        throw new CliError('cli.usage', `unknown docs command ${command || '(none)'}; use versions, contract or api`, EXIT.USAGE);
    }
    if (scope === 'releases') {
        exactArgs(args, 1, 'openvibe releases <app_id>');
        const app = args[0];
        if (!APP_RE.test(app)) throw new CliError('cli.usage', 'app id must look like app_…', EXIT.USAGE);
        const v = await request(ctx, 'GET', `/api/v1/apps/${encodeURIComponent(app)}/releases`);
        if (opts.json) return printJson(ctx, v);
        print(ctx, `App ${v.app_id} · trust tier ${v.trust && v.trust.tier ? v.trust.tier : 'unknown'} · ${(v.releases || []).length} public release${(v.releases || []).length === 1 ? '' : 's'}`);
        for (const r of v.releases || []) print(ctx, `  ${r.id}  ${r.name || r.app_id || app} ${r.version || ''}  ${r.status || ''}  ${r.published_at || r.created_at || ''}`);
        return undefined;
    }
    if (scope === 'release') {
        exactArgs(args, 1, 'openvibe release <release_id>');
        const id = args[0];
        if (!REL_RE.test(id)) throw new CliError('cli.usage', 'release id must look like rel_…', EXIT.USAGE);
        const v = await request(ctx, 'GET', `/api/v1/releases/${encodeURIComponent(id)}`);
        if (opts.json || !v.release) return printJson(ctx, v);
        const r = v.release;
        print(ctx, `${r.id} · ${r.name || r.app_id || 'release'} ${r.version || ''} · ${r.status || 'unknown'} · ${r.kind || 'app'} · trust ${r.trust && r.trust.tier ? r.trust.tier : 'unknown'}`);
        if (r.published_at) print(ctx, `Published ${r.published_at}`);
        if (v.manifest) { print(ctx, 'Manifest:'); printJson(ctx, v.manifest); }
        return undefined;
    }
    if (scope === 'validate') {
        exactArgs(args, 2, 'openvibe validate <app|mod> <manifest.json>');
        const kind = args[0];
        if (!['app', 'mod'].includes(kind)) throw new CliError('cli.usage', 'kind must be app or mod', EXIT.USAGE);
        let text;
        try { text = fs.readFileSync(path.resolve(ctx.cwd, args[1]), 'utf8'); }
        catch (e) { throw new CliError('cli.file_unreadable', `could not read ${args[1]}: ${e.message}`, EXIT.USAGE); }
        if (Buffer.byteLength(text) > 1024 * 1024) throw new CliError('cli.file_too_large', 'manifest is larger than 1 MB', EXIT.USAGE);
        let manifest;
        try { manifest = JSON.parse(text); }
        catch (e) { throw new CliError('cli.invalid_json', `${args[1]} is not valid JSON: ${e.message}`, EXIT.USAGE); }
        const v = await request(ctx, 'POST', '/api/v1/manifests/validate', { kind, manifest }, [200, 422]);
        if (opts.json) { printJson(ctx, v); return v.valid ? undefined : EXIT.ERROR; }
        if (v.valid) {
            print(ctx, `Valid ${kind} manifest against openvibe-contracts ${v.contracts_version || 'pinned'}${(v.warnings || []).length ? ` (${v.warnings.length} warning${v.warnings.length === 1 ? '' : 's'})` : ''}.`);
            for (const w of v.warnings || []) print(ctx, `  warning: ${typeof w === 'string' ? w : JSON.stringify(w)}`);
            return undefined;
        }
        print(ctx, `Invalid ${kind} manifest against openvibe-contracts ${v.contracts_version || 'pinned'}.`);
        for (const e of v.errors || []) print(ctx, `  ${typeof e === 'string' ? e : JSON.stringify(e)}`);
        return EXIT.ERROR;
    }
    throw new CliError('cli.usage', `unknown scope ${scope}; run openvibe --help`, EXIT.USAGE);
}

function packageReport(ctx, report, opts) {
    if (opts.json) { printJson(ctx, report); return; }
    if (report.ok) print(ctx, `Package policy v${report.policy_version}: ${report.packages} packages verified${report.package ? ` for ${report.package}@${report.version || '?'}` : ''}; digest ${report.digest}`);
    else {
        print(ctx, `Package policy v${report.policy_version}: refused (${report.problems.length} problem${report.problems.length === 1 ? '' : 's'})`);
        for (const p of report.problems) print(ctx, `  ${p}`);
    }
}

function appendAudit(file, record) {
    const target = path.resolve(file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${JSON.stringify(record)}\n`);
}

function packagesCommand(ctx, command, args, opts) {
    if (command !== 'verify' && command !== 'install') throw new CliError('cli.usage', 'usage: openvibe packages <verify|install> [dir]', EXIT.USAGE);
    if (args.length > 1) throw new CliError('cli.usage', `usage: openvibe packages ${command} [dir]`, EXIT.USAGE);
    const dir = path.resolve(ctx.cwd, args[0] || '.');
    const report = verifyProject({ dir });
    if (!report.ok) { packageReport(ctx, report, opts); return EXIT.REFUSED; }
    if (command === 'verify') { packageReport(ctx, report, opts); return EXIT.OK; }
    const record = {
        at: new Date().toISOString(),
        dir,
        policy_version: report.policy_version,
        digest: report.digest,
        packages: report.packages,
        command: `npm ${INSTALL_ARGS.join(' ')}`,
        dry_run: !!opts.dryRun,
    };
    if (opts.auditFile) appendAudit(opts.auditFile, record);
    if (opts.dryRun) {
        packageReport(ctx, report, opts);
        if (!opts.json) print(ctx, `Install audit: policy v${report.policy_version} digest ${report.digest}; npm ${INSTALL_ARGS.join(' ')}`);
        return EXIT.OK;
    }
    if (!opts.json) {
        packageReport(ctx, report, opts);
        print(ctx, `Install audit: policy v${report.policy_version} digest ${report.digest}; npm ${INSTALL_ARGS.join(' ')}`);
    }
    // Under --json the subprocess never shares stdout: npm's output and status are carried in the one JSON result,
    // and a non-zero run is always exit 1 (never npm's own 2/3, which are this CLI's usage/refused codes).
    const io = opts.json ? { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' } : { stdio: 'inherit' };
    const r = ctx.runner ? ctx.runner('npm', INSTALL_ARGS, { cwd: dir, ...io }) : spawnSync('npm', INSTALL_ARGS, { cwd: dir, ...io });
    const failed = !!(r && (r.error || r.status !== 0));
    if (opts.json) {
        printJson(ctx, {
            ...report,
            install: {
                command: `npm ${INSTALL_ARGS.join(' ')}`,
                status: r && typeof r.status === 'number' ? r.status : null,
                ...(r && r.error ? { error: String(r.error.message || r.error) } : {}),
                stdout: r && typeof r.stdout === 'string' ? r.stdout : '',
                stderr: r && typeof r.stderr === 'string' ? r.stderr : '',
            },
        });
        return failed ? EXIT.ERROR : EXIT.OK;
    }
    if (r && r.error) { ctx.stderr.write(`could not run npm: ${r.error.message}\n`); return EXIT.ERROR; }
    if (r && r.status !== 0) { ctx.stderr.write(`npm exited with status ${r.status}\n`); return EXIT.ERROR; }
    return EXIT.OK;
}

/**
 * runCli(argv, { stdout, stderr, cwd, env, fetchImpl, runner }) → Promise<exit code>
 */
async function runCli(argv, io = {}) {
    const stdout = io.stdout || process.stdout;
    const stderr = io.stderr || process.stderr;
    const ctx = {
        stdout, stderr,
        cwd: io.cwd || process.cwd(),
        baseUrl: String(io.env && io.env.OPENVIBE_URL || process.env.OPENVIBE_URL || BASE_DEFAULT).replace(/\/+$/, ''),
        fetchImpl: io.fetchImpl,
        runner: io.runner,
    };
    const writeErr = (text) => stderr.write(`${text}\n`);
    try {
        const opts = parseArgv(argv);
        if (opts.help) { print(ctx, HELP); return EXIT.OK; }
        if (opts.version) { print(ctx, `openvibe ${pkg.version}`); return EXIT.OK; }
        if (opts.baseUrl) ctx.baseUrl = opts.baseUrl.replace(/\/+$/, '');
        const [scope, command, ...args] = opts._;
        if (!scope) { print(ctx, HELP); return EXIT.USAGE; }
        if (scope === 'packages') return packagesCommand(ctx, command, args, opts);
        if (['docs', 'releases', 'release', 'validate'].includes(scope)) {
            if ((scope === 'docs' || scope === 'validate') && !command) throw new CliError('cli.usage', `unknown ${scope} command; run openvibe --help`, EXIT.USAGE);
            if (scope === 'docs') {
                const out = await productCommand(ctx, 'docs', command, args, opts);
                return typeof out === 'number' ? out : EXIT.OK;
            }
            // releases <app>, release <id> and validate <kind> <file> take the first word after the scope as an argument.
            const out = await productCommand(ctx, scope, undefined, [command, ...args].filter((x) => x !== undefined), opts);
            return typeof out === 'number' ? out : EXIT.OK;
        }
        throw new CliError('cli.usage', `unknown scope ${scope}; run openvibe --help`, EXIT.USAGE);
    } catch (e) {
        if (e instanceof CliError) {
            writeErr(`openvibe: ${e.message}`);
            return e.exit;
        }
        writeErr(`openvibe: ${e && e.message ? e.message : String(e)}`);
        return EXIT.ERROR;
    }
}

if (require.main === module) {
    runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { runCli, parseArgv, EXIT, HELP, INSTALL_ARGS };
