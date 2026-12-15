#!/usr/bin/env node
/**
 * NeoDID pin gate.
 *
 * neo-os-did owns the NeoDID files this repository runs and the NeoDID data it
 * reads. vendor/neo-os-did.pin.json names one neo-os-did commit and records,
 * for every pinned file, its path in neo-os-did (`source`), its path in this
 * repository (`dest`) and its upstream SHA-256. The one Services transport
 * adjustment to the Web resolver has an additional mandatory patch digest and
 * output digest. Reverse and forward replay prove the exact upstream and
 * deployed bytes even on CI without the sibling checkout.
 *
 * Consumer code (the worker lane, the resolver and its test, the API handlers,
 * the Rust protocol and enclave-host modules) sits at its consumer path, so its
 * relative imports resolve to this repository's own modules and every platform
 * primitive exists once. vendor/neo-os-did/ holds only NeoDID data this
 * repository reads as data.
 *
 * The gate fails when:
 *   1. the pin is not schema 2: a repository, a full commit id, and a
 *      non-empty list of {source, dest, sha256} entries whose paths are
 *      normalized and repository-relative and whose destinations are unique;
 *   2. an entry pins one of neo-os-did's local stand-ins for a module or data
 *      file this repository owns, or places source code under
 *      vendor/neo-os-did/, where its imports would resolve to a second copy of
 *      this repository's modules;
 *   3. the pin does not declare one of REQUIRED_DESTINATIONS, the NeoDID files
 *      this repository runs or reads: dropping an entry would leave that file
 *      in place but unverified;
 *   4. a dest is missing, is not a regular file, or does not hash to its
 *      sha256, or the Web resolver fails either digest or exact replay;
 *   5. a file under vendor/neo-os-did/ is not a declared dest (an orphan);
 *   6. a sibling neo-os-did checkout is found (NEOOS_DID_CHECKOUT, else
 *      ../neo-os-did or ../../neo-os-did) and its HEAD is not the pin commit,
 *      or a source at the pin commit does not hash to its sha256.
 *      NEOOS_DID_CHECKOUT naming anything but a git checkout is a failure, not
 *      a skipped check.
 *
 * Exported as a function so scripts/check-neodid-vendor.test.mjs can drive each
 * rule against a throwaway tree; run as a CLI it audits this repository. The
 * CLI entry compares real paths, so a symlinked invocation still runs it.
 *
 * CI runs this gate without a neo-os-did checkout (the repository is private),
 * so there only the sibling rules are skipped. Exact patch checks still run.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PIN_FILE = 'vendor/neo-os-did.pin.json';
export const VENDOR_DIR = 'vendor/neo-os-did';
const RESOLVER_SOURCE = 'packages/web/src/neodid-did.ts';
const RESOLVER_DEST = 'apps/web/lib/neodid-did.ts';
const RESOLVER_PATCH = 'vendor/neo-os-did.web-resolver.patch';

/**
 * neo-os-did's local stand-ins for modules and data this repository owns (its
 * README, "Local stand-ins, never vendored"). Entries ending in `/` are
 * directories. Pinning one would bring a second copy of a services-owned
 * module or of the network registry back into this repository.
 */
export const NEVER_VENDORED_SOURCES = Object.freeze([
  'config/networks/',
  'runtime/nitro-worker/src/platform/',
  'runtime/nitro-worker/src/chain/',
  'runtime/nitro-worker/src/oracle/',
  'packages/web/src/config.ts',
  'packages/web/src/networks.ts',
  'packages/web/src/public-config.ts',
  'packages/web/src/onchain-data.ts',
  'packages/web/src/feed-defaults.ts',
  'crates/neo-os-did/src/core.rs',
  'crates/neo-os-did/src/js.rs',
  'crates/neo-os-did/src/stable_stringify.rs',
  'crates/neo-os-core/',
  'runtime/nitro-enclave-host/tests/unit/support.rs',
]);

/**
 * The destinations every pin must declare: the consumer files this repository
 * runs from neo-os-did (the worker lane, the resolver and its test, the seven
 * API handlers, the Rust protocol module and the enclave-host adapter and its
 * tests) and the NeoDID data it reads. A pin that dropped one would still pass
 * the other rules while the file stayed in place unverified, so a missing entry
 * is a failure.
 */
export const REQUIRED_DESTINATIONS = Object.freeze([
  'workers/nitro-worker/src/neodid/index.js',
  RESOLVER_DEST,
  'apps/web/lib/neodid-did-common.ts',
  'apps/web/lib/neodid-did.test.ts',
  'apps/web/app/api/neodid/action-ticket/route.ts',
  'apps/web/app/api/neodid/bind/route.ts',
  'apps/web/app/api/neodid/providers/route.ts',
  'apps/web/app/api/neodid/recovery-ticket/route.ts',
  'apps/web/app/api/neodid/resolve/route.ts',
  'apps/web/app/api/neodid/runtime/route.ts',
  'apps/web/app/api/neodid/zklogin-ticket/route.ts',
  'crates/neo-os-compute/src/neodid.rs',
  'workers/nitro-enclave-host/src/neodid.rs',
  'workers/nitro-enclave-host/tests/unit/neodid.rs',
  'vendor/neo-os-did/docs/NEODID_DID_METHOD.md',
  'vendor/neo-os-did/contracts/build/NeoDIDRegistry.nef',
  'vendor/neo-os-did/contracts/build/NeoDIDRegistry.manifest.json',
]);

/** Extensions of files that run or compile; none of them belongs under vendor/neo-os-did/. */
const CODE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.rs',
]);

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ENTRY_KEYS = new Set(['source', 'dest', 'sha256']);
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function isNeverVendoredSource(source) {
  return NEVER_VENDORED_SOURCES.some((entry) =>
    entry.endsWith('/') ? source.startsWith(entry) : source === entry
  );
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A normalized, forward-slash path inside the repository: no `.`/`..`/empty segment. */
export function isRepoRelativePath(path) {
  return (
    typeof path === 'string' &&
    path !== '' &&
    !path.includes('\\') &&
    !path.startsWith('/') &&
    posix.normalize(path) === path &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

function auditPinShape(pin) {
  if (!isPlainObject(pin)) return [`${PIN_FILE}: expected a JSON object`];
  const problems = [];
  if (pin.schemaVersion !== 2) {
    problems.push(`${PIN_FILE}: schemaVersion must be 2, got ${JSON.stringify(pin.schemaVersion)}`);
  }
  if (typeof pin.repository !== 'string' || pin.repository.trim() === '') {
    problems.push(`${PIN_FILE}: repository is required`);
  }
  if (typeof pin.commit !== 'string' || !FULL_COMMIT.test(pin.commit)) {
    problems.push(`${PIN_FILE}: commit must be a full 40-character lowercase commit id`);
  }
  if (!Array.isArray(pin.files) || pin.files.length === 0) {
    problems.push(`${PIN_FILE}: files must be a non-empty list`);
    return problems;
  }
  const dests = new Set();
  pin.files.forEach((entry, index) => {
    const label = `${PIN_FILE}: files[${index}]`;
    if (!isPlainObject(entry)) {
      problems.push(`${label}: expected an object`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) problems.push(`${label}: unknown property ${key}`);
    }
    if (!isRepoRelativePath(entry.source)) {
      problems.push(`${label}: source must be a normalized repository-relative path`);
    } else if (isNeverVendoredSource(entry.source)) {
      problems.push(
        `${label}: ${entry.source} is a neo-os-did stand-in for a module or data file this repository owns; it is never vendored`
      );
    }
    if (!isRepoRelativePath(entry.dest)) {
      problems.push(`${label}: dest must be a normalized repository-relative path`);
    } else if (entry.dest === PIN_FILE) {
      problems.push(`${label}: dest must not be the pin file itself`);
    } else if (dests.has(entry.dest)) {
      problems.push(`${label}: dest ${entry.dest} is declared more than once`);
    } else {
      dests.add(entry.dest);
      if (
        entry.dest.startsWith(`${VENDOR_DIR}/`) &&
        CODE_EXTENSIONS.has(posix.extname(entry.dest))
      ) {
        problems.push(
          `${label}: ${entry.dest} is code; place it at its consumer path, where its imports resolve to this repository's modules, not under ${VENDOR_DIR}/`
        );
      }
    }
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
      problems.push(`${label}: sha256 must be 64 lowercase hex characters`);
    }
  });
  const resolver = pin.files.find((entry) => entry?.dest === RESOLVER_DEST);
  const patch = pin.webResolverPatch;
  if (resolver || patch !== undefined) {
    if (
      resolver?.source !== RESOLVER_SOURCE ||
      !isPlainObject(patch) ||
      patch.dest !== RESOLVER_DEST ||
      patch.path !== RESOLVER_PATCH ||
      Object.keys(patch).some(
        (key) => !['dest', 'path', 'sha256', 'appliedSha256'].includes(key)
      ) ||
      typeof patch.sha256 !== 'string' ||
      !SHA256.test(patch.sha256) ||
      typeof patch.appliedSha256 !== 'string' ||
      !SHA256.test(patch.appliedSha256)
    ) {
      problems.push(
        `${PIN_FILE}: expected a digest-bound webResolverPatch for ${RESOLVER_DEST} only`
      );
    }
  }
  return problems;
}

function auditRequiredDestinations(files, requiredDestinations) {
  const declared = new Set(files.map((entry) => entry.dest));
  return requiredDestinations
    .filter((dest) => !declared.has(dest))
    .map((dest) => `${PIN_FILE} does not pin required NeoDID destination ${dest}`);
}

// Strict subset of unified diff for this one LF-terminated TypeScript file.
// No file operations, offset search, fuzz, or dependence on git in offline CI.
// Verify every context line, hunk offset and length in both directions.
function replayResolverPatch(bytes, diff, reverse) {
  const lines = bytes.toString('utf8').split('\n');
  const patch = diff.toString('utf8').split('\n');
  if (
    patch.pop() !== '' ||
    patch.length < 3 ||
    patch[0] !== `--- a/${RESOLVER_DEST}` ||
    patch[1] !== `+++ b/${RESOLVER_DEST}`
  ) {
    throw new Error('invalid single-file header');
  }
  const output = [];
  const insert = reverse ? '-' : '+';
  const remove = reverse ? '+' : '-';
  let cursor = 0;
  for (let i = 2; i < patch.length; ) {
    const hunk = /^@@ -([1-9]\d*),([1-9]\d*) \+([1-9]\d*),([1-9]\d*) @@$/.exec(patch[i++]);
    if (!hunk) throw new Error('invalid hunk header');
    const [, a, n, b, m] = hunk.map(Number);
    const [from, take, to, emit] = reverse ? [b, m, a, n] : [a, n, b, m];
    if (from <= cursor || from > lines.length) throw new Error('invalid hunk position');
    output.push(...lines.slice(cursor, from - 1));
    cursor = from - 1;
    if (output.length !== to - 1) throw new Error('unexpected output offset');
    let changed = false;
    while (i < patch.length && !patch[i].startsWith('@@')) {
      const line = patch[i++];
      const op = line[0] ?? ' '; // Empty context line with suppressBlankEmpty.
      const text = line.slice(1);
      if (![' ', '+', '-'].includes(op)) throw new Error('invalid hunk line');
      if (op !== insert && lines[cursor++] !== text) throw new Error('context mismatch');
      if (op !== remove) output.push(text);
      if (op !== ' ') changed = true;
    }
    if (!changed || cursor !== from - 1 + take || output.length !== to - 1 + emit) {
      throw new Error('invalid hunk length or empty change');
    }
  }
  return Buffer.from(output.concat(lines.slice(cursor)).join('\n'));
}

function auditResolverPatch(root, entry, applied, patch) {
  const path = join(root, RESOLVER_PATCH);
  if (!existsSync(path) || !lstatSync(path).isFile()) {
    return `missing or non-regular NeoDID resolver patch: ${RESOLVER_PATCH}`;
  }
  const diff = readFileSync(path);
  if (digest(diff) !== patch.sha256)
    return `NeoDID resolver patch digest mismatch: ${RESOLVER_PATCH}`;
  try {
    const upstream = replayResolverPatch(applied, diff, true);
    if (digest(upstream) !== entry.sha256) return 'NeoDID resolver upstream digest mismatch';
    if (!replayResolverPatch(upstream, diff, false).equals(applied)) {
      return 'NeoDID resolver patch output mismatch';
    }
  } catch (error) {
    return `NeoDID resolver patch replay failed: ${error.message}`;
  }
  return null;
}

function auditDestinations(root, { files, webResolverPatch }) {
  const problems = [];
  for (const entry of files) {
    const file = join(root, entry.dest);
    if (!existsSync(file)) {
      problems.push(`missing pinned NeoDID file: ${entry.dest}`);
      continue;
    }
    if (!lstatSync(file).isFile()) {
      problems.push(`pinned NeoDID file is not a regular file: ${entry.dest}`);
      continue;
    }
    const bytes = readFileSync(file);
    const actual = digest(bytes);
    const patch = entry.dest === RESOLVER_DEST ? webResolverPatch : null;
    const expected = patch ? patch.appliedSha256 : entry.sha256;
    if (actual !== expected) {
      problems.push(`NeoDID pin drift: ${entry.dest} expected ${expected} got ${actual}`);
    } else if (patch) {
      const problem = auditResolverPatch(root, entry, bytes, patch);
      if (problem) problems.push(problem);
    }
  }
  return problems;
}

function listFiles(dir, prefix) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listFiles(join(dir, entry.name), relative));
    else found.push(relative);
  }
  return found;
}

function auditOrphans(root, files) {
  const vendorDir = join(root, VENDOR_DIR);
  if (!existsSync(vendorDir)) return [];
  const declared = new Set(files.map((entry) => entry.dest));
  return listFiles(vendorDir, VENDOR_DIR)
    .sort()
    .filter((file) => !declared.has(file))
    .map((file) => `orphan under ${VENDOR_DIR}/: ${file} is not declared in ${PIN_FILE}`);
}

/** The neo-os-did checkout to compare against, or null when none is present. */
export function findSiblingCheckout(root, env = process.env) {
  const explicit = typeof env.NEOOS_DID_CHECKOUT === 'string' ? env.NEOOS_DID_CHECKOUT.trim() : '';
  if (explicit) return { path: resolve(explicit), explicit: true };
  for (const candidate of [
    resolve(root, '..', 'neo-os-did'),
    resolve(root, '..', '..', 'neo-os-did'),
  ]) {
    if (existsSync(join(candidate, '.git'))) return { path: candidate, explicit: false };
  }
  return null;
}

function git(cwd, args, options = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

function auditSibling(sibling, pin) {
  if (!existsSync(join(sibling.path, '.git'))) {
    return [`NEOOS_DID_CHECKOUT=${sibling.path} is not a git checkout of neo-os-did`];
  }
  let head;
  try {
    head = git(sibling.path, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch (error) {
    return [`could not read the NeoDID sibling checkout ${sibling.path}: ${error.message}`];
  }
  if (head !== pin.commit) {
    return [`NeoDID sibling drift: ${sibling.path} is at ${head}, the pin names ${pin.commit}`];
  }
  const problems = [];
  for (const entry of pin.files) {
    let bytes;
    try {
      bytes = git(sibling.path, ['cat-file', 'blob', `${pin.commit}:${entry.source}`]);
    } catch {
      problems.push(`missing NeoDID source at ${pin.commit}: ${entry.source}`);
      continue;
    }
    const actual = digest(bytes);
    if (actual !== entry.sha256) {
      problems.push(
        `NeoDID source/pin mismatch: ${entry.source} at ${pin.commit} is ${actual}, the pin records ${entry.sha256}`
      );
    }
  }
  return problems;
}

/**
 * Audits the pin of the repository at `root`. Returns the problems found (empty
 * when the tree matches the pin) and a summary of what was checked.
 * `requiredDestinations` defaults to this repository's REQUIRED_DESTINATIONS.
 */
export function checkNeoDidVendor({
  root = REPO_ROOT,
  env = process.env,
  requiredDestinations = REQUIRED_DESTINATIONS,
} = {}) {
  const summary = {
    repository: null,
    commit: null,
    files: 0,
    siblingChecked: false,
    sibling: null,
  };
  const pinPath = join(root, PIN_FILE);
  if (!existsSync(pinPath)) return { problems: [`${PIN_FILE} is missing`], summary };
  let pin;
  try {
    pin = JSON.parse(readFileSync(pinPath, 'utf8'));
  } catch (error) {
    return { problems: [`${PIN_FILE} is not valid JSON: ${error.message}`], summary };
  }
  const shapeProblems = auditPinShape(pin);
  if (shapeProblems.length > 0) return { problems: shapeProblems, summary };
  summary.repository = pin.repository;
  summary.commit = pin.commit;
  summary.files = pin.files.length;
  if (pin.webResolverPatch) {
    summary.webResolver = {
      upstreamSha256: pin.files.find((entry) => entry.dest === RESOLVER_DEST).sha256,
      patchSha256: pin.webResolverPatch.sha256,
      appliedSha256: pin.webResolverPatch.appliedSha256,
    };
  }

  const problems = [
    ...auditRequiredDestinations(pin.files, requiredDestinations),
    ...auditDestinations(root, pin),
    ...auditOrphans(root, pin.files),
  ];
  const sibling = findSiblingCheckout(root, env);
  if (sibling) {
    problems.push(...auditSibling(sibling, pin));
    summary.siblingChecked = true;
    summary.sibling = sibling.path;
  }
  return { problems, summary };
}

function main() {
  const { problems, summary } = checkNeoDidVendor();
  if (problems.length > 0) {
    console.error('NeoDID pin gate failed:');
    for (const problem of problems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(summary));
}

/** True when this file is the process entry point, however it was named. */
function isCliEntry(entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  main();
}
