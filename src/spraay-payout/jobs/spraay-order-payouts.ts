import type { Knex } from '@medusajs/framework/mikro-orm/knex';
import { MedusaContainer } from '@medusajs/framework/types';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { createOrderPayoutsWorkflow } from '@mercurjs/core/workflows';

/** Orders decided per run. The rest are picked up by the next runs. */
const PAGE_SIZE = 100;

export type SpraayOrderPayoutsResult = {
    order_ids: string[];
    counts: Record<string, number>;
};

/**
 * Mercur 2.4 core ships the payout workflows but no scheduler: the payout
 * provider's integration has to call `createOrderPayoutsWorkflow`. This job does
 * that for Spraay.
 *
 * It picks orders whose seller has a payout account with payouts enabled and
 * that have no payout yet, or a payout core will re-decide (`on_hold`, `failed`).
 * Payouts an admin held out of Spraay batching (`data.provider.hold`) are skipped:
 * only an explicit release puts them back.
 * Core decides each order (fulfilled, payment captured, not canceled) and hands
 * the ready ones to the Spraay provider, which queues them for the next batch.
 * Running it repeatedly is safe: an order already paid out is never paid again.
 */
export async function createSpraayOrderPayouts(container: MedusaContainer): Promise<SpraayOrderPayoutsResult> {
    const db: Knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);

    const { rows } = await db.raw<{ rows: Array<{ id: string }> }>(
        `SELECT o."id"
         FROM "order" o
         JOIN "order_order_seller_seller" os ON os."order_id" = o."id" AND os."deleted_at" IS NULL
         JOIN "seller_seller_payout_payout_account" sa ON sa."seller_id" = os."seller_id" AND sa."deleted_at" IS NULL
         JOIN "payout_account" pa ON pa."id" = sa."payout_account_id" AND pa."deleted_at" IS NULL
         LEFT JOIN "payout" p ON p."order_id" = o."id" AND p."deleted_at" IS NULL
         WHERE o."deleted_at" IS NULL
           AND o."is_draft_order" = false
           AND pa."payouts_enabled" = true
           AND (
               p."id" IS NULL
               OR (p."status" IN ('on_hold', 'failed') AND (p."data"->'provider'->'hold') IS NULL)
           )
         ORDER BY COALESCE(p."updated_at", o."created_at") ASC
         LIMIT ?`,
        [PAGE_SIZE],
    );

    const orderIds = rows.map(row => row.id);
    if (!orderIds.length) {
        return { order_ids: [], counts: {} };
    }

    const { result } = await createOrderPayoutsWorkflow(container).run({ input: { order_ids: orderIds } });
    return { order_ids: orderIds, counts: result.counts };
}

export default async function spraayOrderPayouts(container: MedusaContainer): Promise<void> {
    const logger = container.resolve(ContainerRegistrationKeys.LOGGER);
    try {
        const { order_ids, counts } = await createSpraayOrderPayouts(container);
        if (order_ids.length) {
            logger.info(`[spraay-order-payouts] Decided ${order_ids.length} order(s): ${JSON.stringify(counts)}`);
        }
    } catch (error) {
        logger.error(`[spraay-order-payouts] ${error instanceof Error ? error.message : String(error)}`);
    }
}

export const config = {
    name: 'spraay-order-payouts',
    schedule: '*/5 * * * *',
};
