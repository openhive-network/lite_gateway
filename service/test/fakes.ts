import { decodePublicKey, type LiteIdentity } from '@hiveio/lite-account';
import type { operation } from '@hiveio/wax';
import type { ChainEconomics, L1, L1Account } from '../src/chain/l1';
import type { GatewayConfig } from '../src/config';
import type { Queryable } from '../src/db/client';
import type { GraduationDeps } from '../src/graduation/create';
import { GraduationMetrics } from '../src/graduation/metrics';
import { createGraduationPolicy } from '../src/graduation/policies';
import type { RelayDeps } from '../src/relay/service';

/** Graduation and treasury settings with graduation off (no creator key), as a fresh deployment has them. */
export const GRADUATION_OFF: Pick<GatewayConfig, 'graduation' | 'treasury'> = {
  graduation: { enabled: false, policy: 'rewards', allowlist: [], dailyCap: 20, rcDelegation: 10_000_000_000 },
  treasury: { intervalS: 3600, bufferFees: 100, lowWaterFees: 20, workingBalanceMilliHive: 5000n }
};

export function l1Account(name: string, fields: Partial<L1Account> = {}): L1Account {
  return {
    name,
    hive: 0n,
    hbd: 0n,
    vests: 0n,
    rewardHive: 0n,
    rewardHbd: 0n,
    rewardVests: 0n,
    pendingClaimedAccounts: 0,
    withdrawingVests: 0n,
    activeAccountAuthorities: [],
    ...fields
  };
}

/** An L1 whose accounts and prices the test sets, recording every broadcast. */
export class FakeL1 implements L1 {
  readonly addressPrefix = 'STM';
  readonly accountsByName = new Map<string, L1Account>();
  /** fee 3.000 HIVE, 0.250 HBD per HIVE, 1 HIVE per 2000 VESTS */
  economy: ChainEconomics = {
    fee: 3000n,
    median: { base: 250n, quote: 1000n },
    vesting: { base: 1000n, quote: 2_000_000_000n }
  };
  readonly converting = new Map<string, bigint>();
  readonly broadcasts: { ops: operation[]; wif: string }[] = [];
  /** A broadcast of an op with this key (e.g. account_create_operation) throws. */
  failOn: string | undefined;

  set(account: L1Account): void {
    this.accountsByName.set(account.name, account);
  }

  async accounts(names: string[]): Promise<Map<string, L1Account>> {
    const found = new Map<string, L1Account>();
    for (const name of names) {
      const account = this.accountsByName.get(name);
      if (account) found.set(name, account);
    }
    return found;
  }

  async economics(): Promise<ChainEconomics> {
    return this.economy;
  }

  async hbdConverting(account: string): Promise<bigint> {
    return this.converting.get(account) ?? 0n;
  }

  async broadcast(ops: operation[], wif: string): Promise<string> {
    if (this.failOn !== undefined && ops.some((op) => Object.hasOwn(op, this.failOn ?? '')))
      throw new Error('Assert Exception: missing required active authority');
    this.broadcasts.push({ ops, wif });
    return `l1-trx-${this.broadcasts.length}`;
  }

  /** The broadcast operations' type keys, in order (e.g. account_create_operation). */
  opNames(): string[] {
    return this.broadcasts.flatMap((b) => b.ops.flatMap((op) => Object.keys(op)));
  }
}

/** RelayDeps plus the graduation parts over `l1` (a fresh FakeL1 by default). */
export function withGraduation(deps: RelayDeps, l1: L1 = new FakeL1(), db: Queryable = deps.db): GraduationDeps {
  return {
    ...deps,
    l1,
    policy: createGraduationPolicy({ cfg: deps.cfg, db, l1, log: deps.log }),
    metrics: new GraduationMetrics()
  };
}

/** One role of a fake lite account: key members and account members (DIDs), weight 1 each. */
export type FakeRole = { keys: string[]; accounts?: string[]; threshold?: number };

/**
 * Lite authorities answered the way l2.resolve_authority resolves them: per DID and role, the
 * unexpired signing keys and the account members whose own authority of the same role is
 * satisfied (at most 4 levels deep) weigh 1 each against the threshold (default 1).
 */
export class FakeAuthorities {
  readonly roles = new Map<string, Record<string, FakeRole>>();
  /** Keys whose expires lite_account's head block time has passed. */
  readonly expired = new Set<string>();

  set(did: string, role: string, members: FakeRole): void {
    this.roles.set(did, { ...this.roles.get(did), [role]: members });
  }

  /** The owner and posting key of a freshly registered identity. */
  register(identity: LiteIdentity): void {
    const did = `did:lite:${identity.name}`;
    this.set(did, 'owner', { keys: [identity.ownerPublicKey] });
    this.set(did, 'posting', { keys: [identity.postingPublicKey] });
  }

  satisfied(did: string, role: string, signers: Uint8Array[], depth = 4): boolean {
    const members = this.roles.get(did)?.[role];
    if (!members) return false;
    const signed = (key: string): boolean => {
      const bytes = Buffer.from(decodePublicKey(key));
      return !this.expired.has(key) && signers.some((s) => bytes.equals(Buffer.from(s)));
    };
    let weight = members.keys.filter(signed).length;
    if (depth > 0) weight += (members.accounts ?? []).filter((a) => this.satisfied(a, role, signers, depth - 1)).length;
    return weight >= (members.threshold ?? 1);
  }

  /** The rows of an l2.resolve_authority statement, or undefined for any other statement. */
  answer(text: string, params: unknown[]): { satisfied: boolean }[] | undefined {
    if (!text.includes('l2.resolve_authority')) return undefined;
    const keys = Array.isArray(params[2]) ? params[2].filter((k): k is Uint8Array => k instanceof Uint8Array) : [];
    return [{ satisfied: this.satisfied(String(params[0]), String(params[1]), keys) }];
  }
}

/** lite_gateway.relayed_digests in memory, answering the statements of db/relayed-digests.ts. */
export class FakeRelayedDigests {
  readonly digests = new Set<string>();

  /** The rows of a relayed_digests statement, or undefined for any other statement. */
  answer(text: string, params: unknown[]): { digest: string }[] | undefined {
    if (!text.includes('lite_gateway.relayed_digests')) return undefined;
    const given = Array.isArray(params[0]) ? params[0].map(String) : [];
    if (text.includes('INSERT INTO')) {
      const present = given.filter((d) => this.digests.has(d));
      for (const d of given) this.digests.add(d);
      return present.map((digest) => ({ digest }));
    }
    if (text.includes('DELETE FROM')) {
      for (const d of given) this.digests.delete(d);
      return [];
    }
    return given.filter((d) => this.digests.has(d)).map((digest) => ({ digest }));
  }
}
