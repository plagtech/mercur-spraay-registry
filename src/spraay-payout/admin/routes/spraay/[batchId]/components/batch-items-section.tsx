import { useMemo } from "react"

import { ArrowPath, PauseSolid } from "@medusajs/icons"
import { Container, StatusBadge, createDataTableColumnHelper, toast, usePrompt } from "@medusajs/ui"
import { DataTable, useQueryParams } from "@mercurjs/dashboard-shared"
import { useTranslation } from "react-i18next"

import {
  useHoldSpraayPayout,
  useReleaseSpraayPayout,
  type SpraayBatch,
  type SpraayBatchItem,
} from "../../../../lib/spraay/api"
import { formatUsdc, shortHex } from "../../../../lib/spraay/format"

const PAGE_SIZE = 20
const PREFIX = "items"

const columnHelper = createDataTableColumnHelper<SpraayBatchItem>()

/** A queued payout can be held when no transaction exists that could still pay it. */
const canHold = (batch: SpraayBatch, item: SpraayBatchItem) =>
  item.payout?.status === "processing" &&
  !item.payout.hold &&
  (item.payout.batch_id === null || (item.payout.batch_id === batch.id && batch.status === "assembling"))

const canRelease = (item: SpraayBatchItem) => item.payout?.status === "on_hold" && !!item.payout.hold

const useRecipientActions = (batch: SpraayBatch) => {
  const { t } = useTranslation()
  const prompt = usePrompt()
  const { mutateAsync: hold } = useHoldSpraayPayout(batch.id)
  const { mutateAsync: release } = useReleaseSpraayPayout(batch.id)

  const holdPayout = async (item: SpraayBatchItem) => {
    const inThisBatch = item.payout?.batch_id === batch.id
    const confirmed = await prompt({
      title: t("spraay.hold.title"),
      description: inThisBatch
        ? t("spraay.hold.descriptionInBatch", { payout: item.payout_id, wallet: item.wallet_address, batch: batch.id })
        : t("spraay.hold.description", { payout: item.payout_id, wallet: item.wallet_address }),
      confirmText: t("spraay.items.holdAction"),
      cancelText: t("actions.cancel"),
    })
    if (!confirmed) return

    await hold(
      { payout_id: item.payout_id, reason: t("spraay.hold.defaultReason", { wallet: item.wallet_address, batch: batch.id }) },
      {
        onSuccess: ({ canceled_batch_id }) =>
          toast.success(
            canceled_batch_id
              ? t("spraay.hold.successCanceledBatch", { batch: canceled_batch_id })
              : t("spraay.hold.successToast")
          ),
        onError: (error) => toast.error(error.message),
      }
    ).catch(() => undefined)
  }

  const releasePayout = async (item: SpraayBatchItem, allowSameWallet: boolean) => {
    const confirmed = await prompt({
      title: t("spraay.release.title"),
      description: allowSameWallet
        ? t("spraay.release.descriptionSameWallet", { payout: item.payout_id, wallet: item.payout?.hold?.wallet_address })
        : t("spraay.release.description", { payout: item.payout_id }),
      confirmText: t("spraay.items.releaseAction"),
      cancelText: t("actions.cancel"),
    })
    if (!confirmed) return

    await release(
      { payout_id: item.payout_id, allow_same_wallet: allowSameWallet || undefined },
      {
        onSuccess: ({ status, wallet_address }) =>
          toast.success(t("spraay.release.successToast", { status, wallet: shortHex(wallet_address) })),
        onError: (error) => toast.error(error.message),
      }
    ).catch(() => undefined)
  }

  return { holdPayout, releasePayout }
}

const useColumns = (batch: SpraayBatch) => {
  const { t } = useTranslation()
  const { holdPayout, releasePayout } = useRecipientActions(batch)

  return useMemo(
    () => [
      columnHelper.accessor("payout_id", {
        header: t("spraay.fields.payout"),
        cell: ({ getValue }) => <span className="font-mono">{shortHex(getValue(), 8)}</span>,
      }),
      columnHelper.accessor("wallet_address", {
        header: t("spraay.fields.wallet"),
        cell: ({ getValue }) => <span className="font-mono">{shortHex(getValue())}</span>,
      }),
      columnHelper.accessor("amount", {
        header: t("spraay.fields.amount"),
        cell: ({ getValue }) => formatUsdc(getValue()),
      }),
      columnHelper.accessor("released_at", {
        header: t("fields.status"),
        cell: ({ getValue, row }) => {
          if (row.original.payout?.hold) {
            return (
              <StatusBadge color="orange" data-testid="spraay-item-held">
                {t("spraay.items.held")}
              </StatusBadge>
            )
          }
          return getValue() ? (
            <StatusBadge color="grey">{t("spraay.items.released")}</StatusBadge>
          ) : (
            <StatusBadge color="blue">{t("spraay.items.inBatch")}</StatusBadge>
          )
        },
      }),
      columnHelper.action({
        actions: ({ row }) => {
          const item = row.original
          if (canHold(batch, item)) {
            return [{ label: t("spraay.items.holdAction"), icon: <PauseSolid />, onClick: () => holdPayout(item) }]
          }
          if (canRelease(item)) {
            return [
              [{ label: t("spraay.items.releaseAction"), icon: <ArrowPath />, onClick: () => releasePayout(item, false) }],
              [{ label: t("spraay.items.releaseSameWalletAction"), icon: <ArrowPath />, onClick: () => releasePayout(item, true) }],
            ]
          }
          return []
        },
      }),
    ],
    [t, batch, holdPayout, releasePayout]
  )
}

export const BatchItemsSection = ({ batch }: { batch: SpraayBatch }) => {
  const { t } = useTranslation()
  const columns = useColumns(batch)
  const { offset } = useQueryParams(["offset"], PREFIX)

  const items = useMemo(
    () => [...batch.items].sort((a, b) => (a.payout_id < b.payout_id ? -1 : 1)),
    [batch.items]
  )
  const start = offset ? Number(offset) : 0
  const page = items.slice(start, start + PAGE_SIZE)

  return (
    <Container className="divide-y px-0 py-0" data-testid="spraay-batch-items-section">
      <DataTable
        data={page}
        columns={columns}
        rowCount={items.length}
        pageSize={PAGE_SIZE}
        prefix={PREFIX}
        getRowId={(row) => row.id}
        rowHref={(row) => `/payouts/${row.payout_id}`}
        heading={t("spraay.items.title")}
        subHeading={t("spraay.items.subtitle")}
        emptyState={{
          empty: { heading: t("spraay.items.empty") },
        }}
      />
    </Container>
  )
}
