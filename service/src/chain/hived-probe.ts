import { z } from 'zod';

/**
 * What /health reports about the hived API the relay broadcasts through: whether it answered
 * the last probe and how old its head block was then. A stale head is reported, not judged.
 */
export type HivedStatus =
  { ok: true; head_block_age_s: number; stale: boolean } | { ok: false; head_block_age_s: null; error: string };

export type HivedProbe = {
  /** The last probe's result, at once; starts a new probe in the background once it is older than the TTL. */
  status(): HivedStatus;
};

export type HivedProbeOptions = {
  ttlMs?: number;
  timeoutMs?: number;
  /** A head older than this is reported `stale`. */
  staleAfterS?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
};

const NOT_PROBED: HivedStatus = { ok: false, head_block_age_s: null, error: 'not probed yet' };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** hived's head block time is ISO-8601 seconds in UTC without a zone suffix. */
const dgpoSchema = z.object({ result: z.object({ time: z.string() }) });

function headTimeMs(body: unknown): number {
  const { time } = dgpoSchema.parse(body).result;
  const ms = Date.parse(`${time}Z`);
  if (Number.isNaN(ms)) throw new Error(`get_dynamic_global_properties: bad head block time ${time}`);
  return ms;
}

export function createHivedProbe(hiveApi: string, opts: HivedProbeOptions = {}): HivedProbe {
  const ttlMs = opts.ttlMs ?? 15_000;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const staleAfterS = opts.staleAfterS ?? 60;
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now;
  let last = NOT_PROBED;
  let checkedAt: number | undefined;
  let inFlight = false;

  const probe = async (): Promise<HivedStatus> => {
    try {
      const response = await fetchFn(hiveApi, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'database_api.get_dynamic_global_properties',
          params: {}
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) return { ok: false, head_block_age_s: null, error: `HTTP ${response.status}` };
      const age = Math.max(0, Math.round((now() - headTimeMs(await response.json())) / 1000));
      return { ok: true, head_block_age_s: age, stale: age > staleAfterS };
    } catch (error) {
      // Any failure to get a head block is exactly what this probe reports.
      return { ok: false, head_block_age_s: null, error: errorMessage(error) };
    }
  };

  return {
    status() {
      if (!inFlight && (checkedAt === undefined || now() - checkedAt >= ttlMs)) {
        inFlight = true;
        void probe().then((result) => {
          last = result;
          checkedAt = now();
          inFlight = false;
        });
      }
      return last;
    }
  };
}
