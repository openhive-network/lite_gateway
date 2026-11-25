import { buildApp } from './app';
import { createCaptcha } from './captcha';
import { createBroadcaster } from './chain/bridge';
import { connectChain } from './chain/hive';
import { createHivedProbe } from './chain/hived-probe';
import { createL1 } from './chain/l1';
import { ensureGateRegistered, gatewayUrlToPublish } from './chain/register-gate';
import { graduationAvailable, loadConfig, treasuryEnabled, type GateKey } from './config';
import { createDb } from './db/client';
import { syncGateways } from './db/gateways';
import type { GraduationDeps } from './graduation/create';
import { GraduationMetrics } from './graduation/metrics';
import { createGraduationPolicy } from './graduation/policies';
import { createLogger } from './logger';
import { startRootQueue } from './relay/queue';
import { startTreasury, TreasuryMonitor } from './treasury/pass';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  const db = createDb(cfg.dbUrl);
  const chain = await connectChain(cfg);
  const gates = new Map<string, GateKey>(cfg.gates.map((g) => [g.account, g]));

  await syncGateways(db, cfg.gates);
  const gatewayUrl = await gatewayUrlToPublish(db, cfg.publicUrl, log);
  for (const gate of cfg.gates) {
    try {
      const outcome = await ensureGateRegistered(db, chain, cfg.apps, cfg.chainId, gate, gatewayUrl);
      log.info({ gate: gate.account, pool: gate.pool, outcome, gatewayUrl }, 'gate registration checked');
    } catch (error) {
      // Not fatal: the account can still post; its comments are indexed once register_gate lands.
      log.error({ err: error, gate: gate.account }, 'register_gate failed; will post anyway');
    }
  }

  const l1 = createL1(chain);
  const deps: GraduationDeps = {
    cfg,
    db,
    broadcaster: createBroadcaster(chain, cfg.apps),
    captcha: createCaptcha(cfg),
    log,
    gates,
    l1,
    policy: createGraduationPolicy({ cfg, db, l1, log }),
    metrics: new GraduationMetrics()
  };
  const hived = createHivedProbe(cfg.hiveApi);
  hived.status(); // the first probe, so /health has a result before its first request
  const treasury = new TreasuryMonitor(cfg);
  const app = await buildApp(deps, hived, treasury);
  await app.listen({ host: cfg.host, port: cfg.port });
  const stopRootQueue = cfg.rootQueue.depth > 0 ? startRootQueue(deps) : () => undefined;
  const stopTreasury = startTreasury({ cfg, db, l1, log }, treasury);
  log.info(
    {
      host: cfg.host,
      port: cfg.port,
      chainId: cfg.chainId,
      apps: cfg.apps,
      gates: cfg.gates.map((g) => g.account),
      captcha: cfg.captcha.provider,
      rootQueue: cfg.rootQueue,
      graduation: { available: graduationAvailable(cfg), policy: cfg.graduation.policy, creator: cfg.creator?.account },
      treasury: { enabled: treasuryEnabled(cfg), intervalS: cfg.treasury.intervalS }
    },
    'lite-gateway listening'
  );

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, 'shutting down');
    stopRootQueue();
    stopTreasury();
    await app.close();
    await db.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
