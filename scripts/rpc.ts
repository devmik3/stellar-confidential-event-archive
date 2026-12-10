import { fail } from "./archive.ts";
import type { CollectorRpc, EventsRequest, RpcEvent } from "./collect.ts";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
const TIMEOUT_MS = 30_000;

// Raw stellar-rpc JSON-RPC, so events keep RPC's exact base64 XDR and protocol-30
// ledgers need no SDK parsing. Redirects are refused; errors carry no response body.
export function jsonRpc(url: string, request: typeof fetch = fetch): CollectorRpc {
  const call = async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
    const response = await request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) fail(`RPC ${method} returned HTTP ${response.status}`);
    const body = (await response.json()) as { result?: unknown; error?: { code?: unknown } };
    if (body.error || typeof body.result !== "object" || body.result === null) {
      fail(`RPC ${method} failed${body.error ? ` with code ${String(body.error.code)}` : ""}`);
    }
    return body.result as Record<string, unknown>;
  };
  return {
    getNetwork: async () => ({ passphrase: String((await call("getNetwork")).passphrase) }),
    getHealth: async () => {
      const result = await call("getHealth");
      if (result.status !== "healthy") fail("RPC is not healthy");
      return { latestLedger: result.latestLedger as number, oldestLedger: result.oldestLedger as number };
    },
    getLedger: async (sequence) => {
      const { ledgers } = await call("getLedgers", { startLedger: sequence, pagination: { limit: 1 } });
      if (!Array.isArray(ledgers) || ledgers.length > 1) fail("getLedgers response is malformed");
      if (ledgers.length === 0) return null;
      const [ledger] = ledgers as Array<{ sequence?: unknown; hash?: unknown }>;
      if (typeof ledger.sequence !== "number" || typeof ledger.hash !== "string" || !/^[0-9a-f]{64}$/.test(ledger.hash)) {
        fail("getLedgers response is malformed");
      }
      return { sequence: ledger.sequence, hash: ledger.hash };
    },
    getEvents: async (params: EventsRequest) => {
      const result = await call("getEvents", params);
      return { events: result.events as RpcEvent[], cursor: result.cursor as string };
    },
  };
}
