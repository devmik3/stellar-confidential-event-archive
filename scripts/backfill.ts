import {
  append,
  chainKey,
  clip,
  comparePosition,
  fail,
  parse,
  render,
  sha256Hex,
  validateGeneration,
  type ArchiveRecord,
  type Config,
  type Files,
  type Generation,
  type Range,
} from "./archive.ts";
import { HEAD_MARGIN, scanEvents, type CollectorRpc } from "./collect.ts";
import type { Lake } from "./lake.ts";

// The one-time backfill and the prolonged-outage repair, run in the read-only generate
// job. Every ledger of the range is read from the public data lake (streamed and
// discarded) and every wrapper event of every successful transaction is archived, so no
// discovery service or key is involved. The range is labelled lake-scan.

export const BRIDGE_LEDGERS = 10_000;
const AT_ONCE = 48;
const HASH = /^[0-9a-f]{64}$/;

function isInt(value: unknown, min: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

// Every wrapper event of every ledger in the range. One failed read stops the scan.
async function scannedRecords(lake: Lake, range: Range, progress: (done: number, total: number) => void): Promise<ArchiveRecord[]> {
  const total = range.to - range.from + 1;
  const records: ArchiveRecord[] = [];
  let next = range.from;
  let done = 0;
  let failed = false;
  const worker = async () => {
    while (next <= range.to && !failed) {
      const sequence = next;
      next += 1;
      try {
        records.push(...(await lake.records(sequence)));
      } catch (error) {
        failed = true;
        throw error;
      }
      done += 1;
      if (done % 50_000 === 0 || done === total) progress(done, total);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, total) }, worker));
  if (done !== total) fail("the lake scan did not read every ledger of the range");
  return records.sort(comparePosition);
}

// The same Testnet reset: the store's passphrase and the pinned deployment ledger.
async function sameReset(lake: Lake, config: Config): Promise<void> {
  await lake.checkStore();
  if ((await lake.ledger(config.deployment.ledger)).hash !== config.deployment.hash) {
    fail("lake ledger at the deployment does not match the pinned deployment anchor (another reset)");
  }
}

// The scan ends inside RPC's current window, so RPC can confirm its last ledgers.
async function bridgeEnd(rpc: CollectorRpc, config: Config) {
  if ((await rpc.getNetwork()).passphrase !== config.networkPassphrase) fail("RPC is not on the archive's network");
  const { latestLedger: head, oldestLedger: oldest } = await rpc.getHealth();
  if (!isInt(head, 1) || !isInt(oldest, 1) || oldest >= head) fail("RPC health is malformed");
  const end = oldest + BRIDGE_LEDGERS;
  if (end > head - HEAD_MARGIN) fail("RPC's window is too short to end the bridge inside it");
  return { oldest, end };
}

type Captured = { overlap: Range; events: Set<string>; hash: string };

// Everything RPC must confirm, read right after E is chosen and before the slow lake
// scan, while RPC still serves the whole overlap: a complete scan of
// [oldest + 1, E] (scanEvents fails rather than return a partial one) and E's live hash.
async function capture(rpc: CollectorRpc, config: Config, oldest: number, end: number): Promise<Captured> {
  const overlap = { from: oldest + 1, to: end };
  const events = new Set((await scanEvents(rpc, config, overlap.from, overlap.to)).map(chainKey));
  const live = await rpc.getLedger(end);
  if (!live || live.sequence !== end || !HASH.test(live.hash)) fail(`RPC has no ledger ${end}`);
  return { overlap, events, hash: live.hash };
}

// Symmetric overlap on chain fields between the archive's records and the captured RPC scan.
function checkOverlap(records: ArchiveRecord[], { overlap, events }: Captured): void {
  const archived = new Set(records.filter((record) => record.ledger >= overlap.from && record.ledger <= overlap.to).map(chainKey));
  if (events.size !== archived.size || [...archived].some((key) => !events.has(key))) {
    fail(`the backfill and RPC disagree over ledgers ${overlap.from}–${overlap.to}`);
  }
}

// The new end anchor, re-read live at the end: RPC's ledger E is unchanged since it was
// captured, and the lake's ledger E is that ledger, even with no events.
async function endAnchor(lake: Lake, rpc: CollectorRpc, end: number, captured: Captured): Promise<string> {
  const live = await rpc.getLedger(end);
  if (!live || live.sequence !== end || live.hash !== captured.hash) fail(`RPC's ledger ${end} changed during the run`);
  if ((await lake.ledger(end)).hash !== captured.hash) fail(`lake ledger ${end} does not match RPC`);
  return captured.hash;
}

type Sources = { lake: Lake; rpc: CollectorRpc; config: Config; progress?: (done: number, total: number) => void };

export async function bootstrap({ lake, rpc, config, progress = () => {} }: Sources): Promise<{ files: Files; generation: Generation }> {
  const { oldest, end } = await bridgeEnd(rpc, config);
  const captured = await capture(rpc, config, oldest, end);
  await sameReset(lake, config);
  const range = { from: config.deployment.ledger, to: end };
  const records = await scannedRecords(lake, range, progress);
  // Outside the RPC overlap the lake is the only source. A token with no event at all
  // since its deployment more likely means a wrong contract id than a quiet token.
  if (records.length === 0) fail("the lake scan found no wrapper event since the deployment");
  checkOverlap(records, captured);
  const anchor = await endAnchor(lake, rpc, end, captured);
  const empty: Generation = { scannedThrough: range.from - 1, anchorHash: anchor, records: [], intervals: [], openChunks: [] };
  const files = render(config, append(config, empty, records, range, "lake-scan", anchor));

  // The gate for a first generation: the exact bytes parse back, re-derive identically,
  // cover the range as one scanned interval and end at the verified anchor.
  const generation = parse(config, files);
  for (const [path, bytes] of render(config, generation)) {
    const actual = files.get(path);
    if (!actual || sha256Hex(actual) !== sha256Hex(bytes)) fail(`${path} differs from its re-derivation`);
  }
  if (files.size !== render(config, generation).size || generation.scannedThrough !== end || generation.anchorHash !== anchor ||
    JSON.stringify(generation.intervals) !== JSON.stringify([{ ...range, provenance: "lake-scan" }])) {
    fail("the backfill generation is not one scanned interval to the verified anchor");
  }
  return { files, generation };
}

export async function repair({ lake, rpc, config, previous, progress = () => {} }: Sources & { previous: Files }): Promise<{ files: Files; generation: Generation }> {
  const before = parse(config, previous);
  const covered = before.scannedThrough;
  const { oldest, end } = await bridgeEnd(rpc, config);
  if (covered >= oldest) fail(`the archive reaches ledger ${covered}, inside RPC's window; run the collector instead`);
  const captured = await capture(rpc, config, oldest, end);
  await sameReset(lake, config);
  if ((await lake.ledger(covered)).hash !== before.anchorHash) {
    fail(`lake ledger ${covered} does not match the archive anchor (another reset or a forked archive)`);
  }
  const range = { from: covered + 1, to: end };
  const records = await scannedRecords(lake, range, progress);
  checkOverlap(records, captured);
  const anchor = await endAnchor(lake, rpc, end, captured);
  const files = render(config, append(config, before, records, range, "lake-scan", anchor));
  const generation = validateGeneration({ config, previous, next: files, liveAnchor: { ledger: end, hash: anchor } });
  const bridge = clip(generation.intervals, range);
  if (bridge.length !== 1 || bridge[0].provenance !== "lake-scan") fail("the bridge is not one scanned interval");
  return { files, generation };
}
