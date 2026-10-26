import { readFileSync } from 'node:fs';
import {
  DEFAULT_LITE_APP_IDS,
  LITE_POSTS_APP,
  LITE_SOCIAL_APP,
  LITE_SOCIAL_METHODS,
  LINK_METHOD,
  MAINNET_CHAIN_ID,
  UPDATE_AUTHORITY_METHOD,
  type LiteAppIds
} from '@hiveio/lite-account';
import { z } from 'zod';
import { parseUnits } from './chain/amounts';
import { DEFAULT_LIMITS, type RateLimit } from './rate-limit';

/**
 * Service configuration, read from the environment (LITE_GATEWAY_*). Pool keys come from a
 * JSON file (LITE_GATEWAY_KEYS_FILE, see keys.example.json) or, for a one-account
 * deployment, from LITE_GATEWAY_GATE_ACCOUNT + LITE_GATEWAY_GATE_POSTING_WIF. Only POSTING
 * keys: comment and custom_json are posting-authority operations. The one ACTIVE key is the
 * graduation creator's (LITE_GATEWAY_CREATOR_*): it creates the graduated accounts and, as an
 * active account-authority the operator gives it on each pool account, signs the treasury ops.
 */
const HEX64 = /^[0-9a-fA-F]{64}$/;
/** custom_json ids: 1..32 chars (HIVE_CUSTOM_OP_ID_MAX_LENGTH); keep them identifier-like. */
const APP_ID = /^[a-z0-9_-]{1,32}$/;
const ACCOUNT = /^[a-z][a-z0-9.-]{2,15}$/;

const boolish = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const count = (def: number) => z.coerce.number().int().nonnegative().default(def);
/** A decimal amount of HIVE or HBD (at most 3 decimals). */
const amount3 = z.string().regex(/^\d+(\.\d{1,3})?$/, 'expected an amount with at most 3 decimals');
const rate = (def: string) =>
  z
    .string()
    .regex(/^\d+\/[1-9]\d*$/, 'expected <max>/<window_s>')
    .default(def);

const envSchema = z.object({
  LITE_GATEWAY_HOST: z.string().default('::'),
  LITE_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /** Where clients reach this service (the OpenAPI `servers` entry); the haf_api_node path by default. */
  LITE_GATEWAY_PUBLIC_URL: z.string().default('/lite-gateway-api'),
  LITE_GATEWAY_DB_URL: z.string().min(1),
  LITE_GATEWAY_HIVE_API: z.string().url().default('https://api.hive.blog'),
  LITE_GATEWAY_CHAIN_ID: z.string().regex(HEX64).default(MAINNET_CHAIN_ID),
  LITE_GATEWAY_ACCOUNT_APP: z.string().regex(APP_ID).default(DEFAULT_LITE_APP_IDS.account),
  LITE_GATEWAY_POSTS_APP: z.string().regex(APP_ID).default(DEFAULT_LITE_APP_IDS.posts),
  LITE_GATEWAY_KEYS_FILE: z.string().min(1).optional(),
  LITE_GATEWAY_GATE_ACCOUNT: z.string().regex(ACCOUNT).optional(),
  LITE_GATEWAY_GATE_POSTING_WIF: z.string().min(1).optional(),
  LITE_GATEWAY_MAX_EXPIRATION_MIN: count(60),
  LITE_GATEWAY_MAX_BODY_BYTES: count(64 * 1024),
  /** hived: HIVE_MIN_ROOT_COMMENT_INTERVAL = 5 min, HIVE_MIN_REPLY_INTERVAL_HF20 = 3 s, per author. */
  LITE_GATEWAY_ROOT_INTERVAL_S: count(300),
  LITE_GATEWAY_REPLY_INTERVAL_S: count(3),
  /** How long a reply waits for its gateway's slot before answering pool_busy. */
  LITE_GATEWAY_CLAIM_WAIT_MS: count(4000),
  LITE_GATEWAY_QUOTA_ROOT_PER_DAY: count(3),
  LITE_GATEWAY_QUOTA_REPLIES_PER_DAY: count(60),
  LITE_GATEWAY_CAPTCHA: z.enum(['none', 'turnstile']).default('none'),
  LITE_GATEWAY_TURNSTILE_SECRET: z.string().min(1).optional(),
  /** Operator kill switch for /edit and /delete (false answers edits_disabled). */
  LITE_GATEWAY_ENABLE_EDITS: boolish.default('true'),
  /**
   * The in-process abuse brake in front of the per-identity quota: relay requests allowed per
   * client IP and per client_id within one sliding window (rate_limited, 429). A test or a
   * trusted deployment raises them; the quota and the gate intervals still apply.
   */
  LITE_GATEWAY_RATE_LIMIT_IP: count(DEFAULT_LIMITS.ip.max),
  LITE_GATEWAY_RATE_LIMIT_CLIENT: count(DEFAULT_LIMITS.client.max),
  LITE_GATEWAY_RATE_LIMIT_WINDOW_S: count(DEFAULT_LIMITS.ip.windowMs / 1000),
  /**
   * The root-post queue: a root post whose gate slot is taken waits in its pool's queue (at
   * most DEPTH entries, 0 = never queue: pool_busy) if its estimated wait is at most MAX_WAIT_S.
   * A reserved gate waits SIGN_WINDOW_S for the client's re-signed post; the scheduler runs
   * every TICK_MS; finished entries are kept RETENTION_H hours.
   */
  LITE_GATEWAY_ROOT_QUEUE_DEPTH: count(50),
  LITE_GATEWAY_ROOT_QUEUE_MAX_WAIT_S: count(3600),
  LITE_GATEWAY_QUEUE_SIGN_WINDOW_S: count(120),
  LITE_GATEWAY_QUEUE_TICK_MS: z.coerce.number().int().positive().default(5000),
  LITE_GATEWAY_QUEUE_RETENTION_H: count(24),
  /**
   * POST /l2: the L2 apps and methods this gateway relays, as JSON { "<app id>": ["<method>", ...] }
   * (default: lite_social's lite-signed methods under the deployed namespace and
   * lite_account.update_authority), and the per-DID limits "<max>/<window_s>" on relays: one
   * window for lite_account.update_authority, one for everything else.
   */
  LITE_GATEWAY_L2_APPS: z.string().optional(),
  LITE_GATEWAY_L2_RATE: rate('30/600'),
  LITE_GATEWAY_AUTHORITY_RATE: rate('10/3600'),
  /**
   * Graduation (POST /graduate): the account that creates graduated accounts and its active
   * key, the eligibility policy, its threshold (default: the chain's median account creation
   * fee in HBD at the median price, read at use) or allow-list (comma-separated names), the
   * daily cap on creations, the RC delegated to each new account, and the kill switch.
   */
  LITE_GATEWAY_CREATOR_ACCOUNT: z.string().regex(ACCOUNT).optional(),
  LITE_GATEWAY_CREATOR_ACTIVE_WIF: z.string().min(1).optional(),
  LITE_GATEWAY_GRADUATION_POLICY: z.enum(['rewards', 'allowlist']).default('rewards'),
  LITE_GATEWAY_GRADUATION_THRESHOLD_HBD: amount3.optional(),
  LITE_GATEWAY_GRADUATION_ALLOWLIST: z.string().default(''),
  LITE_GATEWAY_GRADUATION_DAILY_CAP: count(20),
  LITE_GATEWAY_GRADUATION_ENABLED: boolish.default('false'),
  LITE_GATEWAY_GRADUATION_RC_DELEGATION: count(10_000_000_000),
  /**
   * The treasury pass keeping the creator funded: its target buffer and low-water mark in
   * account creation fees, how often it runs (0 = off, which also disables graduation), and
   * the liquid HIVE each pool account keeps for itself.
   */
  LITE_GATEWAY_TREASURY_BUFFER_FEES: count(100),
  LITE_GATEWAY_TREASURY_LOW_WATER_FEES: count(20),
  LITE_GATEWAY_TREASURY_INTERVAL_S: count(3600),
  LITE_GATEWAY_TREASURY_WORKING_BALANCE_HIVE: amount3.default('5'),
  LITE_GATEWAY_LOG_LEVEL: z.string().default('info')
});

const l2AppsSchema = z.record(z.string().regex(APP_ID), z.array(z.string().min(1).max(64)));

const keysFileSchema = z.object({
  accounts: z
    .array(
      z.object({
        account: z.string().regex(ACCOUNT),
        posting_wif: z.string().min(1),
        pool: z.string().min(1).default('default')
      })
    )
    .min(1)
});

export type GateKey = { account: string; postingWif: string; pool: string };
/** The account that creates graduated accounts; its active key also signs the treasury ops. */
export type CreatorKey = { account: string; activeWif: string };
export type GraduationPolicyName = 'rewards' | 'allowlist';
export type CaptchaProvider = 'none' | 'turnstile';

export type GatewayConfig = {
  host: string;
  port: number;
  publicUrl: string;
  dbUrl: string;
  hiveApi: string;
  chainId: string;
  apps: LiteAppIds;
  gates: GateKey[];
  maxExpirationMinutes: number;
  maxBodyBytes: number;
  rootIntervalS: number;
  replyIntervalS: number;
  claimWaitMs: number;
  quota: { rootPerDay: number; repliesPerDay: number };
  captcha: { provider: CaptchaProvider; turnstileSecret?: string };
  enableEdits: boolean;
  rateLimit: { ip: RateLimit; client: RateLimit };
  rootQueue: RootQueueConfig;
  l2: L2RelayConfig;
  /** Absent: no creator key configured (graduation and the treasury are off). */
  creator?: CreatorKey;
  graduation: GraduationConfig;
  treasury: TreasuryConfig;
  logLevel: string;
};

export type GraduationConfig = {
  /** The operator's kill switch. */
  enabled: boolean;
  policy: GraduationPolicyName;
  /** The rewards policy's threshold in milli-HBD; undefined: the median account creation fee in HBD. */
  thresholdMilliHbd?: bigint;
  allowlist: string[];
  /** Accounts created per sliding 24 h. */
  dailyCap: number;
  /** RC delegated by the creator to each new account. */
  rcDelegation: number;
};

export type TreasuryConfig = {
  /** Seconds between passes; 0 = off. */
  intervalS: number;
  /** Target creator balance, in account creation fees. */
  bufferFees: number;
  /** Below this many fees /health raises `alert`. */
  lowWaterFees: number;
  /** Liquid HIVE (milli) a pool account keeps; the pass moves only what is above it. */
  workingBalanceMilliHive: bigint;
};

export type L2RelayConfig = {
  /** Relayable methods per L2 app id (= the custom_json id the gateway broadcasts under). */
  apps: Record<string, string[]>;
  /** Successful relays per actor DID within the window (all but authority edits). */
  rate: RateLimit;
  /** Successful lite_account.update_authority relays per actor DID within their own window. */
  authorityRate: RateLimit;
};

export type RootQueueConfig = {
  /** 0 disables the queue. */
  depth: number;
  maxWaitS: number;
  signWindowS: number;
  tickMs: number;
  retentionH: number;
};

type Env = z.infer<typeof envSchema>;

function loadGates(env: Env, readFile: (path: string) => string): GateKey[] {
  let gates: GateKey[];
  if (env.LITE_GATEWAY_KEYS_FILE) {
    const parsed = keysFileSchema.parse(JSON.parse(readFile(env.LITE_GATEWAY_KEYS_FILE)));
    gates = parsed.accounts.map((a) => ({ account: a.account, postingWif: a.posting_wif, pool: a.pool }));
  } else if (env.LITE_GATEWAY_GATE_ACCOUNT && env.LITE_GATEWAY_GATE_POSTING_WIF) {
    gates = [
      { account: env.LITE_GATEWAY_GATE_ACCOUNT, postingWif: env.LITE_GATEWAY_GATE_POSTING_WIF, pool: 'default' }
    ];
  } else {
    throw new Error(
      'lite-gateway: set LITE_GATEWAY_KEYS_FILE or LITE_GATEWAY_GATE_ACCOUNT + LITE_GATEWAY_GATE_POSTING_WIF'
    );
  }
  const names = new Set<string>();
  for (const g of gates) {
    if (names.has(g.account)) throw new Error(`lite-gateway: account ${g.account} is listed twice`);
    names.add(g.account);
  }
  return gates;
}

/**
 * The default relay allow-list: lite_social's lite-signed methods under the deployment's
 * namespace, which the posts app id carries (lite_posts_test -> lite_social_test), and
 * lite_account's update_authority and link under the deployment's account app id (a link
 * whose broadcast failed at graduation is retried through /l2).
 */
function defaultL2Apps(apps: LiteAppIds): Record<string, string[]> {
  const suffix = apps.posts.startsWith(LITE_POSTS_APP) ? apps.posts.slice(LITE_POSTS_APP.length) : '';
  return {
    [`${LITE_SOCIAL_APP}${suffix}`]: [...LITE_SOCIAL_METHODS],
    [apps.account]: [UPDATE_AUTHORITY_METHOD, LINK_METHOD]
  };
}

function parseRate(value: string): RateLimit {
  const [max = '0', windowS = '0'] = value.split('/');
  return { max: Number(max), windowMs: Number(windowS) * 1000 };
}

function loadL2(e: Env): L2RelayConfig {
  let apps: Record<string, string[]>;
  if (e.LITE_GATEWAY_L2_APPS === undefined) {
    apps = defaultL2Apps({ account: e.LITE_GATEWAY_ACCOUNT_APP, posts: e.LITE_GATEWAY_POSTS_APP });
  } else {
    let json: unknown;
    try {
      json = JSON.parse(e.LITE_GATEWAY_L2_APPS);
    } catch {
      throw new Error('lite-gateway: LITE_GATEWAY_L2_APPS is not JSON');
    }
    const parsed = l2AppsSchema.safeParse(json);
    if (!parsed.success) throw new Error('lite-gateway: LITE_GATEWAY_L2_APPS must map app ids to method lists');
    apps = parsed.data;
  }
  for (const app of Object.keys(apps)) {
    if (!APP_ID.test(app)) throw new Error(`lite-gateway: L2 app id ${app} is not a valid custom_json id`);
  }
  return { apps, rate: parseRate(e.LITE_GATEWAY_L2_RATE), authorityRate: parseRate(e.LITE_GATEWAY_AUTHORITY_RATE) };
}

function loadCreator(e: Env): CreatorKey | undefined {
  const account = e.LITE_GATEWAY_CREATOR_ACCOUNT;
  const activeWif = e.LITE_GATEWAY_CREATOR_ACTIVE_WIF;
  if (account === undefined && activeWif === undefined) return undefined;
  if (account === undefined || activeWif === undefined)
    throw new Error('lite-gateway: set both LITE_GATEWAY_CREATOR_ACCOUNT and LITE_GATEWAY_CREATOR_ACTIVE_WIF');
  return { account, activeWif };
}

function loadGraduation(e: Env): GraduationConfig {
  const allowlist = e.LITE_GATEWAY_GRADUATION_ALLOWLIST.split(',')
    .map((n) => n.trim())
    .filter((n) => n !== '');
  const graduation: GraduationConfig = {
    enabled: e.LITE_GATEWAY_GRADUATION_ENABLED,
    policy: e.LITE_GATEWAY_GRADUATION_POLICY,
    allowlist,
    dailyCap: e.LITE_GATEWAY_GRADUATION_DAILY_CAP,
    rcDelegation: e.LITE_GATEWAY_GRADUATION_RC_DELEGATION
  };
  if (e.LITE_GATEWAY_GRADUATION_THRESHOLD_HBD !== undefined)
    graduation.thresholdMilliHbd = parseUnits(e.LITE_GATEWAY_GRADUATION_THRESHOLD_HBD);
  return graduation;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')
): GatewayConfig {
  // docker compose renders an unset `${VAR:-}` as an empty string; treat that as unset so
  // optional settings fall back to their defaults instead of failing the min-length check.
  const nonEmpty = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const parsed = envSchema.safeParse(nonEmpty);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`lite-gateway: bad configuration: ${issue?.path.join('.') ?? '?'}: ${issue?.message ?? 'invalid'}`);
  }
  const e = parsed.data;
  if (e.LITE_GATEWAY_CAPTCHA === 'turnstile' && !e.LITE_GATEWAY_TURNSTILE_SECRET) {
    throw new Error('lite-gateway: LITE_GATEWAY_CAPTCHA=turnstile needs LITE_GATEWAY_TURNSTILE_SECRET');
  }
  const captcha: GatewayConfig['captcha'] = { provider: e.LITE_GATEWAY_CAPTCHA };
  if (e.LITE_GATEWAY_TURNSTILE_SECRET) captcha.turnstileSecret = e.LITE_GATEWAY_TURNSTILE_SECRET;
  return {
    host: e.LITE_GATEWAY_HOST,
    port: e.LITE_GATEWAY_PORT,
    publicUrl: e.LITE_GATEWAY_PUBLIC_URL,
    dbUrl: e.LITE_GATEWAY_DB_URL,
    hiveApi: e.LITE_GATEWAY_HIVE_API,
    chainId: e.LITE_GATEWAY_CHAIN_ID,
    apps: { account: e.LITE_GATEWAY_ACCOUNT_APP, posts: e.LITE_GATEWAY_POSTS_APP },
    gates: loadGates(e, readFile),
    maxExpirationMinutes: e.LITE_GATEWAY_MAX_EXPIRATION_MIN,
    maxBodyBytes: e.LITE_GATEWAY_MAX_BODY_BYTES,
    rootIntervalS: e.LITE_GATEWAY_ROOT_INTERVAL_S,
    replyIntervalS: e.LITE_GATEWAY_REPLY_INTERVAL_S,
    claimWaitMs: e.LITE_GATEWAY_CLAIM_WAIT_MS,
    quota: { rootPerDay: e.LITE_GATEWAY_QUOTA_ROOT_PER_DAY, repliesPerDay: e.LITE_GATEWAY_QUOTA_REPLIES_PER_DAY },
    captcha,
    enableEdits: e.LITE_GATEWAY_ENABLE_EDITS,
    rateLimit: {
      ip: { max: e.LITE_GATEWAY_RATE_LIMIT_IP, windowMs: e.LITE_GATEWAY_RATE_LIMIT_WINDOW_S * 1000 },
      client: { max: e.LITE_GATEWAY_RATE_LIMIT_CLIENT, windowMs: e.LITE_GATEWAY_RATE_LIMIT_WINDOW_S * 1000 }
    },
    rootQueue: {
      depth: e.LITE_GATEWAY_ROOT_QUEUE_DEPTH,
      maxWaitS: e.LITE_GATEWAY_ROOT_QUEUE_MAX_WAIT_S,
      signWindowS: e.LITE_GATEWAY_QUEUE_SIGN_WINDOW_S,
      tickMs: e.LITE_GATEWAY_QUEUE_TICK_MS,
      retentionH: e.LITE_GATEWAY_QUEUE_RETENTION_H
    },
    l2: loadL2(e),
    ...withCreator(loadCreator(e)),
    graduation: loadGraduation(e),
    treasury: {
      intervalS: e.LITE_GATEWAY_TREASURY_INTERVAL_S,
      bufferFees: e.LITE_GATEWAY_TREASURY_BUFFER_FEES,
      lowWaterFees: e.LITE_GATEWAY_TREASURY_LOW_WATER_FEES,
      workingBalanceMilliHive: parseUnits(e.LITE_GATEWAY_TREASURY_WORKING_BALANCE_HIVE)
    },
    logLevel: e.LITE_GATEWAY_LOG_LEVEL
  };
}

function withCreator(creator: CreatorKey | undefined): { creator?: CreatorKey } {
  return creator ? { creator } : {};
}

/**
 * Whether POST /graduate may create accounts: the kill switch is on, a creator key is
 * configured and the treasury pass that keeps the creator funded runs.
 */
export function graduationAvailable(cfg: Pick<GatewayConfig, 'creator' | 'graduation' | 'treasury'>): boolean {
  return cfg.graduation.enabled && cfg.creator !== undefined && cfg.treasury.intervalS > 0;
}

/** Whether the treasury pass runs: a creator key to sign with and a non-zero interval. */
export function treasuryEnabled(cfg: Pick<GatewayConfig, 'creator' | 'treasury'>): boolean {
  return cfg.creator !== undefined && cfg.treasury.intervalS > 0;
}
