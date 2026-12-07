import type { Knex } from '@medusajs/framework/mikro-orm/knex';

import { SpraayBatchStatus } from './models';

export type SpraayDb = Knex | Knex.Transaction;

/**
 * Advisory lock serializing batch aggregation with anything else that moves
 * payouts in or out of the Spraay queue (holding a payout).
 */
export const SPRAAY_QUEUE_LOCK = 'spraay-batch-aggregation';

export async function lockSpraayQueue(trx: Knex.Transaction): Promise<void> {
    await trx.raw(`SELECT pg_advisory_xact_lock(hashtext(?))`, [SPRAAY_QUEUE_LOCK]);
}

/**
 * Compare-and-set on batch status. Returns false when another request moved the
 * batch first, so callers never act on a status they only read earlier.
 */
export async function transitionBatch(
    db: SpraayDb,
    batchId: string,
    from: SpraayBatchStatus[],
    to: SpraayBatchStatus,
    fields: Record<string, string | number | boolean | Date | null> = {},
): Promise<boolean> {
    const result = await db('spraay_batch')
        .where('id', batchId)
        .whereIn('status', from)
        .whereNull('deleted_at')
        .update({ ...fields, status: to, updated_at: db.fn.now() })
        .returning('id');
    return result.length > 0;
}

export async function releasePayoutsFromBatch(db: SpraayDb, batchId: string): Promise<void> {
    await db.raw(
        `UPDATE "payout"
         SET "data" = jsonb_set(COALESCE("data", '{}'::jsonb), '{provider,batch_id}', 'null'::jsonb),
             "updated_at" = NOW()
         WHERE "data"->'provider'->>'batch_id' = ?
           AND "status" = 'processing'
           AND "deleted_at" IS NULL`,
        [batchId],
    );
    await db.raw(
        `UPDATE "spraay_batch_item"
         SET "released_at" = NOW(), "updated_at" = NOW()
         WHERE "batch_id" = ?
           AND "released_at" IS NULL
           AND "deleted_at" IS NULL`,
        [batchId],
    );
}
