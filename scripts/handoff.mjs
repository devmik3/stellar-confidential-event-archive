// @ts-check
// The trusted writer side of the collect workflow (Task 2 plan §1, §2 and the §6
// handoff pattern). Plain JavaScript with Node built-ins only, so the `write` job runs
// it on the runner's Node without installing anything.
//
//   pack      (generate job) lists the derived files it hands on, bound to this run and
//             to the mode it ran; the writer refuses a handoff made in another mode.
//   install   (write job) verifies that handoff, observes the hosted manifest itself,
//             decides retention against the committed state with its own clock, and
//             replaces site/ and state/. With MODE=republish it only verifies that the
//             handoff is exactly the committed generation and leaves both untouched.
//   publish   (write job) commits, pushes to main and confirms remote main is exactly
//             that commit, even when nothing changed. Only then is site/ uploaded for Pages.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const ARCHIVE_ORIGIN = "https://devmik3.github.io/stellar-confidential-event-archive";
export const GRACE_MS = 24 * 60 * 60 * 1000;
const FORMAT = "stellar-confidential-event-archive/1";
const HANDOFF_FORMAT = "stellar-confidential-event-archive-handoff/1";
const LISTING = "handoff.json";
const MAX_LISTING_BYTES = 4_000_000;
const MAX_FILE_BYTES = 16_000_000;
const MAX_TOTAL_BYTES = 64_000_000;
const MAX_ENTRIES = 20_000;
const HASH = /^[0-9a-f]{64}$/;
// collect and republish come from the collect workflow; backfill and repair from the backfill workflow.
const MODES = ["collect", "republish", "backfill", "repair"];
// main for the collect writer; backfill/<run id> for a backfill or repair review branch.
const BRANCH = /^(main|backfill\/\d{1,20})$/;
const EMPTY_STATE = { format: FORMAT, pending: null, grace: [] };
// Derived archive files, relative to site/; a content-addressed name must match its bytes.
const SITE_FILES = [
  /^manifest\.json$/,
  /^chunks\/([0-9a-f]{64})\.json$/,
  /^open-([0-9a-f]{64})\.json$/,
  /^accounts\/[0-9a-f]{2}\/index-([0-9a-f]{64})\.json$/,
  /^accounts\/[0-9a-f]{2}\/\d{1,10}-([0-9a-f]{64})\.json$/,
];

/** @typedef {{ runId: string, ref: string, sha: string, mode: string }} Run */
/** @typedef {{ format: string, pending: { manifest: string, paths: string[] } | null, grace: Array<{ path: string, since: string }> }} RetentionState */
/** @typedef {Map<string, Buffer>} Files */

/** @param {string} reason @returns {never} */
function reject(reason) {
  throw new Error(`Archive handoff rejected: ${reason}`);
}

/** @param {Uint8Array | string} bytes */
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {string} path */
function siteName(path) {
  return SITE_FILES.map((pattern) => pattern.exec(path)).find(Boolean) ?? null;
}

// Lists the regular files under dir with their sizes from lstat, before any file is
// read: links and other entries fail, and entry counts and sizes are capped.
/** @param {string} dir */
function walk(dir) {
  /** @type {Array<{ path: string, size: number }>} */
  const files = [];
  let entries = 0;
  let total = 0;
  /** @param {string} prefix */
  const visit = (prefix) => {
    for (const name of readdirSync(join(dir, prefix)).sort()) {
      entries += 1;
      if (entries > MAX_ENTRIES) reject("too many entries");
      const path = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(join(dir, path));
      if (stat.isDirectory()) {
        visit(path);
      } else if (stat.isFile()) {
        if (stat.size > MAX_FILE_BYTES) reject(`${path} is too large`);
        total += stat.size;
        if (total > MAX_TOTAL_BYTES) reject("too large in total");
        files.push({ path, size: stat.size });
      } else {
        reject(`${path} is not a regular file`);
      }
    }
  };
  visit("");
  return files;
}

/** @param {string} dir @param {string} path @param {number} size */
function readExact(dir, path, size) {
  const bytes = readFileSync(join(dir, path));
  if (bytes.length !== size) reject(`${path} changed while being read`);
  return bytes;
}

/**
 * Lists every file under dir in handoff.json and returns that listing's sha256.
 * @param {string} dir
 * @param {Run} run
 */
export function pack(dir, run) {
  if (!MODES.includes(run.mode)) reject("unknown mode");
  const files = walk(dir).filter(({ path }) => path !== LISTING).map(({ path, size }) => {
    const bytes = readExact(dir, path, size);
    return { path, size, sha256: sha256(bytes) };
  });
  const listing = JSON.stringify({ format: HANDOFF_FORMAT, runId: run.runId, ref: run.ref, sha: run.sha, mode: run.mode, files });
  writeFileSync(join(dir, LISTING), listing);
  return sha256(listing);
}

/**
 * Verifies the handoff in dir and returns its derived files keyed by their path under site/.
 * @param {string} dir
 * @param {Run & { digest: string }} expected
 * @returns {Files}
 */
export function verify(dir, expected) {
  const onDisk = walk(dir);
  const listingEntry = onDisk.find(({ path }) => path === LISTING) ?? reject("listing is missing");
  if (listingEntry.size > MAX_LISTING_BYTES) reject("listing is too large");
  const bytes = readExact(dir, LISTING, listingEntry.size);
  if (!HASH.test(expected.digest) || sha256(bytes) !== expected.digest) {
    reject("listing does not match the digest the generate job reported");
  }
  /** @type {any} */
  let listing;
  try {
    listing = JSON.parse(bytes.toString("utf8"));
  } catch {
    reject("listing is not JSON");
  }
  const keys = ["format", "runId", "ref", "sha", "mode", "files"];
  if (typeof listing !== "object" || listing === null || Object.keys(listing).join() !== keys.join()) {
    reject("listing is malformed");
  }
  if (listing.format !== HANDOFF_FORMAT || listing.runId !== expected.runId || listing.ref !== expected.ref ||
    listing.sha !== expected.sha || listing.mode !== expected.mode) {
    reject("listing is not from this run, ref, commit and mode");
  }
  if (!Array.isArray(listing.files) || listing.files.length > MAX_ENTRIES) reject("file list is malformed");

  // Every check on names and actual sizes happens before any data file is read.
  const actual = new Map(onDisk.filter(({ path }) => path !== LISTING).map(({ path, size }) => [path, size]));
  /** @type {Array<{ path: string, name: RegExpExecArray, sha256: string, size: number }>} */
  const entries = [];
  for (const entry of listing.files) {
    if (typeof entry !== "object" || entry === null || Object.keys(entry).join() !== "path,size,sha256") {
      reject("file entry is malformed");
    }
    const { path, size } = entry;
    const name = typeof path === "string" && path.startsWith("site/") ? siteName(path.slice(5)) : null;
    if (!name || entries.some((seen) => seen.path === path)) reject(`${String(path)} is not a derived archive file`);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) reject(`${path} is too large`);
    if (actual.get(path) !== size) reject(`${path} is not the size the listing states`);
    entries.push({ path, name, sha256: entry.sha256, size });
  }
  if (actual.size !== entries.length) reject("files on disk differ from the listing");
  if (!entries.some(({ path }) => path === "site/manifest.json")) reject("manifest is missing");

  /** @type {Files} */
  const files = new Map();
  for (const { path, name, sha256: listed, size } of entries) {
    const data = readExact(dir, path, size);
    const digest = sha256(data);
    if (digest !== listed || (name[1] !== undefined && name[1] !== digest)) reject(`${path} does not match its hash`);
    try {
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    } catch {
      reject(`${path} is not JSON data`);
    }
    files.set(path.slice(5), data);
  }
  return files;
}

/** @param {unknown} value */
function isoTime(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** @param {Uint8Array} bytes @returns {RetentionState} */
export function parseRetention(bytes) {
  /** @type {any} */
  let state;
  try {
    state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    reject("retention state is not JSON");
  }
  if (typeof state !== "object" || state === null || Object.keys(state).join() !== "format,pending,grace" ||
    state.format !== FORMAT || !Array.isArray(state.grace)) {
    reject("retention state is malformed");
  }
  if (state.pending !== null) {
    const { pending } = state;
    if (typeof pending !== "object" || Object.keys(pending).join() !== "manifest,paths" || !HASH.test(pending.manifest) ||
      !Array.isArray(pending.paths) || pending.paths.some((/** @type {unknown} */ path) => typeof path !== "string")) {
      reject("pending retention is malformed");
    }
  }
  for (const entry of state.grace) {
    if (typeof entry !== "object" || entry === null || Object.keys(entry).join() !== "path,since" ||
      typeof entry.path !== "string" || !isoTime(entry.since)) {
      reject("grace entry is malformed");
    }
  }
  return state;
}

/** @param {RetentionState} state */
export function encodeRetention(state) {
  return JSON.stringify(state);
}

/**
 * The retention transition (plan §2), decided only here. Objects the new generation no
 * longer references stay published; their 24-hour grace starts at the writer's own time
 * once the writer itself sees the superseding manifest hosted. Objects past grace go.
 * @param {{ previous: Files, previousState: RetentionState, rendered: Files, now: number, hostedManifestHash: string | null }} input
 * @returns {{ files: Files, state: RetentionState }}
 */
export function finalize({ previous, previousState, rendered, now, hostedManifestHash }) {
  const pendingBefore = previousState.pending?.paths ?? [];
  const confirmed = previousState.pending !== null && hostedManifestHash === previousState.pending.manifest;
  const grace = previousState.grace.filter((entry) => now - Date.parse(entry.since) < GRACE_MS);
  const pending = new Set(confirmed ? [] : pendingBefore);
  if (confirmed) {
    const since = new Date(now).toISOString();
    grace.push(...pendingBefore.map((path) => ({ path, since })));
  }
  const retained = new Set([...pendingBefore, ...previousState.grace.map((entry) => entry.path)]);
  for (const path of previous.keys()) {
    if (path !== "manifest.json" && !retained.has(path)) pending.add(path);
  }
  const keptGrace = grace.filter((entry) => !rendered.has(entry.path)).sort((a, b) => a.path.localeCompare(b.path));
  const keptPending = [...pending].filter((path) => !rendered.has(path)).sort();
  /** @type {Files} */
  const files = new Map(rendered);
  for (const path of [...keptPending, ...keptGrace.map((entry) => entry.path)]) {
    const bytes = previous.get(path) ?? reject(`retained ${path} is missing from the committed tree`);
    const name = siteName(path);
    if (!name || name[1] === undefined || name[1] !== sha256(bytes)) reject(`retained ${path} does not match its hash`);
    files.set(path, bytes);
  }
  const manifest = rendered.get("manifest.json") ?? reject("manifest is missing");
  return {
    files,
    state: {
      format: FORMAT,
      pending: keptPending.length ? { manifest: sha256(manifest), paths: keptPending } : null,
      grace: keptGrace,
    },
  };
}

/**
 * The sha256 of the manifest GitHub Pages serves now, or null when it can't be read.
 * @param {string} origin
 * @param {typeof fetch} request
 */
export async function observeHosted(origin = ARCHIVE_ORIGIN, request = fetch) {
  try {
    const response = await request(`${origin}/manifest.json?t=${Date.now()}`, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok || !response.body) return null;
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > MAX_FILE_BYTES) {
      await response.body.cancel().catch(() => {});
      return null;
    }
    // Streamed with a cumulative cap: an absent or understated Content-Length can't
    // make the writer buffer an oversized body.
    const reader = response.body.getReader();
    const hash = createHash("sha256");
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return hash.digest("hex");
      total += value.byteLength;
      if (total > MAX_FILE_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      hash.update(value);
    }
  } catch {
    return null;
  }
}

/** @param {string} root @returns {Files} */
function readTree(root) {
  return new Map(walk(root).map(({ path, size }) => [path, readExact(root, path, size)]));
}

/**
 * Verifies a collect handoff, and only then makes the writer's own observation,
 * finalizes retention and replaces repo's site/ and state/. Any rejection leaves them
 * untouched.
 * @param {string} dir
 * @param {string} repo
 * @param {Run & { digest: string }} expected
 * @param {() => Promise<{ now: number, hostedManifestHash: string | null }>} observe
 */
export async function install(dir, repo, expected, observe) {
  const rendered = verify(dir, { ...expected, mode: "collect" });
  const { now, hostedManifestHash } = await observe();
  const previous = readTree(join(repo, "site"));
  const previousState = parseRetention(readFileSync(join(repo, "state", "retention.json")));
  const { files, state } = finalize({ previous, previousState, rendered, now, hostedManifestHash });
  replaceArchive(repo, files, state);
  return state;
}

/** @param {string} repo @param {Files} files @param {RetentionState} state */
function replaceArchive(repo, files, state) {
  rmSync(join(repo, "site"), { recursive: true, force: true });
  for (const [path, bytes] of files) {
    const parts = ["site", ...path.split("/")];
    mkdirSync(join(repo, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(repo, ...parts), bytes, { flag: "wx" });
  }
  mkdirSync(join(repo, "state"), { recursive: true });
  writeFileSync(join(repo, "state", "retention.json"), encodeRetention(state));
}

/** @param {string} path */
function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * push-review (plan §6, job 3): verifies a backfill or repair handoff and stages it for
 * the review branch. A backfill needs a repository with no archive yet and starts empty
 * retention; a repair keeps every superseded object pending. It makes no observation of
 * the hosted archive, so it starts no grace: the collect writer does that after the merge.
 * @param {string} dir
 * @param {string} repo
 * @param {Run & { digest: string }} expected
 * @param {number} now
 */
export function stage(dir, repo, expected, now) {
  if (expected.mode !== "backfill" && expected.mode !== "repair") reject("unknown mode");
  const rendered = verify(dir, expected);
  const exists = present(join(repo, "site")) || present(join(repo, "state"));
  if (expected.mode === "backfill" && exists) reject("this repository already has an archive; run a repair instead");
  if (expected.mode === "repair" && !exists) reject("this repository has no archive to repair");
  const previous = expected.mode === "backfill" ? new Map() : readTree(join(repo, "site"));
  const previousState = expected.mode === "backfill"
    ? EMPTY_STATE
    : parseRetention(readFileSync(join(repo, "state", "retention.json")));
  const { files, state } = finalize({ previous, previousState, rendered, now, hostedManifestHash: null });
  replaceArchive(repo, files, state);
  return state;
}

/**
 * Republish (plan §3): the handoff must be exactly the committed generation's derived
 * files, byte for byte, and site/ and state/ stay as committed. No observation and no
 * clock, so nothing is pruned; the next ordinary collect applies any expiry.
 * @param {string} dir
 * @param {string} repo
 * @param {Run & { digest: string }} expected
 */
export function republish(dir, repo, expected) {
  const handed = verify(dir, { ...expected, mode: "republish" });
  const committedSite = readTree(join(repo, "site"));
  const state = parseRetention(readFileSync(join(repo, "state", "retention.json")));
  const retained = new Set([...(state.pending?.paths ?? []), ...state.grace.map((entry) => entry.path)]);
  const derived = [...committedSite.keys()].filter((path) => !retained.has(path));
  if (derived.length !== handed.size ||
    derived.some((path) => !handed.get(path)?.equals(/** @type {Buffer} */ (committedSite.get(path))))) {
    reject("it does not match the committed generation");
  }
  return state;
}

/**
 * Commits site/ and state/ (if they changed), pushes to main, and requires remote main
 * to be exactly the commit it holds, so a stale no-op or a rejected push never reaches
 * the Pages upload. Git errors are reported without their text, which may hold the URL.
 * The review branch (backfill/<run id>) works the same way and never touches main.
 * @param {{ repo: string, remote: string, message: string, branch?: string }} input
 */
export function publish({ repo, remote, message, branch = "main" }) {
  if (!BRANCH.test(branch)) reject(`${branch} is not an archive branch`);
  /** @param {string[]} args */
  const git = (...args) => {
    try {
      return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch {
      return reject(`git ${args[0]} failed`);
    }
  };
  git("add", "-A", "--", "site", "state");
  const staged = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: repo, stdio: "ignore" }).status;
  if (staged === 1) {
    git("-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit", "-q", "-m", message);
  } else if (staged !== 0) {
    reject("git diff failed");
  }
  if (git("status", "--porcelain")) reject("the working tree differs from the commit");
  const head = git("rev-parse", "HEAD");
  try {
    execFileSync("git", ["push", "-q", remote, `HEAD:refs/heads/${branch}`], { cwd: repo, stdio: "ignore" });
  } catch {
    reject(`push to ${branch} was rejected`);
  }
  const remoteHead = git("ls-remote", remote, `refs/heads/${branch}`).split(/\s+/)[0];
  if (remoteHead !== head) reject(`remote ${branch} is not the commit this run wrote`);
  return head;
}

// Workflow entry points; run, ref and commit come from the runner's environment.
//   node scripts/handoff.mjs pack out                    (generate job; MODE)
//   node scripts/handoff.mjs install <handoff> .         (write job; EXPECTED_DIGEST, MODE)
//   node scripts/handoff.mjs publish .                   (write job; TOKEN, SCANNED)
//   node scripts/handoff.mjs stage <handoff> .           (push-review job; EXPECTED_DIGEST, MODE)
//   node scripts/handoff.mjs review .                    (push-review job; TOKEN, SCANNED, MODE)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, dir, repo] = process.argv.slice(2);
  const run = {
    runId: process.env.GITHUB_RUN_ID ?? "",
    ref: process.env.GITHUB_REF ?? "",
    sha: process.env.GITHUB_SHA ?? "",
    // Scheduled runs have no inputs, so an empty MODE is collect, as in cli.ts.
    mode: process.env.MODE || "collect",
  };
  if (!run.runId || !run.ref || !run.sha || !dir) reject("missing run context or directory");
  if (command === "pack") {
    const digest = pack(dir, run);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `handoff=${digest}\n`);
    console.log(`Packed handoff ${digest}.`);
  } else if (command === "install" && repo && run.mode === "republish") {
    republish(dir, repo, { ...run, digest: process.env.EXPECTED_DIGEST ?? "" });
    console.log("Verified the handoff is the committed generation; site/ and state/ are unchanged.");
  } else if (command === "install" && repo) {
    if (run.mode !== "collect") reject("unknown mode");
    const observe = async () => ({ hostedManifestHash: await observeHosted(), now: Date.now() });
    const state = await install(dir, repo, { ...run, digest: process.env.EXPECTED_DIGEST ?? "" }, observe);
    console.log(`Installed the verified handoff; ${state.pending?.paths.length ?? 0} pending and ${state.grace.length} in grace.`);
  } else if (command === "stage" && repo) {
    const state = stage(dir, repo, { ...run, digest: process.env.EXPECTED_DIGEST ?? "" }, Date.now());
    console.log(`Staged the verified ${run.mode} handoff; ${state.pending?.paths.length ?? 0} pending and ${state.grace.length} in grace.`);
  } else if (command === "publish" || command === "review") {
    const scanned = process.env.SCANNED ?? "";
    const repository = process.env.GITHUB_REPOSITORY ?? "";
    if (!/^\d{1,10}$/.test(scanned) || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !process.env.TOKEN) {
      reject("missing publish context");
    }
    if (command === "review" && run.mode !== "backfill" && run.mode !== "repair") reject("unknown mode");
    if (command === "review" && !/^\d{1,20}$/.test(run.runId)) reject("missing run context or directory");
    const branch = command === "review" ? `backfill/${run.runId}` : "main";
    const head = publish({
      repo: dir,
      remote: `https://x-access-token:${process.env.TOKEN}@github.com/${repository}.git`,
      message: command === "review" ? `${run.mode === "backfill" ? "Backfill" : "Repair"} through ledger ${scanned}, for review` : `Collect through ledger ${scanned}`,
      branch,
    });
    console.log(`Remote ${branch} is ${head}.`);
  } else {
    reject("usage: handoff.mjs pack <dir> | install <handoff> <repo> | publish <repo> | stage <handoff> <repo> | review <repo>");
  }
}
