import {
  append,
  chainKey,
  checkRecord,
  comparePosition,
  fail,
  parse,
  render,
  validateCommitted,
  type ArchiveRecord,
  type Config,
  type Files,
  type Generation,
  type RetentionState,
} from "./archive.ts";

// The hourly collector (Task 2 plan §4): verifies the archive is still anchored on
// live RPC, scans new wrapper events from RPC getEvents, checks the overlap both
// ways and builds the next generation. It never publishes; the gate and the
// workflow decide that.

export const SLICE_LEDGERS = 10_000;
export const PAGE_LIMIT = 100;
export const RUN_LEDGERS = 20_000;
export const OVERLAP_LEDGERS = 200;
export const HEAD_MARGIN = 10;
export const LAG_ALARM_LEDGERS = 17_280;

export type EventsRequest = {
  startLedger?: number;
  endLedger?: number;
  filters: Array<{ type: "contract"; contractIds: string[] }>;
  pagination: { cursor?: string; limit: number };
};

// A getEvents event as stellar-rpc serves it in JSON (base64 XDR).
export type RpcEvent = {
  type: string;
  ledger: number;
  contractId: string;
  id: string;
  txHash: string;
  transactionIndex?: number;
  operationIndex?: number;
  inSuccessfulContractCall?: boolean;
  topic: string[];
  value: string;
};

export interface CollectorRpc {
  getNetwork(): Promise<{ passphrase: string }>;
  getHealth(): Promise<{ latestLedger: number; oldestLedger: number }>;
  // The ledger RPC serves at this sequence, or null when it serves none.
  getLedger(sequence: number): Promise<{ sequence: number; hash: string } | null>;
  getEvents(request: EventsRequest): Promise<{ events: RpcEvent[]; cursor: string }>;
}

function parseId(id: string) {
  const match = /^(\d{19})-(\d{10})$/.exec(id);
  if (!match) fail(`event id ${id} is malformed`);
  const toid = BigInt(match[1]);
  const eventIndex = Number(match[2]);
  if (eventIndex > 4_294_967_295) fail(`event id ${id} is malformed`);
  return {
    toid,
    eventIndex,
    ledger: Number(toid >> 32n),
    txOrder: Number((toid >> 12n) & 0xfffffn),
    opIndex: Number(toid & 0xfffn),
  };
}

function compareCursor(left: string, right: string): number {
  const a = parseId(left);
  const b = parseId(right);
  return a.toid < b.toid ? -1 : a.toid > b.toid ? 1 : a.eventIndex - b.eventIndex;
}

// The cursor RPC returns once a scan has passed every event in this ledger.
export function throughLedgerCursor(ledger: number): string {
  const toid = (BigInt(ledger + 1) << 32n) - 1n;
  return `${toid.toString().padStart(19, "0")}-4294967295`;
}

export function toRecord(event: RpcEvent, config: Config): ArchiveRecord {
  if (event.type !== "contract" || event.inSuccessfulContractCall === false) {
    fail(`event ${event.id} is not a successful contract event`);
  }
  // Never rely on the request filter alone: every event must come from the wrapper.
  if (event.contractId !== config.wrapperContractId) fail(`event ${event.id} has another emitter`);
  const position = parseId(event.id);
  if (
    position.ledger !== event.ledger ||
    (event.transactionIndex !== undefined && event.transactionIndex !== position.txOrder) ||
    (event.operationIndex !== undefined && event.operationIndex !== position.opIndex)
  ) {
    fail(`event ${event.id} position does not match its fields`);
  }
  return checkRecord(
    {
      ledger: event.ledger,
      txHash: event.txHash,
      txOrder: position.txOrder,
      opIndex: position.opIndex,
      eventIndex: position.eventIndex,
      contractId: event.contractId,
      topics: event.topic,
      value: event.value,
    },
    config,
    { from: event.ledger, to: event.ledger },
  );
}

// Scans [from, to] in slices of at most 10,000 ledgers. Each slice's first request
// sets explicit bounds (end exclusive); continuations send only the cursor. A
// slice is complete only when RPC's cursor reaches the through-ledger cursor of
// its last ledger; events past it are dropped and a stuck cursor fails the run.
export async function scanEvents(
  rpc: CollectorRpc,
  config: Config,
  from: number,
  to: number,
): Promise<ArchiveRecord[]> {
  const filters = [{ type: "contract" as const, contractIds: [config.wrapperContractId] }];
  const records: ArchiveRecord[] = [];
  for (let start = from; start <= to; start += SLICE_LEDGERS) {
    const end = Math.min(start + SLICE_LEDGERS - 1, to);
    const complete = throughLedgerCursor(end);
    let cursor: string | undefined;
    for (;;) {
      const page = await rpc.getEvents(
        cursor
          ? { filters, pagination: { cursor, limit: PAGE_LIMIT } }
          : { startLedger: start, endLedger: end + 1, filters, pagination: { limit: PAGE_LIMIT } },
      );
      if (!Array.isArray(page.events) || page.events.length > PAGE_LIMIT) fail("getEvents page is malformed");
      for (const event of page.events) {
        if (event.ledger > end) continue;
        if (event.ledger < start) fail(`getEvents returned ledger ${event.ledger} before ${start}`);
        records.push(toRecord(event, config));
      }
      if (typeof page.cursor !== "string") fail("getEvents returned no cursor");
      const reached = compareCursor(page.cursor, complete) >= 0;
      if (cursor && compareCursor(page.cursor, cursor) <= 0 && !reached) fail("getEvents cursor did not advance");
      if (reached) break;
      cursor = page.cursor;
    }
  }
  records.sort(comparePosition);
  const unique: ArchiveRecord[] = [];
  for (const record of records) {
    const prior = unique.at(-1);
    if (prior && comparePosition(prior, record) === 0) {
      if (chainKey(prior) !== chainKey(record)) fail(`two different events at one position in ledger ${record.ledger}`);
      continue;
    }
    unique.push(record);
  }
  return unique;
}

export type CollectResult = {
  // The next generation's derived files only; the writer adds retained objects.
  files: Files;
  scannedThrough: number;
  headLedger: number;
  lag: number;
};

// Network, then the gap, then the exact anchor of the archive's last ledger.
async function checkAnchor(rpc: CollectorRpc, config: Config, generation: Generation) {
  const covered = generation.scannedThrough;
  if ((await rpc.getNetwork()).passphrase !== config.networkPassphrase) fail("RPC is not on the archive's network");
  const health = await rpc.getHealth();
  const head = health.latestLedger;
  const oldest = health.oldestLedger;
  if (!Number.isSafeInteger(head) || !Number.isSafeInteger(oldest) || oldest <= 0 || oldest >= head) {
    fail("RPC health is malformed");
  }
  // Gap first: an archive that ends before RPC's window is never anchored or extended.
  if (covered < oldest) {
    fail(`archive ends at ${covered}, before RPC's oldest ledger ${oldest}; run the outage repair`);
  }
  const live = await rpc.getLedger(covered);
  if (!live || live.sequence !== covered || live.hash !== generation.anchorHash) {
    fail(`ledger ${covered} on RPC does not match the archive anchor (reset or forked archive)`);
  }
  return { head, oldest };
}

// Republish after a failed upload or deploy: validates the committed tree unchanged
// (derived and retained files) against the live anchor and returns its derived files,
// byte for byte. It never scans, so new events can't stand in for the committed generation.
export async function republish({
  rpc,
  config,
  files,
  state,
}: {
  rpc: CollectorRpc;
  config: Config;
  files: Files;
  state: RetentionState;
}): Promise<{ files: Files; scannedThrough: number; lag: number }> {
  const generation = validateCommitted(config, files, state);
  const { head } = await checkAnchor(rpc, config, generation);
  const derived = new Map([...render(config, generation).keys()].map((path) => [path, files.get(path)!]));
  return { files: derived, scannedThrough: generation.scannedThrough, lag: head - generation.scannedThrough };
}

export async function collect({
  rpc,
  config,
  previous,
}: {
  rpc: CollectorRpc;
  config: Config;
  previous: Files;
}): Promise<CollectResult> {
  const before = parse(config, previous);
  const covered = before.scannedThrough;
  const { head, oldest } = await checkAnchor(rpc, config, before);

  let after = before;
  const from = Math.max(covered - (OVERLAP_LEDGERS - 1), oldest + 1);
  const to = Math.min(covered + RUN_LEDGERS, head - HEAD_MARGIN);
  if (to > covered) {
    const scanned = await scanEvents(rpc, config, from, to);
    // Symmetric overlap on chain fields over [from, C]; provenance is never compared.
    const archived = before.records.filter((record) => record.ledger >= from).map(chainKey);
    const fromRpc = scanned.filter((record) => record.ledger <= covered).map(chainKey);
    const rpcKeys = new Set(fromRpc);
    if (archived.length !== fromRpc.length || archived.some((key) => !rpcKeys.has(key))) {
      fail(`archive and RPC disagree over ledgers ${from}–${covered}`);
    }
    const end = await rpc.getLedger(to);
    if (!end || end.sequence !== to || !/^[0-9a-f]{64}$/.test(end.hash)) fail(`RPC has no ledger ${to}`);
    after = append(
      config,
      before,
      scanned.filter((record) => record.ledger > covered),
      { from: covered + 1, to },
      "rpc",
      end.hash,
    );
  }

  return { files: render(config, after), scannedThrough: after.scannedThrough, headLedger: head, lag: head - after.scannedThrough };
}
