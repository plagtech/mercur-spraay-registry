import type { Knex } from '@medusajs/framework/mikro-orm/knex';
import { MedusaError } from '@medusajs/framework/utils';

import { SPRAAY_PROVIDER_ID } from '../../providers/payout-spraay/payout-data';
import { lockSpraayQueue, releasePayoutsFromBatch, transitionBatch } from './db';
import { SpraayBatchStatus } from './models';

/**
 * Holding a payout out of Spraay batching.
 *
 * A held payout uses Mercur's own `on_hold` payout status. The Spraay marker
 * lives at `payout.data.provider.hold` (core has no status reason for a manual
 * hold), and the human-readable reason in core's `data.status_detail`. The
 * aggregation job only batches `processing` payouts, and the order-payouts job
 * skips payouts carrying the marker, so nothing requeues a held payout except
 * an explicit release (core's retry workflow), which asks the provider to queue
 * it again with the seller account's current wallet.
 */
export type SpraayPayoutHold = {
    held_at: string;
    held_by: string | null;
    reason: string | null;
    wallet_address: string | null;
};

export type HoldSpraayPayoutResult = {
    payout_id: string;
    status: 'on_hold';
    hold: SpraayPayoutHold;
    /** Assembling batch canceled so the payout could leave it; its other payouts went back to the queue. */
    canceled_batch_id: string | null;
};

type PayoutRow = { id: string; status: string; data: Record<string, any> | string | null };

const parse = (data: PayoutRow['data']): Record<string, any> =>
    typeof data === 'string' ? JSON.parse(data) : (data ?? {});

export const getSpraayHold = (data: PayoutRow['data']): SpraayPayoutHold | null =>
    (parse(data).provider?.hold as SpraayPayoutHold | undefined) ?? null;

export async function holdSpraayPayout(
    db: Knex,
    payoutId: string,
    input: { actor_id: string | null; reason?: string | null },
): Promise<HoldSpraayPayoutResult> {
    return db.transaction(async trx => {
        // Same lock as aggregation: a batch can't be assembled around this hold.
        await lockSpraayQueue(trx);

        const {
            rows: [payout],
        } = await trx.raw<{ rows: PayoutRow[] }>(
            `SELECT "id", "status", "data" FROM "payout" WHERE "id" = ? AND "deleted_at" IS NULL FOR UPDATE`,
            [payoutId],
        );
        if (!payout) {
            throw new MedusaError(MedusaError.Types.NOT_FOUND, `Payout ${payoutId} was not found`);
        }

        const provider = parse(payout.data).provider ?? {};
        if (provider.provider_id !== SPRAAY_PROVIDER_ID) {
            throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `Payout ${payoutId} is not queued with Spraay`);
        }
        if (payout.status === 'on_hold' && provider.hold) {
            throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `Payout ${payoutId} is already held`);
        }
        if (payout.status !== 'processing') {
            throw new MedusaError(
                MedusaError.Types.NOT_ALLOWED,
                `Only payouts queued for Spraay (processing) can be held; payout ${payoutId} is ${payout.status}`,
            );
        }

        let canceledBatchId: string | null = null;
        const batchId: string | null = provider.batch_id ?? null;
        if (batchId) {
            const batch = await trx('spraay_batch').where('id', batchId).whereNull('deleted_at').first('id', 'status');
            const canceled =
                batch?.status === SpraayBatchStatus.ASSEMBLING &&
                (await transitionBatch(trx, batchId, [SpraayBatchStatus.ASSEMBLING], SpraayBatchStatus.CANCELED, {
                    error_message: `Canceled to hold payout ${payoutId}${input.actor_id ? ` by ${input.actor_id}` : ''}`,
                }));
            if (!canceled) {
                throw new MedusaError(
                    MedusaError.Types.NOT_ALLOWED,
                    `Payout ${payoutId} is in batch ${batchId} (${batch?.status ?? 'unknown'}), whose transaction could still pay it. ` +
                        'Hold it once that batch has settled, failed or released its payouts.',
                );
            }
            // No transaction exists for an assembling batch, so its payouts can go back to the queue.
            await releasePayoutsFromBatch(trx, batchId);
            canceledBatchId = batchId;
        }

        const open = await trx('spraay_batch_item').where('payout_id', payoutId).whereNull('released_at').whereNull('deleted_at').first('batch_id');
        if (open) {
            throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `Payout ${payoutId} is still part of batch ${open.batch_id}`);
        }

        const hold: SpraayPayoutHold = {
            held_at: new Date().toISOString(),
            held_by: input.actor_id,
            reason: input.reason?.trim() || null,
            wallet_address: provider.wallet_address ?? null,
        };
        const detail = `Held from Spraay batching${input.actor_id ? ` by ${input.actor_id}` : ''}${hold.reason ? `: ${hold.reason}` : ''}`;

        await trx.raw(
            `UPDATE "payout"
             SET "status" = 'on_hold',
                 "status_reason" = NULL,
                 "data" = jsonb_set(
                     jsonb_set(COALESCE("data", '{}'::jsonb), '{provider,batch_id}', 'null'::jsonb),
                     '{provider,hold}', ?::jsonb
                 ) || jsonb_build_object('status_detail', ?::text),
                 "updated_at" = NOW()
             WHERE "id" = ?`,
            [JSON.stringify(hold), detail, payoutId],
        );

        return { payout_id: payoutId, status: 'on_hold', hold, canceled_batch_id: canceledBatchId };
    });
}

/**
 * Clears the Spraay hold marker so the payout can be re-decided. The caller then
 * runs core's retry workflow, which queues it again through the provider.
 */
export async function clearSpraayHold(
    db: Knex,
    payoutId: string,
    input: { actor_id: string | null; allow_same_wallet?: boolean },
): Promise<{ hold: SpraayPayoutHold; account_wallet: string | null }> {
    return db.transaction(async trx => {
        await lockSpraayQueue(trx);
        const {
            rows: [payout],
        } = await trx.raw<{ rows: Array<PayoutRow & { account_wallet: string | null }> }>(
            `SELECT p."id", p."status", p."data", pa."data"->>'wallet_address' AS "account_wallet"
             FROM "payout" p
             LEFT JOIN "payout_account" pa ON pa."id" = p."account_id" AND pa."deleted_at" IS NULL
             WHERE p."id" = ? AND p."deleted_at" IS NULL
             FOR UPDATE OF p`,
            [payoutId],
        );
        if (!payout) {
            throw new MedusaError(MedusaError.Types.NOT_FOUND, `Payout ${payoutId} was not found`);
        }
        const hold = getSpraayHold(payout.data);
        if (payout.status !== 'on_hold' || !hold) {
            throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `Payout ${payoutId} is not held from Spraay batching`);
        }
        const sameWallet =
            !!hold.wallet_address &&
            !!payout.account_wallet &&
            hold.wallet_address.toLowerCase() === payout.account_wallet.toLowerCase();
        if (sameWallet && !input.allow_same_wallet) {
            throw new MedusaError(
                MedusaError.Types.NOT_ALLOWED,
                `The seller's payout account still has the wallet this payout was held with (${hold.wallet_address}). ` +
                    'Update the wallet first, or release with allow_same_wallet if it can receive USDC again.',
            );
        }

        await trx.raw(
            `UPDATE "payout"
             SET "data" = (COALESCE("data", '{}'::jsonb) #- '{provider,hold}')
                     || jsonb_build_object('status_detail', ?::text),
                 "updated_at" = NOW()
             WHERE "id" = ?`,
            [`Released from Spraay hold${input.actor_id ? ` by ${input.actor_id}` : ''}`, payoutId],
        );
        return { hold, account_wallet: payout.account_wallet };
    });
}
