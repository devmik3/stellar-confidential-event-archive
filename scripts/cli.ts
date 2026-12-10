import { appendFile, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { TESTNET, validateGeneration, type Files } from "./archive.ts";
import { bootstrap, repair } from "./backfill.ts";
import { collect, republish } from "./collect.ts";
import { parseRetention } from "./handoff.mjs";
import { lakeClient } from "./lake.ts";
import { jsonRpc, TESTNET_RPC_URL } from "./rpc.ts";

// Usage, from the archive repository root (the read-only generate job):
//   node scripts/cli.ts collect     builds the next generation's derived files from site/
//                                   into out/site, then gates the exact bytes in out/site
//   node scripts/cli.ts republish   validates the committed site/ and state/ unchanged against
//                                   the live anchor and copies its derived files into out/site
//   node scripts/cli.ts backfill    builds the first generation by reading every ledger since
//                                   the deployment from the public data lake
//   node scripts/cli.ts repair      bridges an archive behind RPC's window the same way
// Retention, commits and uploads belong to the dependency-free writer job (handoff.mjs).
const SITE = "site";
const OUT = join("out", SITE);

// Reads a tree of regular files; anything else (a symlink, a device) fails.
async function readTree(root: string): Promise<Files> {
  const files: Files = new Map();
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const stat = await lstat(path);
      if (stat.isDirectory()) await walk(path);
      else if (stat.isFile()) files.set(relative(root, path).split(sep).join("/"), await readFile(path));
      else throw new Error(`${path} is not a regular file`);
    }
  };
  await walk(root);
  return files;
}

async function writeTree(root: string, files: Files): Promise<void> {
  for (const [path, bytes] of files) {
    const target = join(root, ...path.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" });
  }
}

async function output(values: Record<string, number>): Promise<void> {
  if (!process.env.GITHUB_OUTPUT) return;
  await appendFile(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
}

async function main(command: string | undefined): Promise<void> {
  const commands = ["collect", "republish", "backfill", "repair"];
  if (!command || !commands.includes(command)) throw new Error("usage: node scripts/cli.ts collect|republish|backfill|repair");
  const rpc = jsonRpc(TESTNET_RPC_URL);
  // A fresh output directory only: a leftover generation is never reused.
  await mkdir("out");

  if (command === "backfill" || command === "repair") {
    const sources = {
      lake: lakeClient(TESTNET),
      rpc,
      config: TESTNET,
      progress: (done: number, total: number) => console.log(`Read ${done} of ${total} lake ledgers.`),
    };
    const result = command === "backfill" ? await bootstrap(sources) : await repair({ ...sources, previous: await readTree(SITE) });
    await writeTree(OUT, result.files);
    await output({ scanned: result.generation.scannedThrough });
    console.log(`The ${command} generation through ledger ${result.generation.scannedThrough} passed its checks (${result.generation.records.length} events).`);
    return;
  }

  const previous = await readTree(SITE);

  if (command === "republish") {
    const state = parseRetention(await readFile(join("state", "retention.json")));
    const result = await republish({ rpc, config: TESTNET, files: previous, state });
    await writeTree(OUT, result.files);
    await output({ scanned: result.scannedThrough, lag: result.lag });
    console.log(`Republishing the committed generation through ledger ${result.scannedThrough}, unchanged.`);
    return;
  }

  const result = await collect({ rpc, config: TESTNET, previous });
  await writeTree(OUT, result.files);
  // The gate runs on the exact bytes written, re-read from disk, against a fresh live anchor.
  const next = await readTree(OUT);
  if ((await rpc.getNetwork()).passphrase !== TESTNET.networkPassphrase) throw new Error("RPC is not on Testnet");
  const live = await rpc.getLedger(result.scannedThrough);
  const generation = validateGeneration({
    config: TESTNET,
    previous,
    next,
    liveAnchor: live ? { ledger: live.sequence, hash: live.hash } : { ledger: -1, hash: "" },
  });
  await output({ scanned: generation.scannedThrough, lag: result.lag });
  console.log(`Generation through ledger ${generation.scannedThrough} passed the gate (${next.size} files); lag ${result.lag}.`);
}

await main(process.argv[2]);
