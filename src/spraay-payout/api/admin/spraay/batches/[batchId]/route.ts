import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http';
import type { Knex } from '@medusajs/framework/mikro-orm/knex';
import { ContainerRegistrationKeys } from '@medusajs/framework/utils';

import { SPRAAY_BATCH_MODULE } from '../../../../../modules/spraay-batch';
import type SpraayBatchModuleService from '../../../../../modules/spraay-batch/service';
import type {
    AdminSpraayBatchResponse,
    SpraayBatchDTO,
    SpraayBatchItemPayoutState,
} from '../../../../../modules/spraay-batch/types';

export async function GET(
    req: AuthenticatedMedusaRequest,
    res: MedusaResponse<AdminSpraayBatchResponse>,
): Promise<void> {
    const spraayBatchService: SpraayBatchModuleService = req.scope.resolve(SPRAAY_BATCH_MODULE);
    const db: Knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION);

    const batch = (await spraayBatchService.retrieveSpraayBatch(req.params.batchId, {
        relations: ['items'],
    })) as SpraayBatchDTO;

    const payoutIds = batch.items.map(item => item.payout_id);
    const { rows } = payoutIds.length
        ? await db.raw<{ rows: Array<{ id: string; status: string; batch_id: string | null; hold: SpraayBatchItemPayoutState['hold'] }> }>(
              `SELECT "id", "status", "data"->'provider'->>'batch_id' AS "batch_id", "data"->'provider'->'hold' AS "hold"
               FROM "payout" WHERE "id" = ANY(?) AND "deleted_at" IS NULL`,
              [payoutIds],
          )
        : { rows: [] };
    const byId = new Map(rows.map(row => [row.id, row]));

    res.json({
        batch: {
            ...batch,
            items: batch.items.map(item => {
                const payout = byId.get(item.payout_id);
                return {
                    ...item,
                    payout: payout ? { status: payout.status, batch_id: payout.batch_id, hold: payout.hold ?? null } : null,
                };
            }),
        },
    });
}
