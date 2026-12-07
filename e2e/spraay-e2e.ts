/**
 * End-to-end check of the Spraay payout block on a real Mercur 2.4 app.
 * Phases: 1 full cycle (usd+usdc, eur abort, no double-queue), 2 no-wallet retry,
 * 3 reverted batch rebatches, 4 bad wallet held out of batching, then released,
 * 5 prepare/sign refusals (wrong signer, expired window) show their real reason.
 *
 * Runs inside the app (`medusa exec`) for workflows and jobs, drives the running
 * server over HTTP for vendor/admin routes, and uses a LOCAL Anvil fork of Base
 * (SPRAAY_RPC_URL) for funding, signing and balances. Never touches mainnet.
 */
import fs from "fs"
import { createServer } from "http"

import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  addToCartWorkflow,
  capturePaymentWorkflow,
  createCartWorkflow,
  createOrderFulfillmentWorkflow,
  createPaymentCollectionForCartWorkflow,
  createPaymentSessionsWorkflow,
  createRegionsWorkflow,
  updateStoresWorkflow,
} from "@medusajs/medusa/core-flows"
import {
  addSellerShippingMethodToCartWorkflow,
  completeCartWithSplitOrdersWorkflow,
  splitCapturedCartPaymentWorkflow,
  upsertOfferPricesWorkflow,
} from "@mercurjs/core/workflows"
import { MercurModules } from "@mercurjs/types"
// viem's declarations are ESM; Mercur backends are CommonJS (see providers/payout-spraay/viem.ts).
import type * as Viem from "viem" with { "resolution-mode": "import" }
import type * as ViemAccounts from "viem/accounts" with { "resolution-mode": "import" }
import type * as ViemChains from "viem/chains" with { "resolution-mode": "import" }

import spraaySettlementReconciler from "../jobs/spraay-settlement-reconciler"
import { createSpraayOrderPayouts } from "../jobs/spraay-order-payouts"
import { parseUsdcDecimal } from "../providers/payout-spraay/amounts"
import { encodeSprayTokenCalldata } from "../providers/payout-spraay/chain/calldata"
import { SPRAAY_BATCH_CONTRACT_BASE, USDC_BASE } from "../providers/payout-spraay/chain/constants"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const viem: typeof Viem = require("viem")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { privateKeyToAccount }: typeof ViemAccounts = require("viem/accounts")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { base }: typeof ViemChains = require("viem/chains")
const { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, getAddress, http, keccak256, maxUint256, numberToHex, pad, parseAbi, slice, toHex } = viem
type Hex = Viem.Hex

const API = "http://localhost:9000"
const RPC = process.env.SPRAAY_RPC_URL ?? "http://127.0.0.1:8545"
const GATEWAY_PORT = 18402
/** Anvil's first default account: a public test key, only ever used against the local fork. */
const TREASURY_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const
const ADMIN = { email: "treasury@spraay.test", password: "Treasury-Test-Pass-1" }
const SELLER_PASSWORD = "supersecret"
const OUT = process.env.SPRAAY_E2E_OUT ?? "spraay-e2e-results.json"

const treasury = privateKeyToAccount(TREASURY_KEY)
const transport = http(RPC, { retryCount: 0 })
const chain = {
  public: createPublicClient({ chain: base, transport }),
  test: createTestClient({ chain: base, transport, mode: "anvil" }),
}
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"])

type Check = { phase: string; name: string; ok: boolean; detail: string }
const results: Check[] = []
const notes: string[] = []

export default async function spraayE2E({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const payoutModule = container.resolve(MercurModules.PAYOUT) as any
  const fulfillmentModule = container.resolve(Modules.FULFILLMENT)
  const pricingModule = container.resolve(Modules.PRICING)
  const regionModule = container.resolve(Modules.REGION)
  const currencyModule = container.resolve(Modules.CURRENCY) as any
  const storeModule = container.resolve(Modules.STORE)
  const salesChannelModule = container.resolve(Modules.SALES_CHANNEL)
  const productModule = container.resolve(Modules.PRODUCT)

  let phase = "setup"
  const check = (name: string, ok: boolean, detail = "") => {
    results.push({ phase, name, ok, detail })
    logger.info(`${ok ? "PASS" : "FAIL"}  [${phase}] ${name}${detail ? `  -- ${detail}` : ""}`)
  }
  const save = () => fs.writeFileSync(OUT, JSON.stringify({ results, notes }, null, 2))

  // ---------- HTTP ----------
  const call = async (method: string, path: string, opts: { token?: string; seller?: string; body?: unknown } = {}) => {
    const res = await fetch(API + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.seller ? { "x-seller-id": opts.seller } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    })
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
    return { status: res.status, json }
  }
  const login = async (actor: "user" | "member", email: string, password: string) => {
    const { status, json } = await call("POST", `/auth/${actor}/emailpass`, { body: { email, password } })
    if (status !== 200) throw new Error(`login ${actor} ${email}: ${status} ${JSON.stringify(json)}`)
    return json.token as string
  }

  // ---------- fork ----------
  const usdcBalance = (owner: string) =>
    chain.public.readContract({ address: USDC_BASE, abi: erc20, functionName: "balanceOf", args: [owner as Hex] })
  let balanceSlot: bigint | undefined
  const setUsdcBalance = async (owner: Hex, amount: bigint) => {
    const write = async (slot: bigint, value: bigint) => {
      const index = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [owner, slot]))
      const previous = (await chain.public.getStorageAt({ address: USDC_BASE, slot: index })) ?? pad("0x0")
      await chain.test.setStorageAt({ address: USDC_BASE, index, value: pad(numberToHex(value)) })
      return { index, previous }
    }
    if (balanceSlot !== undefined) return void (await write(balanceSlot, amount))
    // Probe with a value the balance can't already have, or a slot that doesn't hold
    // the balance would "match" whenever the balance already equals the target.
    const probe = (await usdcBalance(owner)) + 123_457n
    for (let slot = 0n; slot < 20n; slot++) {
      const { index, previous } = await write(slot, probe)
      if ((await usdcBalance(owner)) === probe) {
        balanceSlot = slot
        await write(slot, amount)
        return
      }
      await chain.test.setStorageAt({ address: USDC_BASE, index, value: previous })
    }
    throw new Error("USDC balance slot not found on fork")
  }
  const wallet = (seed: string) => getAddress(slice(keccak256(toHex(`spraay-e2e-${seed}-${Date.now()}`)), 12))

  // ---------- gateway stand-in (same behaviour as the original integration tests) ----------
  const gatewayRequests: any[] = []
  const gateway = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const body = JSON.parse(raw || "{}")
      gatewayRequests.push(body)
      const items = body.recipients.map((recipient: string, i: number) => ({ recipient, amount: BigInt(body.amounts[i]) }))
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          success: true,
          contract: SPRAAY_BATCH_CONTRACT_BASE,
          transaction: {
            to: SPRAAY_BATCH_CONTRACT_BASE,
            data: encodeSprayTokenCalldata(items),
            value: "0",
            chainId: 8453,
            gasLimit: numberToHex(5_000_000),
          },
        })
      )
    })
  })
  await new Promise<void>((resolve) => gateway.listen(GATEWAY_PORT, "127.0.0.1", () => resolve()))

  try {
    // Throwaway test database: start every run from a clean payout state.
    await db.raw(`DELETE FROM "spraay_batch_item"; DELETE FROM "spraay_batch"; DELETE FROM "payout_reversal"; DELETE FROM "order_order_payout_payout"; DELETE FROM "payout_payout_seller_seller"; DELETE FROM "payout"; DELETE FROM "seller_seller_payout_payout_account"; DELETE FROM "onboarding"; DELETE FROM "payout_account";`)
    // =====================================================================
    // Setup: currencies, regions, shipping, offer prices
    // =====================================================================
    const [usdcCurrency] = await currencyModule.listCurrencies({ code: "usdc" })
    if (!usdcCurrency) {
      await currencyModule.createCurrencies({
        code: "usdc",
        symbol: "USDC",
        symbol_native: "USDC",
        name: "USD Coin",
        decimal_digits: 2,
        rounding: 0,
      })
    }
    const [store] = await storeModule.listStores({}, { relations: ["supported_currencies"] })
    const codes = new Set((store.supported_currencies ?? []).map((c: any) => c.currency_code))
    if (!codes.has("usdc") || !codes.has("usd")) {
      await updateStoresWorkflow(container).run({
        input: {
          selector: { id: store.id },
          update: {
            supported_currencies: [
              ...(store.supported_currencies ?? []).map((c: any) => ({ currency_code: c.currency_code, is_default: c.is_default })),
              ...(codes.has("usd") ? [] : [{ currency_code: "usd" }]),
              ...(codes.has("usdc") ? [] : [{ currency_code: "usdc" }]),
            ],
          },
        } as any,
      })
    }
    const ensureRegion = async (name: string, currency: string, country: string) => {
      const existing = await regionModule.listRegions({ currency_code: currency }, { relations: ["countries"] })
      const hit = existing.find((r) => r.countries?.some((c) => c.iso_2 === country))
      if (hit) return hit
      const { result } = await createRegionsWorkflow(container).run({
        input: { regions: [{ name, currency_code: currency, countries: [country], payment_providers: ["pp_system_default"] }] },
      })
      return result[0]
    }
    const usdRegion = await ensureRegion("United States", "usd", "us")
    const usdcRegion = await ensureRegion("USDC (Canada)", "usdc", "ca")
    const [eurRegion] = (await regionModule.listRegions({ currency_code: "eur" }, { relations: ["countries"] })).filter((r) =>
      r.countries?.some((c) => c.iso_2 === "de")
    )
    const [salesChannel] = await salesChannelModule.listSalesChannels({ name: "Default Sales Channel" }, { take: 1 })
    check("usdc currency, usd/usdc/eur regions exist", !!usdRegion && !!usdcRegion && !!eurRegion)

    type SellerCtx = { id: string; name: string; email: string; shippingOptionId: string; locationId: string; offers: Array<{ id: string; variant_id: string }> }
    const sellerCtx = async (name: string): Promise<SellerCtx> => {
      const {
        data: [seller],
      } = await query.graph({ entity: "seller", fields: ["id", "name", "email"], filters: { name } })
      const { data: options } = await query.graph({
        entity: "shipping_option",
        fields: ["id", "seller.id", "service_zone.id", "service_zone.fulfillment_set_id"],
        filters: { name: "Standard Shipping" },
      })
      const option: any = options.find((o: any) => o.seller?.id === seller.id)
      const zones = await fulfillmentModule.listGeoZones({ service_zone_id: option.service_zone.id } as never, { take: null })
      for (const country of ["us", "ca", "de"]) {
        if (!zones.some((z) => z.country_code === country)) {
          await fulfillmentModule.createGeoZones({ service_zone_id: option.service_zone.id, type: "country", country_code: country })
        }
      }
      const { rows: psRows } = await db.raw(`SELECT "price_set_id" FROM "shipping_option_price_set" WHERE "shipping_option_id" = ? AND "deleted_at" IS NULL`, [option.id])
      const priceSetId = psRows[0].price_set_id
      const { rows: usdcRows } = await db.raw(`SELECT 1 FROM "price" WHERE "price_set_id" = ? AND "currency_code" = 'usdc' AND "deleted_at" IS NULL`, [priceSetId])
      if (!usdcRows.length) {
        await pricingModule.addPrices({ priceSetId, prices: [{ currency_code: "usdc", amount: 10 }] })
      }
      const { data: locations } = await query.graph({ entity: "stock_locations", fields: ["id", "fulfillment_sets.id"] })
      const locationId = (locations as any[]).find((l) => (l.fulfillment_sets ?? []).some((fs: any) => fs?.id === option.service_zone.fulfillment_set_id))?.id
      await link
        .create({ [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannel.id }, [Modules.STOCK_LOCATION]: { stock_location_id: locationId } })
        .catch(() => null)
      const { data: offers } = await query.graph({
        entity: "offer",
        fields: ["id", "variant_id", "prices.id", "prices.amount", "prices.currency_code", "prices.min_quantity", "prices.max_quantity"],
        filters: { seller_id: seller.id },
      })
      const variants = await productModule.listProductVariants(
        { id: (offers as any[]).map((o) => o.variant_id).filter(Boolean) },
        { relations: ["product"], take: null }
      )
      const published = new Set(variants.filter((v) => v.product?.status === "published").map((v) => v.id))
      const usable = (offers as any[]).filter((o) => o.variant_id && published.has(o.variant_id)).slice(0, 8)
      // USDC prices for the offers used in USDC carts: same amount as their USD price.
      const missing = usable.filter((o) => !(o.prices ?? []).some((p: any) => p?.currency_code === "usdc"))
      if (missing.length) {
        await upsertOfferPricesWorkflow(container).run({
          input: {
            offers: missing.map((o) => {
              const prices = (o.prices ?? []).filter(Boolean)
              const usd = prices.find((p: any) => p.currency_code === "usd")
              return {
                id: o.id,
                prices: [
                  ...prices.map((p: any) => ({
                    id: p.id,
                    amount: Number(p.amount),
                    currency_code: p.currency_code,
                    min_quantity: p.min_quantity,
                    max_quantity: p.max_quantity,
                  })),
                  { amount: Number(usd?.amount ?? 25), currency_code: "usdc" },
                ],
              }
            }),
          },
        })
      }
      return { id: seller.id, name: seller.name, email: seller.email, shippingOptionId: option.id, locationId, offers: usable }
    }

    const sole = await sellerCtx("Sole Society")
    const trail = await sellerCtx("Trailhead Outfitters")
    const kickz = await sellerCtx("Kickz Corner")

    const addresses: Record<string, any> = {
      usd: { first_name: "E2E", last_name: "Buyer", address_1: "1 Market St", city: "San Francisco", province: "ca", country_code: "us", postal_code: "94105" },
      usdc: { first_name: "E2E", last_name: "Buyer", address_1: "1 King St W", city: "Toronto", province: "on", country_code: "ca", postal_code: "M5V 2T6" },
      eur: { first_name: "E2E", last_name: "Buyer", address_1: "Alexanderplatz 1", city: "Berlin", country_code: "de", postal_code: "10178" },
    }
    const regionFor: Record<string, any> = { usd: usdRegion, usdc: usdcRegion, eur: eurRegion }

    /** One cart with one seller's item, completed, payment captured, order fulfilled. */
    const placeOrder = async (seller: SellerCtx, currency: "usd" | "usdc" | "eur") => {
      const { result: cart } = await createCartWorkflow(container).run({
        input: {
          email: "e2e@spraay.test",
          region_id: regionFor[currency].id,
          sales_channel_id: salesChannel.id,
          currency_code: currency,
          shipping_address: addresses[currency],
          billing_address: addresses[currency],
        },
      })
      let added = false
      for (const offer of seller.offers) {
        const { errors } = await addToCartWorkflow(container).run({
          input: { cart_id: cart.id, items: [{ variant_id: offer.variant_id, quantity: 1, offer_id: offer.id, metadata: { offer_id: offer.id } } as never] },
          throwOnError: false,
        })
        if (!errors?.length) {
          added = true
          break
        }
      }
      if (!added) throw new Error(`No ${seller.name} offer could be added to a ${currency} cart`)
      await addSellerShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: seller.shippingOptionId }] } })
      const { result: collection } = await createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } })
      await createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: "pp_system_default" } })
      const { result: completion, errors } = await completeCartWithSplitOrdersWorkflow(container).run({ input: { cart_id: cart.id }, throwOnError: false })
      if (errors?.length) throw errors[0].error
      const {
        data: [group],
      } = await query.graph({
        entity: "order_group",
        fields: ["orders.id", "orders.total", "orders.currency_code", "orders.items.id", "orders.items.quantity", "orders.payment_collections.payments.id"],
        filters: { id: (completion as any).order_group_id },
      })
      const order: any = group.orders![0]
      // Split orders share the cart's payment until it is captured; core then gives
      // each order its own payment collection (payment.captured subscriber).
      const { data: cartPayments } = await query.graph({ entity: "payment", fields: ["id"], filters: { payment_collection_id: collection.id } })
      for (const payment of cartPayments as any[]) {
        await capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } })
      }
      await splitCapturedCartPaymentWorkflow(container).run({ input: { cart_id: cart.id } })
      await createOrderFulfillmentWorkflow(container).run({
        input: { order_id: order.id, location_id: seller.locationId, items: order.items.map((i: any) => ({ id: i.id, quantity: i.quantity })), no_notification: true },
      })
      return { id: order.id as string, total: Number(order.total), currency }
    }

    const payoutOf = async (orderId: string) => {
      const list = await payoutModule.listPayouts({ order_id: orderId })
      return { count: list.length, payout: list[0] as any }
    }
    const accountDataOf = async (sellerId: string) => {
      const {
        data: [s],
      } = await query.graph({ entity: "seller", fields: ["payout_account.id", "payout_account.status", "payout_account.data"], filters: { id: sellerId } })
      return (s as any)?.payout_account ?? null
    }

    const admin = await login("user", ADMIN.email, ADMIN.password)
    const getBatch = async (id: string) => (await call("GET", `/admin/spraay/batches/${id}`, { token: admin })).json.batch
    const fundTreasury = async () => {
      await chain.test.setBalance({ address: treasury.address, value: 10n ** 19n })
      await setUsdcBalance(treasury.address, 1_000_000n * 10n ** 6n)
      const { request } = await chain.public.simulateContract({
        account: treasury,
        address: USDC_BASE,
        abi: erc20,
        functionName: "approve",
        args: [SPRAAY_BATCH_CONTRACT_BASE, maxUint256],
      })
      const hash = await createWalletClient({ chain: base, transport, account: treasury }).writeContract(request)
      await chain.public.waitForTransactionReceipt({ hash })
    }
    const signPrepared = async (batch: any) => {
      const fees = await chain.public.estimateFeesPerGas()
      return treasury.signTransaction({
        type: "eip1559",
        chainId: 8453,
        to: batch.unsigned_tx_to,
        data: batch.unsigned_tx_data,
        value: 0n,
        nonce: batch.unsigned_tx_nonce,
        gas: BigInt(batch.unsigned_tx_gas),
        maxFeePerGas: fees.maxFeePerGas * 2n,
        maxPriorityFeePerGas: fees.maxFeePerGas,
      })
    }
    /** Trigger aggregation through the admin route; tolerate the server's own cron having assembled it first. */
    const assemble = async (expectedPayoutIds: string[]) => {
      const trigger = await call("POST", "/admin/spraay/trigger", { token: admin })
      let batchId: string | null = trigger.json?.batch_id ?? null
      if (!batchId) {
        const list = await call("GET", "/admin/spraay/batches?limit=5", { token: admin })
        batchId = (list.json.batches ?? []).find((b: any) => ["assembling"].includes(b.status))?.id ?? null
        notes.push(`trigger returned: ${JSON.stringify(trigger.json)}`)
      }
      if (!batchId) throw new Error(`No batch assembled: ${JSON.stringify(trigger.json)}`)
      const batch = await getBatch(batchId)
      const ids = (batch.items ?? []).filter((i: any) => !i.released_at).map((i: any) => i.payout_id).sort()
      return { batch, ids, matches: JSON.stringify(ids) === JSON.stringify([...expectedPayoutIds].sort()), includesAll: expectedPayoutIds.every((id) => ids.includes(id)) }
    }
    const settle = async (batchId: string) => {
      const prep = await call("POST", `/admin/spraay/batches/${batchId}/prepare`, { token: admin })
      if (prep.status !== 200) throw new Error(`prepare ${prep.status}: ${JSON.stringify(prep.json)}`)
      const prepared = await getBatch(batchId)
      const signed = await signPrepared(prepared)
      const sign = await call("POST", `/admin/spraay/batches/${batchId}/sign`, { token: admin, body: { signed_transaction: signed } })
      return { prep, prepared, sign }
    }
    const reconcile = async () => {
      await chain.test.mine({ blocks: 12 })
      await spraaySettlementReconciler(container)
    }

    // =====================================================================
    // Phase 1: full cycle, 4 payouts mixing usd and usdc (+ eur abort)
    // =====================================================================
    phase = "1-cycle"
    const wallets = { sole: wallet("sole"), trail: wallet("trail"), kickz: wallet("kickz") }
    for (const [key, s] of [["sole", sole], ["trail", trail], ["kickz", kickz]] as const) {
      const token = await login("member", s.email, SELLER_PASSWORD)
      const created = await call("POST", "/vendor/payout-accounts", { token, seller: s.id, body: { data: { wallet_address: wallets[key].toLowerCase() } } })
      const account = await accountDataOf(s.id)
      check(
        `${s.name}: seller creates payout account with wallet via vendor API`,
        created.status >= 200 && created.status < 300 && account?.status === "active" && account?.data?.wallet_address === wallets[key],
        `HTTP ${created.status}, status=${account?.status}, wallet=${account?.data?.wallet_address}`
      )
    }

    const orders = {
      soleUsd: await placeOrder(sole, "usd"),
      trailUsd: await placeOrder(trail, "usd"),
      kickzUsdc: await placeOrder(kickz, "usdc"),
      soleUsdc: await placeOrder(sole, "usdc"),
      kickzEur: await placeOrder(kickz, "eur"),
    }
    notes.push(`phase1 orders: ${JSON.stringify(orders)}`)

    const run1 = await createSpraayOrderPayouts(container)
    notes.push(`order-payouts run: ${JSON.stringify(run1.counts)}`)
    const p1: Record<string, any> = {}
    for (const [k, o] of Object.entries(orders)) p1[k] = (await payoutOf(o.id)).payout

    const good = ["soleUsd", "trailUsd", "kickzUsdc", "soleUsdc"] as const
    for (const k of good) {
      const p = p1[k]
      check(
        `order ${k}: payout queued as processing with Spraay data`,
        p?.status === "processing" && p?.data?.provider?.provider_id === "spraay" && !!p?.data?.provider?.wallet_address,
        `status=${p?.status} currency=${p?.currency_code} amount=${p?.amount} provider=${JSON.stringify(p?.data?.provider ?? null)}`
      )
    }
    check(
      "mix: payouts include both usd and usdc",
      good.some((k) => p1[k]?.currency_code === "usd") && good.some((k) => p1[k]?.currency_code === "usdc")
    )
    check(
      "unsupported currency (eur): payout aborted",
      p1.kickzEur?.status === "aborted",
      `status=${p1.kickzEur?.status} reason=${p1.kickzEur?.status_reason} detail=${p1.kickzEur?.data?.status_detail}`
    )

    // Admin retry / rerun must not queue the same payout twice.
    const retry = await call("POST", `/admin/payouts/${p1.soleUsd.id}/retry`, { token: admin })
    const run2 = await createSpraayOrderPayouts(container)
    const afterRetry = await payoutOf(orders.soleUsd.id)
    check(
      "admin retry of a queued (processing) payout is refused",
      retry.status >= 400 && retry.status < 500,
      `HTTP ${retry.status} ${JSON.stringify(retry.json).slice(0, 160)}`
    )
    check(
      "retry + job rerun leave exactly one payout, unchanged",
      afterRetry.count === 1 &&
        afterRetry.payout.status === "processing" &&
        afterRetry.payout.data?.provider?.queued_at === p1.soleUsd.data?.provider?.queued_at &&
        Number(afterRetry.payout.data?.attempts ?? 1) === Number(p1.soleUsd.data?.attempts ?? 1),
      `count=${afterRetry.count} attempts=${afterRetry.payout.data?.attempts} rerun picked=${run2.order_ids.length}`
    )

    await fundTreasury()
    const a1 = await assemble(good.map((k) => p1[k].id))
    const batchPayouts1: any[] = await payoutModule.listPayouts({ id: a1.ids })
    const orderIds1 = batchPayouts1.map((p) => p.order_id)
    check(
      "aggregation builds one batch containing the 4 queued payouts, one payout per order",
      a1.includesAll && new Set(orderIds1).size === orderIds1.length && batchPayouts1.every((p) => p.status === "processing"),
      `batch=${a1.batch.id} items=${a1.ids.length} (extra items are earlier runs' orders re-decided after the reset)`
    )

    const before: Record<string, bigint> = {}
    for (const [k, w] of Object.entries(wallets)) before[k] = await usdcBalance(w)
    const s1 = await settle(a1.batch.id)
    check("prepare returns the unsigned transaction", s1.prep.status === 200 && !!s1.prepared.unsigned_tx_data, `nonce=${s1.prepared.unsigned_tx_nonce}`)
    check("sign verifies and broadcasts", s1.sign.status === 200 && !!s1.sign.json.tx_hash, `HTTP ${s1.sign.status} ${JSON.stringify(s1.sign.json).slice(0, 200)}`)
    const txHash1 = s1.sign.json.tx_hash
    const receipt1 = await chain.public.waitForTransactionReceipt({ hash: txHash1, timeout: 60_000 })
    check("batch transaction succeeded on the fork", receipt1.status === "success", `block=${receipt1.blockNumber} gasUsed=${receipt1.gasUsed}`)

    await reconcile()
    const b1 = await getBatch(a1.batch.id)
    check("reconciler settles the batch", b1.status === "settled", `status=${b1.status} error=${b1.error_message ?? ""}`)

    const expected: Record<string, bigint> = { sole: 0n, trail: 0n, kickz: 0n }
    const walletKey = (w: string) => (Object.entries(wallets).find(([, v]) => v.toLowerCase() === String(w).toLowerCase()) ?? [])[0] as keyof typeof wallets
    for (const p of (await payoutModule.listPayouts({ id: a1.ids })) as any[]) {
      expected[walletKey(p.data?.provider?.wallet_address)] += parseUsdcDecimal(String(p.amount), p.id)
    }
    notes.push(`phase1 batch payouts: ${JSON.stringify(batchPayouts1.map((p) => [p.id, p.order_id, p.currency_code, p.amount]))}`)
    for (const k of good) {
      const p = (await payoutOf(orders[k].id)).payout
      check(
        `payout ${k} (${p.currency_code} ${p.amount}) is paid with tx hash recorded`,
        p.status === "paid" && p.data?.provider?.tx_hash === txHash1 && p.data?.provider?.id === `spraay_${p.id}`,
        `status=${p.status} tx=${p.data?.provider?.tx_hash}`
      )
    }
    for (const [k, w] of Object.entries(wallets)) {
      const received = (await usdcBalance(w)) - before[k]
      check(`wallet ${k} received its exact amount`, received === expected[k], `received=${received} expected=${expected[k]} (${w})`)
    }

    // =====================================================================
    // Phase 2: seller account without wallet -> retryable failure
    // =====================================================================
    phase = "2-no-wallet"
    const trailAccount = await accountDataOf(trail.id)
    await db.raw(`UPDATE "payout_account" SET "data" = "data" - 'wallet_address' WHERE "id" = ?`, [trailAccount.id])
    notes.push("phase2: removed wallet_address from Trailhead's payout account data (simulates an account without a wallet)")
    const trailUsd2 = await placeOrder(trail, "usd")
    await createSpraayOrderPayouts(container)
    const failed = (await payoutOf(trailUsd2.id)).payout
    check(
      "payout for a seller without wallet fails (retryable), not aborted",
      failed?.status === "failed" && failed?.data?.idempotency_key === null,
      `status=${failed?.status} detail=${failed?.data?.status_detail} idempotency_key=${failed?.data?.idempotency_key}`
    )
    await db.raw(`UPDATE "payout_account" SET "data" = jsonb_set("data", '{wallet_address}', to_jsonb(?::text)) WHERE "id" = ?`, [
      wallets.trail,
      trailAccount.id,
    ])
    const retry2 = await call("POST", `/admin/payouts/${failed.id}/retry`, { token: admin })
    const retried = await payoutOf(trailUsd2.id)
    check(
      "after the wallet is fixed, admin retry queues it once",
      retry2.status === 200 && retried.count === 1 && retried.payout.status === "processing",
      `HTTP ${retry2.status} status=${retried.payout?.status} count=${retried.count}`
    )

    // =====================================================================
    // Phase 3: reverted batch releases its payouts, which rebatch and pay
    // =====================================================================
    phase = "3-revert"
    const kickzUsdc2 = await placeOrder(kickz, "usdc")
    await createSpraayOrderPayouts(container)
    const q3 = [(await payoutOf(trailUsd2.id)).payout, (await payoutOf(kickzUsdc2.id)).payout]
    const a2 = await assemble(q3.map((p) => p.id))
    check("second batch holds the retried and the new payout", a2.matches, `batch=${a2.batch.id}`)

    const prep2 = await call("POST", `/admin/spraay/batches/${a2.batch.id}/prepare`, { token: admin })
    const prepared2 = await getBatch(a2.batch.id)
    // Empty the treasury's USDC (storage write, no transaction, so the pinned nonce stays free).
    await setUsdcBalance(treasury.address, 0n)
    const sign2 = await call("POST", `/admin/spraay/batches/${a2.batch.id}/sign`, { token: admin, body: { signed_transaction: await signPrepared(prepared2) } })
    notes.push(`phase3 sign of underfunded batch: HTTP ${sign2.status} ${JSON.stringify(sign2.json).slice(0, 300)}`)
    let reverted = false
    if (sign2.status === 200) {
      const r = await chain.public.waitForTransactionReceipt({ hash: sign2.json.tx_hash, timeout: 60_000 })
      reverted = r.status === "reverted"
    }
    check("underfunded batch is broadcast and reverts on chain", prep2.status === 200 && reverted, `sign HTTP ${sign2.status}`)
    await reconcile()
    const b2 = await getBatch(a2.batch.id)
    const released = (b2.items ?? []).every((i: any) => !!i.released_at)
    const afterRelease = await Promise.all(q3.map(async (p) => (await payoutModule.listPayouts({ id: p.id }))[0]))
    check(
      "reverted batch is failed and its payouts released",
      b2.status === "failed" && released && afterRelease.every((p: any) => p.status === "processing" && p.data?.provider?.batch_id === null),
      `batch=${b2.status} released=${released} payouts=${JSON.stringify(afterRelease.map((p: any) => [p.status, p.data?.provider?.batch_id]))}`
    )

    await fundTreasury()
    const a3 = await assemble(q3.map((p) => p.id))
    check("released payouts rebatch into a new batch", a3.matches && a3.batch.id !== a2.batch.id, `batch=${a3.batch.id}`)
    const before3 = { trail: await usdcBalance(wallets.trail), kickz: await usdcBalance(wallets.kickz) }
    const s3 = await settle(a3.batch.id)
    if (s3.sign.json?.tx_hash) await chain.public.waitForTransactionReceipt({ hash: s3.sign.json.tx_hash, timeout: 60_000 })
    await reconcile()
    const b3 = await getBatch(a3.batch.id)
    const final = await Promise.all(q3.map(async (p) => (await payoutModule.listPayouts({ id: p.id }))[0]))
    check(
      "rebatched payouts settle and are paid with the new tx hash",
      b3.status === "settled" && final.every((p: any) => p.status === "paid" && p.data?.provider?.tx_hash === s3.sign.json.tx_hash),
      `batch=${b3.status} tx=${s3.sign.json.tx_hash}`
    )
    const exp3 = { trail: parseUsdcDecimal(String(final[0].amount), "t"), kickz: parseUsdcDecimal(String(final[1].amount), "k") }
    for (const k of ["trail", "kickz"] as const) {
      const got = (await usdcBalance(wallets[k])) - before3[k]
      check(`wallet ${k} received exactly its rebatched payout`, got === exp3[k], `received=${got} expected=${exp3[k]}`)
    }
    // =====================================================================
    // Phase 4: one bad wallet reverts a batch; admin holds it, the rest settle,
    // the held payout pays after the seller fixes the wallet and it is released
    // =====================================================================
    phase = "4-hold"
    const blocklist = parseAbi(["function isBlacklisted(address) view returns (bool)"])
    const badWallet = wallets.trail
    // FiatToken v2.2 keeps the blocklist flag in the high bit of the balance slot.
    await setUsdcBalance(badWallet, 1n << 255n)
    const blacklisted = await chain.public.readContract({ address: USDC_BASE, abi: blocklist, functionName: "isBlacklisted", args: [badWallet] })
    check("seller wallet is on USDC's blocklist on the fork", blacklisted === true, badWallet)

    const o4 = { sole: await placeOrder(sole, "usd"), trail: await placeOrder(trail, "usd"), kickz: await placeOrder(kickz, "usdc") }
    await createSpraayOrderPayouts(container)
    const p4 = {
      sole: (await payoutOf(o4.sole.id)).payout,
      trail: (await payoutOf(o4.trail.id)).payout,
      kickz: (await payoutOf(o4.kickz.id)).payout,
    }
    await fundTreasury()
    const a4 = await assemble([p4.sole.id, p4.trail.id, p4.kickz.id])
    const s4 = await settle(a4.batch.id)
    const r4 = s4.sign.status === 200 ? await chain.public.waitForTransactionReceipt({ hash: s4.sign.json.tx_hash, timeout: 60_000 }) : null
    check("batch with the blocklisted wallet reverts on chain", a4.includesAll && r4?.status === "reverted", `batch=${a4.batch.id} receipt=${r4?.status}`)
    await reconcile()
    check("reverted batch releases all three payouts", (await getBatch(a4.batch.id)).status === "failed")

    // Without a hold, aggregation simply batches the bad payout again.
    const again = await assemble([p4.sole.id, p4.trail.id, p4.kickz.id])
    check("without a hold, aggregation rebatches the bad payout", again.includesAll && again.batch.status === "assembling", `batch=${again.batch.id}`)
    const detail = await getBatch(again.batch.id)
    const trailItem = detail.items.find((i: any) => i.payout_id === p4.trail.id)
    check(
      "batch detail shows each recipient's payout state",
      trailItem?.payout?.status === "processing" && trailItem?.payout?.batch_id === again.batch.id && trailItem?.payout?.hold === null
    )

    // Permission: payouts:edit is required.
    const viewerCreds = (process.env.SPRAAY_E2E_VIEWER ?? "").split(":")
    if (viewerCreds.length === 2) {
      const viewer = await login("user", viewerCreds[0], viewerCreds[1])
      const denied = await call("POST", `/admin/spraay/payouts/${p4.trail.id}/hold`, { token: viewer, body: {} })
      const stillQueued = (await payoutModule.listPayouts({ id: p4.trail.id }))[0]
      check("an admin with only payouts:view cannot hold", denied.status === 403 && stillQueued.status === "processing", `HTTP ${denied.status}`)
    } else {
      notes.push("phase4: SPRAAY_E2E_VIEWER not set, permission denial not tested")
    }

    const notQueued = await call("POST", `/admin/spraay/payouts/${p1.soleUsd.id}/hold`, { token: admin, body: {} })
    check("a paid payout cannot be held", notQueued.status >= 400 && notQueued.status < 500, `HTTP ${notQueued.status} ${notQueued.json?.message ?? ""}`)

    const held = await call("POST", `/admin/spraay/payouts/${p4.trail.id}/hold`, {
      token: admin,
      body: { reason: "wallet is on the USDC blocklist" },
    })
    const heldPayout = (await payoutModule.listPayouts({ id: p4.trail.id }))[0]
    const canceledAgain = await getBatch(again.batch.id)
    const others = await payoutModule.listPayouts({ id: [p4.sole.id, p4.kickz.id] })
    check(
      "admin holds the bad payout: Mercur on_hold, out of every batch",
      held.status === 200 &&
        heldPayout.status === "on_hold" &&
        heldPayout.data?.provider?.hold?.wallet_address === badWallet &&
        heldPayout.data?.provider?.batch_id === null,
      `HTTP ${held.status} status=${heldPayout.status} detail=${heldPayout.data?.status_detail}`
    )
    check(
      "holding cancels the assembling batch and requeues the others",
      held.json?.canceled_batch_id === again.batch.id &&
        canceledAgain.status === "canceled" &&
        others.every((p: any) => p.status === "processing" && p.data?.provider?.batch_id === null),
      `canceled=${held.json?.canceled_batch_id} batch=${canceledAgain.status}`
    )
    const twice = await call("POST", `/admin/spraay/payouts/${p4.trail.id}/hold`, { token: admin, body: {} })
    check("holding twice is refused with a reason", twice.status === 400 && /already held/.test(twice.json?.message ?? ""), `HTTP ${twice.status} ${twice.json?.message ?? ""}`)

    await createSpraayOrderPayouts(container)
    const afterJob = (await payoutModule.listPayouts({ id: p4.trail.id }))[0]
    check("order-payouts job leaves the held payout alone", afterJob.status === "on_hold" && !!afterJob.data?.provider?.hold, `status=${afterJob.status}`)

    const a5 = await assemble([p4.sole.id, p4.kickz.id])
    check("next batch has the other payouts and skips the held one", a5.matches && !a5.ids.includes(p4.trail.id), `batch=${a5.batch.id} items=${a5.ids.length}`)
    const prep5 = await call("POST", `/admin/spraay/batches/${a5.batch.id}/prepare`, { token: admin })
    const inPrepared = await call("POST", `/admin/spraay/payouts/${p4.sole.id}/hold`, { token: admin, body: {} })
    check(
      "a payout in a prepared batch cannot be held",
      prep5.status === 200 && inPrepared.status === 400 && /could still pay it/.test(inPrepared.json?.message ?? ""),
      `HTTP ${inPrepared.status} ${inPrepared.json?.message ?? ""}`
    )
    const before5 = { sole: await usdcBalance(wallets.sole), kickz: await usdcBalance(wallets.kickz) }
    const sign5 = await call("POST", `/admin/spraay/batches/${a5.batch.id}/sign`, {
      token: admin,
      body: { signed_transaction: await signPrepared(await getBatch(a5.batch.id)) },
    })
    if (sign5.status === 200) await chain.public.waitForTransactionReceipt({ hash: sign5.json.tx_hash, timeout: 60_000 })
    await reconcile()
    const paid5 = await payoutModule.listPayouts({ id: [p4.sole.id, p4.kickz.id] })
    check(
      "remaining payouts settle without the held one",
      (await getBatch(a5.batch.id)).status === "settled" && paid5.every((p: any) => p.status === "paid" && p.data?.provider?.tx_hash === sign5.json.tx_hash),
      `tx=${sign5.json?.tx_hash}`
    )
    for (const k of ["sole", "kickz"] as const) {
      const got = (await usdcBalance(wallets[k])) - before5[k]
      const exp = parseUsdcDecimal(String(paid5.find((p: any) => p.id === p4[k].id).amount), k)
      check(`wallet ${k} received exactly its payout`, got === exp, `received=${got} expected=${exp}`)
    }

    // Release: refused while the seller still has the bad wallet.
    const sameWallet = await call("POST", `/admin/spraay/payouts/${p4.trail.id}/release`, { token: admin, body: {} })
    check("release is refused while the account still has the held wallet", sameWallet.status === 400, `HTTP ${sameWallet.status} ${sameWallet.json?.message ?? ""}`)

    // The seller fixes the wallet (no update route in Mercur 2.4: operator change on the account).
    const fixedWallet = wallet("trail-fixed")
    await db.raw(`UPDATE "payout_account" SET "data" = jsonb_set("data", '{wallet_address}', to_jsonb(?::text)) WHERE "id" = ?`, [
      fixedWallet,
      trailAccount.id,
    ])
    const release4 = await call("POST", `/admin/spraay/payouts/${p4.trail.id}/release`, { token: admin, body: {} })
    const requeued = (await payoutModule.listPayouts({ id: p4.trail.id }))[0]
    check(
      "release requeues the held payout with the fixed wallet",
      release4.status === 200 &&
        requeued.status === "processing" &&
        requeued.data?.provider?.wallet_address === fixedWallet &&
        !requeued.data?.provider?.hold &&
        release4.json?.previous_wallet_address === badWallet,
      `HTTP ${release4.status} status=${requeued.status} wallet=${requeued.data?.provider?.wallet_address}`
    )
    check("release leaves exactly one payout for the order", (await payoutOf(o4.trail.id)).count === 1)

    const kickz4b = await placeOrder(kickz, "usdc")
    await createSpraayOrderPayouts(container)
    const p4b = (await payoutOf(kickz4b.id)).payout
    const a6 = await assemble([p4.trail.id, p4b.id])
    const before6 = { fixed: await usdcBalance(fixedWallet), bad: await usdcBalance(badWallet), kickz: await usdcBalance(wallets.kickz) }
    const s6 = await settle(a6.batch.id)
    if (s6.sign.status === 200) await chain.public.waitForTransactionReceipt({ hash: s6.sign.json.tx_hash, timeout: 60_000 })
    await reconcile()
    const final6 = (await payoutModule.listPayouts({ id: p4.trail.id }))[0]
    const exp6 = parseUsdcDecimal(String(final6.amount), "trail")
    const got6 = (await usdcBalance(fixedWallet)) - before6.fixed
    check(
      "released payout pays the fixed wallet exactly, nothing to the blocklisted one",
      a6.matches &&
        final6.status === "paid" &&
        final6.data?.provider?.tx_hash === s6.sign.json?.tx_hash &&
        got6 === exp6 &&
        (await usdcBalance(badWallet)) === before6.bad,
      `received=${got6} expected=${exp6} status=${final6.status}`
    )

    // =====================================================================
    // Phase 5: prepare/sign refusals reach the operator with their real reason
    // =====================================================================
    phase = "5-refusals"
    const o5 = { sole: await placeOrder(sole, "usd"), kickz: await placeOrder(kickz, "usdc") }
    await createSpraayOrderPayouts(container)
    const p5 = [(await payoutOf(o5.sole.id)).payout, (await payoutOf(o5.kickz.id)).payout]
    await fundTreasury()
    const a7 = await assemble(p5.map((p) => p.id))
    const prep7 = await call("POST", `/admin/spraay/batches/${a7.batch.id}/prepare`, { token: admin })
    const prepAgain = await call("POST", `/admin/spraay/batches/${a7.batch.id}/prepare`, { token: admin })
    check(
      "preparing an already prepared batch shows the real reason",
      prep7.status === 200 && prepAgain.status === 400 && /is in status "awaiting_signature"/.test(prepAgain.json?.message ?? ""),
      `HTTP ${prepAgain.status} ${prepAgain.json?.message ?? ""}`
    )

    const prepared7 = await getBatch(a7.batch.id)
    // Anvil's second default account: a public test key, only used against the local fork.
    const other = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")
    const fees7 = await chain.public.estimateFeesPerGas()
    const wrongSigned = await other.signTransaction({
      type: "eip1559",
      chainId: 8453,
      to: prepared7.unsigned_tx_to,
      data: prepared7.unsigned_tx_data,
      value: 0n,
      nonce: prepared7.unsigned_tx_nonce,
      gas: BigInt(prepared7.unsigned_tx_gas),
      maxFeePerGas: fees7.maxFeePerGas * 2n,
      maxPriorityFeePerGas: fees7.maxFeePerGas,
    })
    const wrong = await call("POST", `/admin/spraay/batches/${a7.batch.id}/sign`, { token: admin, body: { signed_transaction: wrongSigned } })
    const wrongMsg: string = wrong.json?.message ?? ""
    check(
      "a transaction signed by the wrong wallet is refused with the real reason",
      wrong.status === 400 &&
        wrongMsg.toLowerCase().includes(`signer ${other.address.toLowerCase()} != ${treasury.address.toLowerCase()}`) &&
        (await getBatch(a7.batch.id)).status === "awaiting_signature",
      `HTTP ${wrong.status} ${wrongMsg}`
    )

    // 24h later: the signing window has closed.
    await db.raw(`UPDATE "spraay_batch" SET "expires_at" = NOW() - interval '1 minute' WHERE "id" = ?`, [a7.batch.id])
    const nonceBefore = await chain.public.getTransactionCount({ address: treasury.address })
    const expired = await call("POST", `/admin/spraay/batches/${a7.batch.id}/sign`, {
      token: admin,
      body: { signed_transaction: await signPrepared(prepared7) },
    })
    const nonceAfter = await chain.public.getTransactionCount({ address: treasury.address })
    check(
      "signing after the window closed is refused with the real reason, nothing broadcast",
      expired.status === 400 && /signing window expired at /.test(expired.json?.message ?? "") && nonceAfter === nonceBefore,
      `HTTP ${expired.status} ${expired.json?.message ?? ""}`
    )

    // Leave nothing stuck: once the pinned nonce is used by another treasury transaction,
    // the expired batch can no longer execute and its payouts go back to the queue.
    await fundTreasury()
    await reconcile()
    const b7 = await getBatch(a7.batch.id)
    const after7 = await payoutModule.listPayouts({ id: p5.map((p) => p.id) })
    check(
      "the expired batch releases its payouts once its nonce is used elsewhere",
      b7.status === "expired" && after7.every((p: any) => p.status === "processing" && p.data?.provider?.batch_id === null),
      `batch=${b7.status} payouts=${JSON.stringify(after7.map((p: any) => [p.status, p.data?.provider?.batch_id]))}`
    )

    notes.push(`gateway requests: ${gatewayRequests.length}`)
  } catch (error) {
    check("unexpected error", false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error))
  } finally {
    save()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    const failedChecks = results.filter((r) => !r.ok)
    logger.info(`SPRAAY E2E: ${results.length - failedChecks.length}/${results.length} checks passed`)
  }
}
