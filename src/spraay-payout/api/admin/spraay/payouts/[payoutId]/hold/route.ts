import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import type { Knex } from '@medusajs/framework/mikro-orm/knex';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { holdSpraayPayout } from '../../../../../../modules/spraay-batch/hold';
import type { AdminSpraayHoldPayoutResponse } from '../../../../../../modules/spraay-batch/types';
import type { AdminHoldSpraayPayoutType } from '../../../validators';

/**
 * Holds a queued payout out of Spraay batching (Mercur `on_hold`), e.g. when its
 * wallet can't receive USDC and keeps reverting every batch it is in.
 */
export async function POST(
    req: AuthenticatedMedusaRequest<AdminHoldSpraayPayoutType>,
    res: MedusaResponse<AdminSpraayHoldPayoutResponse>,
): Promise<void> {
    const db: Knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION);
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER);
    const actorId = req.auth_context?.actor_id ?? null;

    const result = await holdSpraayPayout(db, req.params.payoutId, { actor_id: actorId, reason: req.validatedBody?.reason });

    logger.info(
        `[spraay-batch] Payout ${result.payout_id} held by ${actorId ?? 'unknown'}` +
            (result.canceled_batch_id ? `; assembling batch ${result.canceled_batch_id} canceled and its other payouts requeued` : ''),
    );
    res.json(result);
}
