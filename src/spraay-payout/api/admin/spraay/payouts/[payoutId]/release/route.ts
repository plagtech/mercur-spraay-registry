import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import type { Knex } from '@medusajs/framework/mikro-orm/knex';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';
import { retryPayoutWorkflow } from '@mercurjs/core/workflows';

import { clearSpraayHold } from '../../../../../../modules/spraay-batch/hold';
import type { AdminSpraayReleasePayoutResponse } from '../../../../../../modules/spraay-batch/types';
import type { AdminReleaseSpraayPayoutType } from '../../../validators';

/**
 * Releases a held payout back to the Spraay queue. Core's retry workflow
 * re-decides it from its order and asks the provider to queue it again, which
 * picks up the seller account's current wallet.
 */
export async function POST(
    req: AuthenticatedMedusaRequest<AdminReleaseSpraayPayoutType>,
    res: MedusaResponse<AdminSpraayReleasePayoutResponse>,
): Promise<void> {
    const db: Knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION);
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER);
    const payoutId = req.params.payoutId;
    const actorId = req.auth_context?.actor_id ?? null;

    const { hold } = await clearSpraayHold(db, payoutId, {
        actor_id: actorId,
        allow_same_wallet: req.validatedBody?.allow_same_wallet,
    });
    await retryPayoutWorkflow(req.scope).run({ input: { id: payoutId } });

    const {
        rows: [payout],
    } = await db.raw<{ rows: Array<{ status: string; wallet_address: string | null; status_detail: string | null }> }>(
        `SELECT "status", "data"->'provider'->>'wallet_address' AS "wallet_address", "data"->>'status_detail' AS "status_detail"
         FROM "payout" WHERE "id" = ?`,
        [payoutId],
    );

    logger.info(`[spraay-batch] Payout ${payoutId} released by ${actorId ?? 'unknown'}: now ${payout.status}`);
    res.json({
        payout_id: payoutId,
        status: payout.status,
        wallet_address: payout.wallet_address,
        previous_wallet_address: hold.wallet_address,
        status_detail: payout.status_detail,
    });
}
