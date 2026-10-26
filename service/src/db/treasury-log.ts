import type { Queryable } from './client';

/** One operation the treasury pass broadcast; `amount` is "<decimal> <symbol>". */
export type TreasuryLogEntry = { account: string; op: string; amount: string; trxId: string };

export async function logTreasuryOp(db: Queryable, e: TreasuryLogEntry): Promise<void> {
  await db.query(`INSERT INTO lite_gateway.treasury_log (account, op, amount, trx_id) VALUES ($1, $2, $3, $4)`, [
    e.account,
    e.op,
    e.amount,
    e.trxId
  ]);
}
