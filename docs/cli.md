# openvibe CLI

One first-party command line entry point for OpenVibe's developer platform and local tooling (plan new 342).

## Run it

From a checkout of OpenVibe.Services:

```bash
node bin/openvibe.js --help
```

Installed as a package it is the `openvibe` binary (`bin/openvibe.js`). It has no runtime dependencies
beyond Node 22 and uses the public API at `https://openvibe.services` unless `--base-url` or
`OPENVIBE_URL` names another origin.

## Product commands

Read-only commands over the documented public API:

```bash
openvibe docs versions                 # contracts and SDK versions the reference used
openvibe docs contract errors.problem@1  # one contract schema (plain id or id@major), JSON
openvibe docs api services               # one service's OpenAPI 3.1 document
openvibe releases <app_id>               # an app's public releases and trust tier
openvibe release <release_id>            # one public release with its manifest
openvibe validate app manifest.json      # validate an app or mod manifest
```

Every command takes exactly its named operands (surplus operands are usage errors before any request)
and prints a short human summary where useful; `--json` prints the API document. API problems
(`application/problem+json`) print their HTTP status, code and detail to stderr and exit 1.

## Tooling: verified dependency installation

`openvibe packages` applies one auditable package policy to a project's `package.json` and
`package-lock.json`:

- the root package name, version, license, engines, dependency maps (including peer metadata) in both
  files must agree;
- the root version and every lock entry need an exact semver version and a valid sha512 integrity hash;
- every resolved URL must be https on `registry.npmjs.org`, or a pinned
  `https://git.openvibe.codes/api/v1/repos/openvibers/<repo>/archive/v<semver>.tar.gz` archive whose tag
  matches the locked version;
- git, file, link, alias and untrusted tarball specs are refused.

```bash
openvibe packages verify              # check this checkout, print package count and digest
openvibe packages install --audit-file ~/.local/openvibe-packages.jsonl
openvibe packages install --dry-run   # verify and record policy report, do not run npm
```

`packages install` refuses with exit 3 before running anything when the policy fails. After it passes, it
records the policy version, package digest and count (to `--audit-file` when named, and always in the
printed audit line) and runs `npm ci --ignore-scripts --no-audit --no-fund`. Dependencies are never installed
from an ad-hoc package name or a lock entry without verified integrity. Under `--json`, install prints one
JSON result carrying the report and npm's status/stdout/stderr; a failed npm run exits 1 (never npm's own
2/3, which this CLI reserves for usage and policy refusal).

Exit codes: `0` ok · `1` request/run failed · `2` usage · `3` package policy refused.
