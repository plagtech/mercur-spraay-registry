import { useId, useState, type FormEvent } from "react"

import { Button, Heading, Label, Text, Textarea, toast } from "@medusajs/ui"
import type { RouteHandle } from "@mercurjs/dashboard-sdk"
import { KeyboundForm, RouteDrawer, SectionRow, useRouteModal } from "@mercurjs/dashboard-shared"
import { useTranslation } from "react-i18next"
import { useParams } from "react-router-dom"
import * as zod from "zod"

import { useSignSpraayBatch, useSpraayBatch, type SpraayBatch } from "../../../../lib/spraay/api"
import { formatUsdc, shortHex } from "../../../../lib/spraay/format"

export const handle: RouteHandle = {
  permissions: "spraay.sign:edit",
}

const SIGNED_TRANSACTION = zod.string().trim().regex(/^0x[0-9a-fA-F]+$/)

// One field, so plain state instead of react-hook-form: Mercur 2.4 host apps pin a
// different react-hook-form than @mercurjs/dashboard-shared, and mixing the two
// breaks dashboard-shared's <Form> components.
const SignBatchForm = ({ batch }: { batch: SpraayBatch }) => {
  const { t } = useTranslation()
  const { handleSuccess } = useRouteModal()
  const inputId = useId()

  const [value, setValue] = useState("")
  const [error, setError] = useState<string | null>(null)

  const { mutateAsync, isPending } = useSignSpraayBatch(batch.id)

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault()
    const parsed = SIGNED_TRANSACTION.safeParse(value)
    if (!parsed.success) {
      setError(t("spraay.sign.invalidHex"))
      return
    }
    setError(null)
    await mutateAsync(
      { signed_transaction: parsed.data },
      {
        onSuccess: ({ tx_hash }) => {
          toast.success(t("spraay.sign.successToast", { hash: shortHex(tx_hash) }))
          handleSuccess()
        },
        onError: (e) => setError(e.message),
      }
    ).catch(() => undefined)
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden" data-testid="spraay-sign-form">
      <KeyboundForm onSubmit={handleSubmit} className="flex flex-1 flex-col">
        <RouteDrawer.Body className="flex flex-col gap-y-6">
          <div className="shadow-elevation-card-rest bg-ui-bg-component divide-y rounded-lg">
            <SectionRow title={t("spraay.fields.treasury")} value={shortHex(batch.treasury_address)} />
            <SectionRow title={t("spraay.transaction.to")} value={shortHex(batch.unsigned_tx_to)} />
            <SectionRow title={t("spraay.transaction.nonce")} value={String(batch.unsigned_tx_nonce ?? "-")} />
            <SectionRow title={t("spraay.fields.recipients")} value={String(batch.recipient_count)} />
            <SectionRow title={t("spraay.fields.total")} value={formatUsdc(batch.total_amount)} />
          </div>
          <Text size="small" className="text-ui-fg-subtle">
            {t("spraay.sign.hint")}
          </Text>
          <div className="flex flex-col gap-y-2">
            <Label htmlFor={inputId} size="small" weight="plus">
              {t("spraay.sign.label")}
            </Label>
            <Textarea
              id={inputId}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={8}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              placeholder="0x02f9…"
              aria-invalid={!!error}
              data-testid="spraay-sign-input"
            />
            {error && (
              <Text size="small" className="text-ui-fg-error" data-testid="spraay-sign-error">
                {error}
              </Text>
            )}
          </div>
        </RouteDrawer.Body>
        <RouteDrawer.Footer>
          <div className="flex items-center gap-x-2">
            <RouteDrawer.Close asChild>
              <Button size="small" variant="secondary" data-testid="spraay-sign-cancel">
                {t("actions.cancel")}
              </Button>
            </RouteDrawer.Close>
            <Button size="small" type="submit" isLoading={isPending} data-testid="spraay-sign-submit">
              {t("spraay.sign.submit")}
            </Button>
          </div>
        </RouteDrawer.Footer>
      </KeyboundForm>
    </div>
  )
}

const SpraaySignBatchDrawer = () => {
  const { t } = useTranslation()
  const { batchId } = useParams()
  const { batch, isPending, isError, error } = useSpraayBatch(batchId!)

  if (isError) {
    throw error
  }

  const ready = !isPending && !!batch && batch.status === "awaiting_signature"

  return (
    <RouteDrawer>
      <RouteDrawer.Header>
        <RouteDrawer.Title asChild>
          <Heading>{t("spraay.sign.header")}</Heading>
        </RouteDrawer.Title>
        <RouteDrawer.Description className="sr-only">{t("spraay.sign.description")}</RouteDrawer.Description>
      </RouteDrawer.Header>
      {ready && <SignBatchForm batch={batch} />}
      {!isPending && batch && batch.status !== "awaiting_signature" && (
        <RouteDrawer.Body>
          <Text size="small" className="text-ui-fg-subtle" data-testid="spraay-sign-unavailable">
            {t("spraay.sign.unavailable")}
          </Text>
        </RouteDrawer.Body>
      )}
    </RouteDrawer>
  )
}

export default SpraaySignBatchDrawer
