import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { zstdDecompressSync } from "node:zlib";
import { decode, encode, initSync } from "@stellar/stellar-xdr-json";
import { checkRecord, fail, type ArchiveRecord, type Config } from "./archive.ts";

// Single-ledger files from Stellar's public Testnet data lake (Task 2 plan §6), decoded
// with the exact-pinned official decoder @stellar/stellar-xdr-json 30.0.0 (protocol 30
// XDR). Only LedgerCloseMeta v2 and TransactionMeta v4, the shapes the pinned store serves. A file is read into memory under a size cap, decoded, reduced to the wrapper's
// contract events and discarded; nothing is written to disk. Every value is public
// on-chain data.
//
// The backfill reads every ledger since the deployment. Decoding one costs about 15 ms,
// so a ledger whose bytes do not hold the wrapper's contract id is not decoded at all:
// a contract event carries its emitter as those raw 32 bytes, so such a ledger has no
// wrapper event.

export const LAKE_ORIGIN = "https://aws-public-blockchain.s3.amazonaws.com";
export const LAKE_STORE = "v1.1/stellar/ledgers/testnet/2025-12-18/";
// The newest protocol the pinned decoder knows; a newer ledger stops the backfill.
export const MAX_PROTOCOL = 30;
const PARTITION = 64_000;
const MAX_COMPRESSED = 16_000_000;
const MAX_DECOMPRESSED = 128_000_000;
// A read is retried on a network failure or a 429/5xx answer; the scan makes several
// hundred thousand requests and cannot resume, so a short outage should not end it.
// Six attempts with doubling, jittered pauses wait about half a minute in total.
const ATTEMPTS = 6;
const HASH = /^[0-9a-f]{64}$/;
const SUCCESS = new Set(["tx_success", "tx_fee_bump_inner_success"]);

export type LakeTransaction = { hash: string; order: number; successful: boolean };
export type LakeLedger = {
  sequence: number;
  hash: string;
  protocol: number;
  versions: { ledger: string; meta: string[] };
  // In apply order; order is the 1-based application order used in TOIDs.
  transactions: LakeTransaction[];
  // Every wrapper contract event of every successful transaction, in chain order.
  records: ArchiveRecord[];
};

export interface Lake {
  checkStore(): Promise<void>;
  ledger(sequence: number): Promise<LakeLedger>;
  // The wrapper's events in one ledger, in chain order; most ledgers have none.
  records(sequence: number): Promise<ArchiveRecord[]>;
}

let initialized = false;
function decoder() {
  if (!initialized) {
    initSync(readFileSync(createRequire(import.meta.url).resolve("@stellar/stellar-xdr-json/stellar_xdr_json_bg.wasm")));
    initialized = true;
  }
  return { decode, encode };
}

function hex8(n: number): string {
  return (0xffffffff - n).toString(16).toUpperCase().padStart(8, "0");
}

export function lakeKey(sequence: number): string {
  const start = sequence - (sequence % PARTITION);
  return `${LAKE_STORE}${hex8(start)}--${start}-${start + PARTITION - 1}/${hex8(sequence)}--${sequence}.xdr.zst`;
}

type Json = Record<string, unknown>;
function obj(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`lake ${what} is malformed`);
  return value as Json;
}
function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) fail(`lake ${what} is malformed`);
  return value;
}
function variant(value: unknown, what: string): [string, unknown] {
  const keys = Object.keys(obj(value, what));
  if (keys.length !== 1) fail(`lake ${what} is malformed`);
  return [keys[0], (value as Json)[keys[0]]];
}

// Contract events per operation, with RPC's positions: operation index, and the
// event's index within that operation's events.
function operationEvents(meta: unknown): { version: string; events: Array<{ opIndex: number; eventIndex: number; event: Json }> } {
  const [version, value] = variant(meta, "transaction meta");
  const body = obj(value, "transaction meta");
  const events: Array<{ opIndex: number; eventIndex: number; event: Json }> = [];
  // Our pinned store serves only TransactionMeta v4; anything else stops the run.
  if (version !== "v4") fail(`unsupported transaction meta ${version}`);
  list(body.operations, "operations").forEach((op, opIndex) => {
    list(obj(op, "operation").events, "operation events").forEach((event, eventIndex) => {
      events.push({ opIndex, eventIndex, event: obj(event, "event") });
    });
  });
  return { version, events };
}

// Reduces one decoded LedgerCloseMetaBatch (JSON from the pinned decoder) to a ledger.
export function extractLedger(value: unknown, config: Config): LakeLedger {
  const batch = obj(value, "batch");
  const metas = list(batch.ledger_close_metas, "batch");
  if (metas.length !== 1 || batch.start_sequence !== batch.end_sequence) fail("lake file is not a single ledger");
  const [ledgerVersion, ledgerBody] = variant(metas[0], "LedgerCloseMeta");
  // Our pinned store (2025-12-18) serves only LedgerCloseMeta v2.
  if (ledgerVersion !== "v2") fail(`unsupported LedgerCloseMeta ${ledgerVersion}`);
  const body = obj(ledgerBody, "LedgerCloseMeta");
  const headerEntry = obj(body.ledger_header, "ledger header");
  const header = obj(headerEntry.header, "ledger header");
  const sequence = header.ledger_seq;
  const protocol = header.ledger_version;
  const hash = headerEntry.hash;
  if (!Number.isSafeInteger(sequence) || sequence !== batch.start_sequence || typeof hash !== "string" || !HASH.test(hash)) {
    fail("lake ledger header is malformed");
  }
  if (!Number.isSafeInteger(protocol) || (protocol as number) < 1 || (protocol as number) > MAX_PROTOCOL) {
    fail(`unsupported protocol ${String(protocol)} in lake ledger ${String(sequence)}`);
  }
  const ledger = sequence as number;
  const { encode: toXdr } = decoder();
  const scVal = (value: unknown) => toXdr("ScVal", JSON.stringify(value));
  const transactions: LakeTransaction[] = [];
  const records: ArchiveRecord[] = [];
  const metaVersions = new Set<string>();
  list(body.tx_processing, "transactions").forEach((item, index) => {
    const processing = obj(item, "transaction");
    const result = obj(processing.result, "transaction result");
    const txHash = result.transaction_hash;
    if (typeof txHash !== "string" || !HASH.test(txHash)) fail("lake transaction hash is malformed");
    const outcome = obj(result.result, "transaction result").result;
    const successful = typeof outcome === "object" && outcome !== null && SUCCESS.has(Object.keys(outcome)[0]);
    transactions.push({ hash: txHash, order: index + 1, successful });
    const { version, events } = operationEvents(processing.tx_apply_processing);
    metaVersions.add(version);
    for (const { opIndex, eventIndex, event } of events) {
      if (event.contract_id !== config.wrapperContractId) continue;
      if (!successful) fail(`failed transaction ${txHash} has wrapper events`);
      if (event.type !== "contract") fail(`wrapper event in ${txHash} is not a contract event`);
      const [bodyVersion, eventBody] = variant(event.body, "event body");
      if (bodyVersion !== "v0") fail(`unsupported event body ${bodyVersion}`);
      const { topics, data } = obj(eventBody, "event body");
      records.push(checkRecord(
        {
          ledger,
          txHash,
          txOrder: index + 1,
          opIndex,
          eventIndex,
          contractId: config.wrapperContractId,
          topics: list(topics, "event topics").map(scVal),
          value: scVal(data),
        },
        config,
        { from: ledger, to: ledger },
      ));
    }
  });
  return { sequence: ledger, hash, protocol: protocol as number, versions: { ledger: ledgerVersion, meta: [...metaVersions].sort() }, transactions, records };
}

// A lake file must be exactly one complete zstd frame (RFC 8878, section 3.1.1): Node's
// decoder returns what it has for a truncated frame without an error, and ignores
// whatever follows the first frame. Either would let the scan skip a ledger unseen.
function assertOneFrame(file: Uint8Array): void {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const bad = (): never => fail("lake file is not one complete zstd frame");
  if (bytes.length < 6 || bytes.readUInt32LE(0) !== 0xfd2fb528) bad();
  const descriptor = bytes[4];
  const singleSegment = (descriptor & 0x20) !== 0;
  const contentSize = descriptor >> 6;
  // The frame header: descriptor, window (unless single-segment), dictionary id, content size.
  let at = 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3] +
    (contentSize === 0 ? (singleSegment ? 1 : 0) : 2 ** contentSize);
  // Blocks: a 3-byte header (last flag, type, size), then the content. An RLE block
  // holds one byte whatever its size says.
  for (;;) {
    if (at + 3 > bytes.length) bad();
    const header = bytes.readUIntLE(at, 3);
    const type = (header >> 1) & 3;
    if (type === 3) bad();
    at += 3 + (type === 1 ? 1 : header >> 3);
    if (header & 1) break;
  }
  if (descriptor & 0x04) at += 4;
  if (at !== bytes.length) bad();
}

function decompress(compressed: Uint8Array): Buffer {
  assertOneFrame(compressed);
  try {
    return zstdDecompressSync(compressed, { maxOutputLength: MAX_DECOMPRESSED });
  } catch {
    fail("lake file is not zstd data within the size cap");
  }
}

function decodeBatch(raw: Buffer): unknown {
  try {
    return JSON.parse(decoder().decode("LedgerCloseMetaBatch", raw.toString("base64")));
  } catch {
    fail("lake file is not a LedgerCloseMetaBatch the pinned decoder supports");
  }
}

// Decompresses (capped) and decodes one lake file into the decoder's JSON.
export function readBatch(compressed: Uint8Array): unknown {
  return decodeBatch(decompress(compressed));
}

export function decodeLedger(compressed: Uint8Array, config: Config): LakeLedger {
  return extractLedger(readBatch(compressed), config);
}

// The wrapper's raw 32-byte contract id, from the pinned encoder.
function contractIdBytes(config: Config): Buffer {
  const bytes = Buffer.from(decoder().encode("ContractId", JSON.stringify(config.wrapperContractId)), "base64");
  if (bytes.length !== 32) fail("wrapper contract id is malformed");
  return bytes;
}

// The wrapper's events in one lake file, which must be exactly ledger `sequence`: a
// LedgerCloseMetaBatch starts with its first sequence, its last sequence, its ledger
// count and the first ledger's LedgerCloseMeta version. A file without the wrapper's
// contract id is not decoded.
export function scanLedger(compressed: Uint8Array, sequence: number, config: Config, id = contractIdBytes(config)): ArchiveRecord[] {
  const raw = decompress(compressed);
  if (raw.length < 16 || raw.readUInt32BE(0) !== sequence || raw.readUInt32BE(4) !== sequence || raw.readUInt32BE(8) !== 1) {
    fail(`lake file for ledger ${sequence} is not that single ledger`);
  }
  // Our pinned store serves only LedgerCloseMeta v2; a skipped ledger is held to that too.
  if (raw.readUInt32BE(12) !== 2) fail(`unsupported LedgerCloseMeta v${raw.readUInt32BE(12)} in lake ledger ${sequence}`);
  if (!raw.includes(id)) return [];
  const ledger = extractLedger(decodeBatch(raw), config);
  if (ledger.sequence !== sequence) fail(`lake file for ledger ${sequence} holds ledger ${ledger.sequence}`);
  return ledger.records;
}

// Reads a response body under a cumulative cap, cancelling it past the cap.
export async function readCapped(response: Response, max: number, what: string): Promise<Uint8Array> {
  if (!response.body) fail(`${what} has no body`);
  if (Number(response.headers.get("content-length") ?? "0") > max) {
    await response.body.cancel().catch(() => {});
    fail(`${what} is too large`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      fail(`${what} is too large`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function lakeClient(config: Config, request: typeof fetch = fetch, pause = 1_000): Lake {
  const get = async (path: string, what: string) => {
    for (let attempt = 1; ; attempt += 1) {
      // 0 stands for a network failure, before or while the body is read.
      let status = 0;
      try {
        const response = await request(`${LAKE_ORIGIN}/${path}`, { redirect: "error", signal: AbortSignal.timeout(30_000) });
        if (response.ok) return await readCapped(response, MAX_COMPRESSED, what);
        status = response.status;
        await response.body?.cancel().catch(() => {});
      } catch (error) {
        // A refusal of ours (an oversize file) is final; anything else is the network.
        if (error instanceof Error && error.message.startsWith("Archive generation rejected")) throw error;
      }
      const transient = status === 0 || status === 429 || status >= 500;
      if (!transient || attempt === ATTEMPTS) fail(status === 0 ? `${what} could not be read` : `${what} returned HTTP ${status}`);
      await new Promise((resolve) => setTimeout(resolve, pause * 2 ** (attempt - 1) * (0.5 + Math.random())));
    }
  };
  const id = contractIdBytes(config);
  return {
    async checkStore() {
      const bytes = await get(`${LAKE_STORE}.config.json`, "lake store config");
      let store: Json;
      try {
        store = obj(JSON.parse(Buffer.from(bytes).toString("utf8")), "store config");
      } catch {
        fail("lake store config is not JSON");
      }
      if (store.networkPassphrase !== config.networkPassphrase || store.compression !== "zstd" ||
        store.ledgersPerBatch !== 1 || store.batchesPerPartition !== PARTITION) {
        fail("lake store is not this network's single-ledger zstd store");
      }
    },
    async ledger(sequence: number) {
      const ledger = decodeLedger(await get(lakeKey(sequence), `lake ledger ${sequence}`), config);
      if (ledger.sequence !== sequence) fail(`lake file for ledger ${sequence} holds ledger ${ledger.sequence}`);
      return ledger;
    },
    async records(sequence: number) {
      return scanLedger(await get(lakeKey(sequence), `lake ledger ${sequence}`), sequence, config, id);
    },
  };
}
