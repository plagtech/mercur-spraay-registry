/**
 * Where Spraay state lives on Mercur 2.4 payout rows.
 *
 * The payout module stores whatever `createPayout` returns under
 * `payout.data.provider` (plus the returned id as `payout.data.provider.id`),
 * so every Spraay field — wallet, batch, settlement — is kept in that object.
 * SQL in the batch jobs reads it as `"data"->'provider'->>'<field>'`.
 */

/** Marks a payout as queued with Spraay: `data.provider.provider_id`. */
export const SPRAAY_PROVIDER_ID = 'spraay';

/** JSON path segments for `jsonb_set` on `payout.data`. */
export const PAYOUT_PROVIDER_DATA_KEY = 'provider';

/** Provider-side id of a Spraay payout, derived from the Mercur payout id. */
export function spraayPayoutRef(payoutId: string): string {
    return `spraay_${payoutId}`;
}

/** Provider-side id of a Spraay payout account, derived from the Mercur payout account id. */
export function spraayAccountRef(accountId: string): string {
    return `spraay_acc_${accountId}`;
}

export type SpraayPayoutProviderData = {
    provider_id: typeof SPRAAY_PROVIDER_ID;
    payout_id: string;
    wallet_address: `0x${string}`;
    currency_code: string;
    chain: 'base';
    chain_id: number;
    queued_at: string;
    batch_id: string | null;
    tx_hash?: string;
    block_number?: string;
    settled_at?: string;
};
