# Plagtech Mercur Registry: Spraay Payout

A [Mercur](https://mercurjs.com) block registry by [Plagtech](https://plagtech.net) with one block:

| Block | Description |
|---|---|
| `spraay-payout` | Noncustodial seller payouts in **USDC on Base**, batched up to 200 recipients per transaction through the [Spraay](https://spraay.app) batch contract. Includes a payout provider, batch module and migration, order-payout, aggregation and settlement jobs, admin API routes, and an admin dashboard. |

**Requires Mercur 2.4.x.** Tested end to end on a fresh `create-mercur-app` 2.4.1 project (Medusa 2.22.3) against an Anvil fork of Base mainnet.

Neither Spraay nor Mercur holds funds or private keys. The marketplace treasury signs every batch in its own wallet. The server verifies and broadcasts the signed transaction, and marks payouts `paid` only after it has verified settlement on chain.

## Installation

### 1. Add the registry to your project's `blocks.json`

```json
{
  "registries": {
    "@plagtech": "https://raw.githubusercontent.com/plagtech/mercur-spraay-registry/main/r/{name}.json"
  }
}
```

**Registry URL:** `https://raw.githubusercontent.com/plagtech/mercur-spraay-registry/main/r/{name}.json`

Keep the plain-path `aliases` that `create-mercur-app` generates (`"admin": "apps/admin/src"`). On Windows, `@mercurjs/cli` 2.4.1 flattens admin files into one folder when aliases go through tsconfig paths (`"admin": "@/admin"`).

### 2. Add the block

```bash
npx @mercurjs/cli@latest add @plagtech/spraay-payout
```

You can also install it straight from its URL without configuring the registry:

```bash
npx @mercurjs/cli@latest add https://raw.githubusercontent.com/plagtech/mercur-spraay-registry/main/r/spraay-payout.json
```

The CLI copies the files, adds `viem` to the project root, and prints the post-install steps.

### 3. Finish setup

The CLI prints the full instructions after install (they also live in the `docs` field of [`registry.json`](./registry.json)). In short, from `packages/api`:

1. `bun add viem@^2.21.0` in the API workspace (the CLI only adds it to the root).
2. Register the payout provider (`./src/providers/payout-spraay`, id `spraay`) on `@mercurjs/core/modules/payout`, and add the `./src/modules/spraay-batch` module in `medusa-config.ts`.
3. Set `SPRAAY_RPC_URL` and `SPRAAY_TREASURY_ADDRESS`, and optionally `SPRAAY_GATEWAY_URL`.
4. Spread `adminSpraayMiddlewares` into `src/api/middlewares.ts`.
5. Run `bunx medusa db:migrate`. The migration ships with the block, so don't run `db:generate`. (`npx medusa` doesn't work in bun-managed Mercur projects.)
6. Run `npx @mercurjs/cli@latest codegen`.
7. Merge the `spraay` key of the admin app's `src/i18n/spraay.en.json` into `src/i18n/en.json`.
8. Configure a permissions module that grants `spraay.sign:edit` to treasury operators. Mercur 2.4 doesn't ship one, and signing fails closed without it. The docs include a minimal module you can start from.

Sellers then create their payout account with their Base wallet: `POST /vendor/payout-accounts` with `{ "data": { "wallet_address": "0x…" } }`.

## What's installed

```
packages/api/src/
├── providers/payout-spraay/   payout provider, chain helpers, Spraay gateway client
├── modules/spraay-batch/      batch models, service, permission, migration
├── jobs/                      spraay-order-payouts (5 min), spraay-batch-aggregation (15 min),
│                              spraay-settlement-reconciler (5 min)
└── api/admin/spraay/          admin routes (incl. payout hold/release) + middlewares
apps/admin/src/
└── routes/spraay/, lib/spraay/, components/spraay/, i18n/spraay.en.json, spraay-permissions.d.ts
```

## Important rules

- **Payout trigger:** Mercur 2.4 core has no payout scheduler. The block's `spraay-order-payouts` job pays orders once they are fulfilled and their payment is captured. With an authorize-only payment provider, capture payments from the admin.
- **Currency:** payouts must be `usdc` or `usd`. `usd` is a 1:1 label mapping, not an exchange rate. Medusa has no `usdc` currency by default; create one if you sell in USDC. Other currencies abort the payout.
- **Single provider:** the Mercur payout module accepts exactly one provider, so enabling Spraay replaces any other.
- **One bad wallet fails its batch:** a batch is one transaction, so if one seller wallet can't receive USDC (for example a blocklisted address), that batch reverts and nobody in it is paid. Hold that payout from the batch detail page (row menu next to the recipient, `payouts:edit`). It moves to Mercur's `on_hold` status and stays out of every batch, and the next batch pays everyone else. Once the seller has a working wallet, an operator records it: Mercur 2.4 has no route to edit a payout account, so update `payout_account.data.wallet_address` in the database, then release the payout and it is paid in a later batch.
- **No reversals:** on-chain payouts can't be pulled back. `reversePayout` aborts, so a reversal has to be settled with the seller outside Mercur.
- **Gateway fees:** the Spraay gateway's `/batch/execute` costs $0.02 per call via x402. The block doesn't pay it automatically. The gateway client is constructed in one place, the batch prepare route `packages/api/src/api/admin/spraay/batches/[batchId]/prepare/route.ts`: pass your payment-capable fetch there, `new SpraayGatewayClient({ baseUrl: getGatewayBaseUrl(), fetch: yourX402Fetch })`.
- **Compatibility:** requires Mercur 2.4.x. The provider implements the 2.4 `IPayoutProvider` interface (`createAccount`, `retrieveAccount`, `createPayout`, `reversePayout`), so it does not work on Mercur 2.3.

## Developing this registry

```bash
bun install
bun run codegen          # generates .mercur/ route types used by admin/lib/client.ts
bun run typecheck
bun run build:registry   # writes r/spraay-payout.json and r/registry.json
```

`src/spraay-payout/admin/lib/client.ts` exists only to type-check the dashboard code here. It is intentionally left out of `registry.json`, because installed projects already provide `admin/lib/client.ts`.

## End-to-end test

[`e2e/spraay-e2e.ts`](./e2e/spraay-e2e.ts) runs the full payout cycle in a real Mercur 2.4 app against a **local** Anvil fork of Base. It never sends anything to mainnet. It covers: vendor payout accounts, real orders in usd/usdc/eur (captured and fulfilled), the order-payout job, aggregation, prepare, signing with Anvil's public test key, broadcast, reconciliation, exact wallet balances, an aborted unsupported-currency payout, a retryable no-wallet failure, refused double-queueing, a reverted batch that rebatches, and a batch reverted by a blocklisted seller wallet: the admin holds that payout, the others settle in the next batch, and after the test updates `payout_account.data.wallet_address` in the database (Mercur 2.4 has no route to edit a payout account) and releases the held payout, it pays the new wallet. It also checks that prepare and sign refusals (a wallet other than the treasury signing, an expired signing window) reach the operator with their real reason.

1. Create a project with `create-mercur-app` 2.4.1, install the block, and follow the setup above, including a permissions module that lets your test admin user sign.
2. Start Anvil forking Base with `--chain-id 8453` on `127.0.0.1:8545`. In `packages/api/.env`, set `SPRAAY_RPC_URL=http://127.0.0.1:8545`, `SPRAAY_GATEWAY_URL=http://127.0.0.1:18402` (the script hosts a gateway stand-in), and `SPRAAY_TREASURY_ADDRESS=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` (Anvil account #0).
3. Copy the script to `packages/api/src/scripts/`, adjust `ADMIN` to your test admin, start the server (`bunx medusa develop`), then run `bunx medusa exec ./src/scripts/spraay-e2e.ts`. To also check that holding needs `payouts:edit`, set `SPRAAY_E2E_VIEWER=email:password` for an admin whose permissions module grants only `payouts:view`.

The script deletes all payout and Spraay rows at the start of a run. Only run it against a throwaway database.

## License

MIT © Plagtech
