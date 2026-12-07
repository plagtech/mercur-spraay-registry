import { MedusaError } from '@medusajs/framework/utils';
import {
    AccountOutput,
    CreateAccountInput,
    CreateOnboardingInput,
    CreatePayoutInput,
    IPayoutProvider,
    LinkOutput,
    PayoutAccountStatus,
    PayoutOutput,
    PayoutProviderError,
    PayoutProviderErrorCode,
    PayoutStatus,
    PayoutWebhookActionInput,
    PayoutWebhookResult,
    RetrieveAccountInput,
    ReversePayoutInput,
} from '@mercurjs/types';

import { normalizeAddress, SpraayValidationError } from '../amounts';
import { BASE_CHAIN_ID } from '../chain/constants';
import { SPRAAY_PROVIDER_ID, SpraayPayoutProviderData, spraayAccountRef, spraayPayoutRef } from '../payout-data';

export interface SpraayPayoutOptions {
    rpcUrl: string;
    treasuryAddress: string;
    gatewayBaseUrl?: string;
    gatewayTimeoutMs?: number;
    gatewayHeaders?: Record<string, string>;
    signingTimeoutMs?: number;
    minBatchSize?: number;
    maxBatchSize?: number;
    requiredConfirmations?: number;
    logScanChunkSize?: number;
}

/**
 * Currency codes paid out as USDC. "usd" is a label mapping, not an exchange
 * rate: a payout of 12.50 USD is paid as exactly 12.50 USDC, with no conversion
 * and no price lookup. Every other currency is rejected.
 */
const PAYABLE_CURRENCY_CODES = new Set(['usdc', 'usd']);

/**
 * Mercur 2.4 payout provider for Spraay.
 *
 * Spraay does not move money when the payout module calls `createPayout`: the
 * payout is accepted as PROCESSING and queued. The `spraay-batch-aggregation`
 * job groups queued payouts into one Spraay transaction, the treasury signs it,
 * and the `spraay-settlement-reconciler` job marks each payout PAID through the
 * payout webhook workflow once the transaction is verified on chain.
 */
class SpraayPayoutProviderService implements IPayoutProvider {
    static identifier = SPRAAY_PROVIDER_ID;
    protected readonly config_: SpraayPayoutOptions;

    constructor(_cradle: Record<string, unknown>, options: SpraayPayoutOptions) {
        this.config_ = options;
        normalizeAddress(options.treasuryAddress, 'treasuryAddress');
    }

    /**
     * A Spraay payout account is just a Base wallet: no hosted onboarding or
     * KYC. Pass `wallet_address` in the payout account's `data`.
     */
    async createAccount(input: CreateAccountInput): Promise<AccountOutput> {
        const accountId = input.data?.account_id as string | undefined;
        if (!accountId) {
            throw new PayoutProviderError('Spraay accounts must be created through the Mercur payout module', {
                code: PayoutProviderErrorCode.REFUSED,
            });
        }
        const walletAddress = this.requireAccountWallet_(
            input.data?.wallet_address,
            'wallet_address is required for Spraay payout accounts',
        );

        return this.activeAccount_(spraayAccountRef(accountId), walletAddress);
    }

    /**
     * Re-validates the stored wallet. An account whose wallet is missing or
     * invalid reports `wallet_address` as currently due, which the payout
     * module maps to a PENDING account.
     */
    async retrieveAccount(input: RetrieveAccountInput): Promise<AccountOutput> {
        const data = input.account.data ?? {};
        let walletAddress: `0x${string}`;
        try {
            walletAddress = normalizeAddress(String(data.wallet_address), 'wallet_address');
        } catch {
            return {
                id: input.account.id,
                status: PayoutAccountStatus.PENDING,
                payouts_enabled: false,
                charges_enabled: false,
                details_submitted: false,
                disabled_reason: null,
                requirements: { currently_due: ['wallet_address'], past_due: [], pending_verification: [] },
                data,
            };
        }

        return this.activeAccount_(input.account.id, walletAddress);
    }

    /**
     * There is no hosted onboarding: the seller's wallet address is the whole
     * setup, so the seller is sent straight back to the return URL.
     */
    async createOnboarding(input: CreateOnboardingInput): Promise<LinkOutput> {
        const walletAddress = input.data?.wallet_address;
        if (walletAddress !== undefined && walletAddress !== null) {
            this.requireAccountWallet_(walletAddress, 'wallet_address is not a valid EVM address');
        }

        return {
            url: input.return_url,
            data: {
                provider_id: SPRAAY_PROVIDER_ID,
                message: 'Spraay uses noncustodial wallet addresses. No external onboarding flow is required.',
            },
        };
    }

    /**
     * Queues the payout for the next Spraay batch. Funds move later, when the
     * treasury signs the batch transaction.
     */
    async createPayout(input: CreatePayoutInput): Promise<PayoutOutput> {
        const payoutId = input.metadata?.payout_id;
        if (!payoutId) {
            throw new PayoutProviderError('Spraay payouts must be created through the Mercur payout module', {
                code: PayoutProviderErrorCode.REFUSED,
            });
        }

        const currencyCode = input.currency_code.toLowerCase();
        if (!PAYABLE_CURRENCY_CODES.has(currencyCode)) {
            throw new PayoutProviderError(
                `Spraay only pays out USDC on Base, accepting currency_code "usdc" or "usd". Got currency_code="${input.currency_code}".`,
                { code: PayoutProviderErrorCode.FINAL },
            );
        }

        // REFUSED: nothing was queued, and a retry after fixing the account's wallet can succeed.
        const walletAddress = this.requireWallet_(
            input.account?.data?.wallet_address,
            'The seller payout account has no wallet_address for Spraay payouts.',
        );

        const data: SpraayPayoutProviderData = {
            provider_id: SPRAAY_PROVIDER_ID,
            payout_id: payoutId,
            wallet_address: walletAddress,
            currency_code: currencyCode,
            chain: 'base',
            chain_id: BASE_CHAIN_ID,
            queued_at: new Date().toISOString(),
            batch_id: null,
        };

        return {
            id: spraayPayoutRef(payoutId),
            status: PayoutStatus.PROCESSING,
            data,
        };
    }

    /**
     * Spraay payouts are final on-chain transfers to the seller's own wallet.
     * Nothing can pull them back, so a reversal is aborted rather than retried.
     */
    async reversePayout(input: ReversePayoutInput): Promise<PayoutOutput> {
        throw new PayoutProviderError(
            `Spraay payout ${input.payout.id} cannot be reversed: it was paid on chain to a wallet the marketplace does not control. Recover the funds from the seller outside Mercur.`,
            { code: PayoutProviderErrorCode.FINAL },
        );
    }

    async getWebhookActionAndData(_payload: PayoutWebhookActionInput): Promise<PayoutWebhookResult> {
        return { action: 'not_supported' };
    }

    /**
     * Account and onboarding requests come from the seller, so a bad wallet is a
     * 400 with the reason rather than an opaque provider error.
     */
    protected requireAccountWallet_(value: unknown, missingMessage: string): `0x${string}` {
        try {
            return this.requireWallet_(value, missingMessage);
        } catch (error) {
            throw new MedusaError(MedusaError.Types.INVALID_DATA, (error as Error).message);
        }
    }

    protected requireWallet_(value: unknown, missingMessage: string): `0x${string}` {
        if (typeof value !== 'string' || !value) {
            throw new PayoutProviderError(missingMessage, { code: PayoutProviderErrorCode.REFUSED });
        }
        try {
            return normalizeAddress(value, 'wallet_address');
        } catch (error) {
            const message = error instanceof SpraayValidationError ? error.message : String(error);
            throw new PayoutProviderError(message, { code: PayoutProviderErrorCode.REFUSED });
        }
    }

    protected activeAccount_(id: string, walletAddress: `0x${string}`): AccountOutput {
        return {
            id,
            status: PayoutAccountStatus.ACTIVE,
            payouts_enabled: true,
            charges_enabled: true,
            details_submitted: true,
            disabled_reason: null,
            requirements: { currently_due: [], past_due: [], pending_verification: [] },
            data: {
                provider_id: SPRAAY_PROVIDER_ID,
                wallet_address: walletAddress,
                chain: 'base',
                chain_id: BASE_CHAIN_ID,
            },
        };
    }
}

export default SpraayPayoutProviderService;
