import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { Address, Networks, xdr } from "@stellar/stellar-sdk";

// Writer side of the public Testnet event archive (Task 2 plan §2–§3): the
// archive format, deterministic rendering, strict parsing, the generation gate
// and grace retention. Pure: no file system, network or clock. Every value here
// is public on-chain event data.

export const FORMAT = "stellar-confidential-event-archive/1";
export const PERIOD_LEDGERS = 500_000;

export type Config = {
  networkPassphrase: string;
  wrapperContractId: string;
  deployment: { ledger: number; hash: string };
};

export const TESTNET: Config = {
  networkPassphrase: Networks.TESTNET,
  // The upstream stellar-confidential 0.8.0 Testnet token and its deployment ledger.
  wrapperContractId: "CA642WUED6PACAQGVKSXND3DRSXGR7DP2L7TRHZORPWEPNRVGGN4L4ED",
  deployment: {
    ledger: 5_371_973,
    hash: "942f5f96afc56224f8cc4e33d6f7f9c0bb1c65566e8f1b562bf0b0f9fa830e0e",
  },
};

export type ArchiveRecord = {
  ledger: number;
  txHash: string;
  txOrder: number;
  opIndex: number;
  eventIndex: number;
  contractId: string;
  topics: string[];
  value: string;
};
export type Provenance = "lake-scan" | "rpc";
export type Range = { from: number; to: number };
export type Interval = Range & { provenance: Provenance };

// One archive generation: everything the published tree is derived from.
export type Generation = {
  scannedThrough: number;
  anchorHash: string;
  // Sorted by full chain position, one record per position.
  records: ArchiveRecord[];
  // Contiguous from the deployment ledger to scannedThrough, empty ledgers
  // included; neighbouring intervals never share a provenance.
  intervals: Interval[];
  // The open period's hourly chunks, partitioning [open period start, scannedThrough].
  openChunks: Range[];
};

export type Files = Map<string, Uint8Array>;

// Writer-only bookkeeping in state/retention.json, written only by the dependency-free
// writer (scripts/handoff.mjs), which also parses and validates it.
export type RetentionState = {
  format: string;
  // Objects superseded by the generation whose manifest has this hash; their
  // grace starts only once the writer sees that manifest hosted.
  pending: { manifest: string; paths: string[] } | null;
  grace: Array<{ path: string; since: string }>;
};

const HASH = /^[0-9a-f]{64}$/;
const MAX_LEDGER = 2_147_483_647;
const PROVENANCE = new Set(["lake-scan", "rpc"]);
const RECORD_KEYS = ["ledger", "txHash", "txOrder", "opIndex", "eventIndex", "contractId", "topics", "value"];
const CONTENT_ADDRESSED = [
  /^chunks\/([0-9a-f]{64})\.json$/,
  /^open-([0-9a-f]{64})\.json$/,
  /^accounts\/[0-9a-f]{2}\/index-([0-9a-f]{64})\.json$/,
  /^accounts\/[0-9a-f]{2}\/\d+-([0-9a-f]{64})\.json$/,
];

export function fail(reason: string): never {
  throw new Error(`Archive generation rejected: ${reason}`);
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decodeJson(bytes: Uint8Array, path: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail(`${path} is not JSON`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: unknown, keys: string[], what: string): Record<string, unknown> {
  if (!isObject(value)) fail(`${what} is not an object`);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key, index) => actual[index] !== key)) {
    fail(`${what} has keys ${actual.join(",")}`);
  }
  return value;
}

function isInt(value: unknown, min: number, max = MAX_LEDGER): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

export function comparePosition(left: ArchiveRecord, right: ArchiveRecord): number {
  return (
    left.ledger - right.ledger ||
    left.txOrder - right.txOrder ||
    left.opIndex - right.opIndex ||
    left.eventIndex - right.eventIndex
  );
}

// The chain fields of a record in their canonical order; provenance is never part of it.
export function chainKey(record: ArchiveRecord): string {
  return JSON.stringify(RECORD_KEYS.map((key) => record[key as keyof ArchiveRecord]));
}

function canonicalScVal(encoded: unknown, what: string): xdr.ScVal {
  if (typeof encoded !== "string" || encoded === "") fail(`${what} is not XDR`);
  let value: xdr.ScVal;
  try {
    value = xdr.ScVal.fromXDR(encoded, "base64");
  } catch {
    fail(`${what} is not XDR`);
  }
  if (value.toXDR("base64") !== encoded) fail(`${what} is not canonical XDR`);
  return value;
}

// Validates one record exactly as the browser reader will (app src/protocol/archive.ts).
export function checkRecord(value: unknown, config: Config, range: Range): ArchiveRecord {
  const record = exactKeys(value, RECORD_KEYS, "record");
  if (
    !isInt(record.ledger, range.from, range.to) ||
    typeof record.txHash !== "string" ||
    !HASH.test(record.txHash) ||
    !isInt(record.txOrder, 0, 0xfffff) ||
    !isInt(record.opIndex, 0, 0xfff) ||
    !isInt(record.eventIndex, 0, 4_294_967_295) ||
    record.contractId !== config.wrapperContractId ||
    !Array.isArray(record.topics) ||
    record.topics.length === 0
  ) {
    fail(`record at ledger ${String(record.ledger)} is malformed`);
  }
  const topics = record.topics.map((topic) => canonicalScVal(topic, "topic"));
  if (topics[0].switch().name !== "scvSymbol") fail("record has no event name");
  canonicalScVal(record.value, "value");
  return record as ArchiveRecord;
}

// Addresses the browser can match an account against: every address topic after the name.
function addresses(record: ArchiveRecord): string[] {
  return record.topics.slice(1).flatMap((encoded) => {
    const topic = xdr.ScVal.fromXDR(encoded, "base64");
    if (topic.switch().name !== "scvAddress") return [];
    try {
      return [Address.fromScVal(topic).toString()];
    } catch {
      return [];
    }
  });
}

export function prefixOf(address: string): string {
  return sha256Hex(new TextEncoder().encode(address)).slice(0, 2);
}

export function periodStart(config: Config, ledger: number): number {
  const start = config.deployment.ledger;
  return start + Math.floor((ledger - start) / PERIOD_LEDGERS) * PERIOD_LEDGERS;
}

export function clip(intervals: Interval[], range: Range): Interval[] {
  return intervals.flatMap((interval) => {
    const from = Math.max(interval.from, range.from);
    const to = Math.min(interval.to, range.to);
    return from <= to ? [{ from, to, provenance: interval.provenance }] : [];
  });
}

function merge(intervals: Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const interval of intervals) {
    const last = merged.at(-1);
    if (last && last.provenance === interval.provenance && last.to + 1 === interval.from) {
      last.to = interval.to;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

// Appends coverage (C, to] with its records; a run that completes a period seals it.
export function append(
  config: Config,
  generation: Generation,
  records: ArchiveRecord[],
  range: Range,
  provenance: Provenance,
  anchorHash: string,
): Generation {
  if (range.from !== generation.scannedThrough + 1 || range.to < range.from) {
    fail("new coverage must start right after the archive's last ledger");
  }
  if (records.some((record) => record.ledger < range.from || record.ledger > range.to)) {
    fail(`new records fall outside ledgers ${range.from}–${range.to}`);
  }
  const pieces: Range[] = [];
  for (let from = range.from; from <= range.to; ) {
    const to = Math.min(range.to, periodStart(config, from) + PERIOD_LEDGERS - 1);
    pieces.push({ from, to });
    from = to + 1;
  }
  const openFrom = periodStart(config, range.to + 1);
  return {
    scannedThrough: range.to,
    anchorHash,
    records: [...generation.records, ...records].sort(comparePosition),
    intervals: merge([...generation.intervals, { ...range, provenance }]),
    openChunks: [...generation.openChunks, ...pieces].filter((chunk) => chunk.from >= openFrom),
  };
}

// Renders a generation into its published files, deterministically.
export function render(config: Config, generation: Generation): Files {
  const files: Files = new Map();
  const stored = (prefix: string, value: unknown) => {
    const bytes = encode(value);
    const hash = sha256Hex(bytes);
    files.set(`${prefix}${hash}.json`, bytes);
    return hash;
  };
  const inRange = (range: Range) =>
    generation.records.filter((record) => record.ledger >= range.from && record.ledger <= range.to);
  const chunk = (range: Range) =>
    stored("chunks/", { format: FORMAT, from: range.from, to: range.to, records: inRange(range) });

  const scanned = generation.scannedThrough;
  const openFrom = periodStart(config, scanned + 1);
  const sealed: Range[] = [];
  for (let from = config.deployment.ledger; from < openFrom; from += PERIOD_LEDGERS) {
    sealed.push({ from, to: from + PERIOD_LEDGERS - 1 });
  }
  const periods = sealed.map((range) => ({
    from: range.from,
    to: range.to,
    chunk: chunk(range),
    intervals: clip(generation.intervals, range),
  }));
  const openIndex = stored("open-", {
    format: FORMAT,
    from: openFrom,
    to: scanned,
    chunks: generation.openChunks.map((range) => ({ from: range.from, to: range.to, hash: chunk(range) })),
  });

  // Account shards: every record naming an address in the prefix, per period.
  const shardPeriods = scanned >= openFrom ? [...sealed, { from: openFrom, to: scanned }] : sealed;
  const byPrefix = new Map<string, ArchiveRecord[]>();
  for (const record of generation.records) {
    for (const prefix of new Set(addresses(record).map(prefixOf))) {
      byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), record]);
    }
  }
  const prefixes: string[] = [];
  for (let byte = 0; byte < 256; byte += 1) {
    const prefix = byte.toString(16).padStart(2, "0");
    const records = byPrefix.get(prefix) ?? [];
    const segments = shardPeriods.flatMap((range) => {
      const inPeriod = records.filter((record) => record.ledger >= range.from && record.ledger <= range.to);
      if (inPeriod.length === 0) return [];
      // A segment ends at its last event, not at the period's current end, so an
      // hourly append rewrites only the prefixes that gained an event.
      const to = inPeriod.at(-1)!.ledger;
      const hash = stored(`accounts/${prefix}/${range.from}-`, {
        format: FORMAT,
        prefix,
        from: range.from,
        to,
        records: inPeriod,
      });
      return [{ from: range.from, to, hash }];
    });
    prefixes.push(stored(`accounts/${prefix}/index-`, { format: FORMAT, prefix, segments }));
  }

  files.set(
    "manifest.json",
    encode({
      format: FORMAT,
      networkPassphrase: config.networkPassphrase,
      wrapperContractId: config.wrapperContractId,
      deployment: { ledger: config.deployment.ledger, hash: config.deployment.hash },
      scannedThroughLedger: scanned,
      anchor: { ledger: scanned, hash: generation.anchorHash },
      periods,
      open: {
        from: openFrom,
        to: scanned,
        index: openIndex,
        intervals: clip(generation.intervals, { from: openFrom, to: scanned }),
      },
      prefixes,
    }),
  );
  return files;
}

function checkIntervals(value: unknown, range: Range): Interval[] {
  if (!Array.isArray(value)) fail("intervals are not a list");
  let next = range.from;
  const intervals = value.map((item) => {
    const interval = exactKeys(item, ["from", "to", "provenance"], "interval");
    if (interval.from !== next || !isInt(interval.to, next, range.to) || !PROVENANCE.has(interval.provenance as string)) {
      fail(`intervals are not contiguous over ${range.from}–${range.to}`);
    }
    next = (interval.to as number) + 1;
    return interval as Interval;
  });
  if (next !== range.to + 1) fail(`intervals do not cover ${range.from}–${range.to}`);
  return intervals;
}

// Reads a published tree back into its generation, verifying every referenced
// file's hash, every record, and the period and chunk structure.
export function parse(config: Config, files: Files): Generation {
  const read = (path: string) => files.get(path) ?? fail(`${path} is missing`);
  const hashed = (path: string, hash: string) => {
    const bytes = read(path);
    if (sha256Hex(bytes) !== hash) fail(`${path} does not match its hash`);
    return decodeJson(bytes, path);
  };
  const chunkRecords = (hash: unknown, range: Range) => {
    if (typeof hash !== "string" || !HASH.test(hash)) fail("chunk hash is malformed");
    const chunk = exactKeys(hashed(`chunks/${hash}.json`, hash), ["format", "from", "to", "records"], "chunk");
    if (chunk.format !== FORMAT || chunk.from !== range.from || chunk.to !== range.to || !Array.isArray(chunk.records)) {
      fail(`chunk ${range.from}–${range.to} is malformed`);
    }
    return chunk.records.map((record) => checkRecord(record, config, range));
  };

  const manifest = exactKeys(
    decodeJson(read("manifest.json"), "manifest.json"),
    ["format", "networkPassphrase", "wrapperContractId", "deployment", "scannedThroughLedger", "anchor", "periods", "open", "prefixes"],
    "manifest",
  );
  const deployment = exactKeys(manifest.deployment, ["ledger", "hash"], "deployment anchor");
  if (
    manifest.format !== FORMAT ||
    manifest.networkPassphrase !== config.networkPassphrase ||
    manifest.wrapperContractId !== config.wrapperContractId ||
    deployment.ledger !== config.deployment.ledger ||
    deployment.hash !== config.deployment.hash
  ) {
    fail("format, network, wrapper or deployment anchor changed");
  }
  const scanned = manifest.scannedThroughLedger;
  if (!isInt(scanned, config.deployment.ledger)) fail("scanned-through ledger is malformed");
  const anchor = exactKeys(manifest.anchor, ["ledger", "hash"], "anchor");
  if (anchor.ledger !== scanned || typeof anchor.hash !== "string" || !HASH.test(anchor.hash)) {
    fail("anchor does not name the scanned-through ledger");
  }

  const records: ArchiveRecord[] = [];
  const intervals: Interval[] = [];
  let next = config.deployment.ledger;
  if (!Array.isArray(manifest.periods)) fail("period list is malformed");
  for (const item of manifest.periods) {
    const period = exactKeys(item, ["from", "to", "chunk", "intervals"], "period");
    const range = { from: next, to: next + PERIOD_LEDGERS - 1 };
    if (period.from !== range.from || period.to !== range.to || range.to > scanned) {
      fail(`sealed period ${String(period.from)}–${String(period.to)} is not the next full period`);
    }
    records.push(...chunkRecords(period.chunk, range));
    intervals.push(...checkIntervals(period.intervals, range));
    next = range.to + 1;
  }

  const open = exactKeys(manifest.open, ["from", "to", "index", "intervals"], "open period");
  if (open.from !== next || open.to !== scanned || next + PERIOD_LEDGERS - 1 <= scanned) {
    fail("open period does not continue the sealed periods to the scanned-through ledger");
  }
  if (typeof open.index !== "string" || !HASH.test(open.index)) fail("open index hash is malformed");
  const index = exactKeys(hashed(`open-${open.index}.json`, open.index), ["format", "from", "to", "chunks"], "open index");
  if (index.format !== FORMAT || index.from !== next || index.to !== scanned || !Array.isArray(index.chunks)) {
    fail("open index is malformed");
  }
  const openChunks: Range[] = [];
  let chunkFrom = next;
  for (const item of index.chunks) {
    const entry = exactKeys(item, ["from", "to", "hash"], "open chunk");
    if (entry.from !== chunkFrom || !isInt(entry.to, chunkFrom, scanned)) fail("open chunks are not contiguous");
    const range = { from: chunkFrom, to: entry.to as number };
    records.push(...chunkRecords(entry.hash, range));
    openChunks.push(range);
    chunkFrom = range.to + 1;
  }
  if (chunkFrom !== scanned + 1) fail("open chunks do not reach the scanned-through ledger");
  intervals.push(...checkIntervals(open.intervals, { from: next, to: scanned }));

  for (let i = 1; i < records.length; i += 1) {
    if (comparePosition(records[i - 1], records[i]) >= 0) fail("records are not in strict chain order");
  }
  if (!Array.isArray(manifest.prefixes) || manifest.prefixes.length !== 256) fail("prefix list is malformed");
  return {
    scannedThrough: scanned,
    anchorHash: anchor.hash,
    records,
    intervals: merge(intervals),
    openChunks,
  };
}

// The republish gate (plan §3): the committed tree, unchanged, must be exactly its
// generation's derived files plus the objects its retention state keeps, each
// intact. The caller checks the live anchor.
export function validateCommitted(config: Config, files: Files, state: RetentionState): Generation {
  const generation = parse(config, files);
  const rendered = render(config, generation);
  for (const [path, bytes] of rendered) {
    const actual = files.get(path);
    if (!actual || sha256Hex(actual) !== sha256Hex(bytes)) fail(`${path} differs from its re-derivation`);
  }
  if (state.pending && state.pending.manifest !== sha256Hex(files.get("manifest.json")!)) {
    fail("pending objects do not name the committed manifest");
  }
  const retained = new Set([...(state.pending?.paths ?? []), ...state.grace.map((entry) => entry.path)]);
  for (const path of retained) {
    const bytes = files.get(path) ?? fail(`retained ${path} is missing`);
    const name = CONTENT_ADDRESSED.map((pattern) => pattern.exec(path)).find(Boolean);
    if (rendered.has(path) || !name || sha256Hex(bytes) !== name[1]) fail(`retained ${path} does not match its hash`);
  }
  for (const path of files.keys()) {
    if (!rendered.has(path) && !retained.has(path)) fail(`unexpected file ${path}`);
  }
  return generation;
}

// The generation gate (plan §3). Runs before every publish, on the exact bytes
// to be uploaded; any failure publishes nothing and leaves the hosted generation live.
export function validateGeneration({
  config,
  previous,
  next,
  liveAnchor,
}: {
  config: Config;
  // The committed tree, including any retained objects.
  previous: Files;
  // The derived files of the next generation, exactly as handed to the writer.
  next: Files;
  liveAnchor: { ledger: number; hash: string };
}): Generation {
  const before = parse(config, previous);
  const after = parse(config, next);
  const covered = before.scannedThrough;

  // 1. Records and intervals over everything previously covered are unchanged.
  if (after.scannedThrough < covered) fail("coverage moved backwards");
  const kept = after.records.filter((record) => record.ledger <= covered);
  if (kept.length !== before.records.length || kept.some((record, i) => chainKey(record) !== chainKey(before.records[i]))) {
    fail("previously archived records changed");
  }
  const keptIntervals = clip(after.intervals, { from: config.deployment.ledger, to: covered });
  if (JSON.stringify(keptIntervals) !== JSON.stringify(before.intervals)) fail("previous provenance intervals changed");

  // 2. New coverage starts at C + 1: hourly chunks of a still-open period are kept as they were.
  if (periodStart(config, after.scannedThrough + 1) === periodStart(config, covered + 1)) {
    const prefix = after.openChunks.slice(0, before.openChunks.length);
    if (JSON.stringify(prefix) !== JSON.stringify(before.openChunks)) fail("open-period chunks changed");
  }

  // 3–4. Shards, prefix indexes, period list and every hash are re-derived from the chunks.
  const rendered = render(config, after);
  for (const [path, bytes] of rendered) {
    const actual = next.get(path);
    if (!actual || sha256Hex(actual) !== sha256Hex(bytes)) fail(`${path} differs from its re-derivation`);
  }
  if (liveAnchor.ledger !== after.scannedThrough || liveAnchor.hash !== after.anchorHash) {
    fail("anchor does not match the live ledger");
  }

  // 5. The handoff carries derived files only. Retention (which superseded objects stay
  // published, and when their grace starts) is decided by the dependency-free writer
  // from its own observation of the hosted manifest and the committed state.
  for (const path of next.keys()) {
    if (!rendered.has(path)) fail(`unexpected file ${path}`);
  }
  return after;
}
