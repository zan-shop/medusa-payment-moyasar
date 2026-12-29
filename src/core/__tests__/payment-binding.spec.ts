import axios from "axios"
import { PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils"
import { MoyasarProviderService } from "../../services"

jest.mock("axios")

const id = "760878ec-d1d3-5f72-9056-191683f55872"
const session_id = "payses_first"
const terms = { amount: 25, currency_code: "sar" }
const payment = {
  id, status: "paid", amount: 2500, currency: "SAR", refunded: 0, captured: 0,
  metadata: { session_id },
}
const get = jest.fn()
const patch = jest.fn()
const list = jest.fn()
const payments = jest.fn()
const context = { idempotency_key: session_id }
const webhook = (type = "payment_paid", data = payment) => ({
  data: { type, secret_token: "secret", data }, headers: {}, rawData: "",
})

let provider: MoyasarProviderService
let data: Record<string, unknown>

beforeEach(async () => {
  jest.resetAllMocks()
  get.mockResolvedValue({ data: payment })
  patch.mockResolvedValue({ data: payment })
  jest.mocked(axios.create).mockReturnValue({ get, patch } as unknown as ReturnType<typeof axios.create>)
  payments.mockResolvedValue([])
  provider = new MoyasarProviderService({
    paymentSessionService: { list }, paymentService: { list: payments },
  }, {
    apiKey: "test", webhookSecret: "secret",
  })
  const session = await provider.initiatePayment({ ...terms, data: { session_id } })
  data = { ...session.data, payment_id: id }
  list.mockResolvedValue([{ id: session_id, ...terms, data, provider_id: "pp_moyasar_moyasar" }])
})

it.each([
  { amount: 100 }, { currency: "USD" }, { metadata: {} },
  { metadata: { session_id: "payses_other" } }, { id: "another" },
  { refunded: 100 }, { status: "captured", captured: 100 },
])("rejects a mismatched payment %j at update and authorization", async mismatch => {
  get.mockResolvedValue({ data: { ...payment, ...mismatch } })
  await expect(provider.authorizePayment({ data, context })).rejects.toThrow()
  await expect(provider.updatePayment({ ...terms, data })).rejects.toThrow()
})

it("preserves the session across update and retry without rewriting payment metadata", async () => {
  const update = await provider.updatePayment({
    ...terms, data: { ...data, metadata: { session_id: "other" } },
  })
  expect(patch).not.toHaveBeenCalled()
  expect(update.data).toMatchObject({ amount_original_unit: 2500, session_id, payment_id: id })
  const result = await provider.authorizePayment({ data: update.data, context })
  expect(result.status).toBe(PaymentSessionStatus.CAPTURED)
  await expect(provider.getPaymentStatus({ data: result.data })).resolves.toMatchObject({
    status: PaymentSessionStatus.CAPTURED,
  })
  await expect(provider.authorizePayment({
    data: update.data, context: { idempotency_key: "payses_other" },
  })).rejects.toThrow()
})

it("rejects another session at the same price and stale totals", async () => {
  const other = await provider.initiatePayment({ ...terms, data: { session_id: "payses_other" } })
  await expect(provider.authorizePayment({
    data: { ...other.data, payment_id: id }, context: { idempotency_key: "payses_other" },
  })).rejects.toThrow()
  await expect(provider.updatePayment({ ...terms, amount: 26, data })).rejects.toThrow()
})

it("clears untrusted initial IDs and rejects conflicting or malformed references", async () => {
  const session = await provider.initiatePayment({ ...terms, data: { session_id, id, payment_id: id } })
  expect({ id, payment_id: id, ...session.data }).toMatchObject({ id: null, payment_id: null })
  for (const invalid of [{ id: "other" }, { payment_id: "../other" }, { session_id: undefined }]) {
    await expect(provider.getPaymentStatus({ data: { ...data, ...invalid } })).rejects.toThrow()
  }
  expect(get).not.toHaveBeenCalled()
})

it.each([
  ["authorized", PaymentSessionStatus.AUTHORIZED],
  ["captured", PaymentSessionStatus.CAPTURED],
  ["verified", PaymentSessionStatus.ERROR],
  ["refunded", PaymentSessionStatus.ERROR],
  ["initiated", PaymentSessionStatus.PENDING],
])("maps %s after checking the binding", async (status, expected) => {
  get.mockResolvedValue({ data: { ...payment, status, captured: status === "captured" ? 2500 : 0 } })
  await expect(provider.getPaymentStatus({ data })).resolves.toMatchObject({ status: expected })
})

it.each(["paid", "authorized", "captured"])("checks %s webhooks against stored and live data", async status => {
  const live = { ...payment, status, captured: status === "captured" ? 2500 : 0 }
  get.mockResolvedValue({ data: live })
  const event = webhook("payment_" + status, live)
  await expect(provider.getWebhookActionAndData(event)).resolves.toEqual({
    action: status === "authorized" ? PaymentActions.AUTHORIZED : PaymentActions.SUCCESSFUL,
    data: { session_id, amount: 25 },
  })
  get.mockResolvedValue({ data: { ...live, amount: 100 } })
  await expect(provider.getWebhookActionAndData(event)).resolves.toEqual({ action: PaymentActions.NOT_SUPPORTED })
})

it("ignores unbound, stale, and unauthenticated webhook events", async () => {
  const ignored = { action: PaymentActions.NOT_SUPPORTED }
  for (const event of [webhook("payment_verified"), webhook("payment_authorized"),
    webhook("payment_paid", { ...payment, amount: 1 }), webhook("payment_paid", { ...payment, id: "other" })]) {
    await expect(provider.getWebhookActionAndData(event)).resolves.toEqual(ignored)
  }
  list.mockResolvedValue([])
  await expect(provider.getWebhookActionAndData(webhook())).resolves.toEqual(ignored)
  const unsigned = new MoyasarProviderService({}, { apiKey: "test" })
  await expect(unsigned.getWebhookActionAndData(webhook())).resolves.toEqual({ action: PaymentActions.FAILED })
  const event = webhook()
  event.data.secret_token = "invalid"
  await expect(provider.getWebhookActionAndData(event)).resolves.toEqual({ action: PaymentActions.FAILED })
})

it("rejects a payment persisted for another session even if its metadata now matches", async () => {
  payments.mockResolvedValue([{ id: "pay_previous" }])
  await expect(provider.authorizePayment({ data, context })).rejects.toThrow()
  expect(payments).toHaveBeenCalledWith(
    { data: { id }, payment_session: { $ne: session_id } },
    { select: ["id"], take: 1, withDeleted: true }
  )
  await expect(provider.getWebhookActionAndData(webhook())).resolves.toEqual({
    action: PaymentActions.NOT_SUPPORTED,
  })
})

it("validates the stored session even when the webhook agrees with the gateway", async () => {
  for (const mismatch of [{ amount: 99 }, { currency_code: "usd" }, { provider_id: "pp_other" },
    { data: { ...data, payment_id: null } }]) {
    list.mockResolvedValue([{ id: session_id, ...terms, data, provider_id: "pp_moyasar_moyasar", ...mismatch }])
    await expect(provider.getWebhookActionAndData(webhook())).resolves.toEqual({
      action: PaymentActions.NOT_SUPPORTED,
    })
  }
  expect(get).not.toHaveBeenCalled()
})

it("refreshes unbound session terms and supports matching legacy IDs", async () => {
  list.mockResolvedValueOnce([{
    id: session_id, ...terms, data: { ...data, payment_id: null }, provider_id: "pp_moyasar_moyasar",
  }])
  const update = await provider.updatePayment({ amount: 2, currency_code: "kwd", data: { session_id } })
  expect(update.data).toMatchObject({ amount_original_unit: 2000, currency: "KWD", session_id })
  await expect(provider.getPaymentStatus({ data: { ...data, payment_id: null, id } }))
    .resolves.toMatchObject({ status: PaymentSessionStatus.CAPTURED })
})

const retryId = "c52aa693-42d2-479a-9c90-9afb36d3f312"

it("rechecks a failed attempt before binding the replacement and ignores the old event", async () => {
  const failed = { ...payment, status: "failed" }
  get.mockResolvedValue({ data: failed })
  const first = await provider.updatePayment({ ...terms, data })
  list.mockResolvedValue([{ id: session_id, ...terms, data: first.data, provider_id: "pp_moyasar_moyasar" }])
  get.mockClear().mockResolvedValueOnce({ data: failed }).mockResolvedValue({ data: { ...payment, id: retryId } })
  const retry = await provider.updatePayment({ ...terms, data: { ...first.data, payment_id: retryId } })
  expect(get.mock.calls).toEqual([[`/payments/${id}`], [`/payments/${retryId}`]])
  expect(retry.status).toBe(PaymentSessionStatus.PENDING)
  expect(retry.data).toMatchObject({ id: retryId, payment_id: retryId })
  list.mockResolvedValue([{ id: session_id, ...terms, data: retry.data, provider_id: "pp_moyasar_moyasar" }])
  await expect(provider.getWebhookActionAndData(webhook("payment_failed", failed)))
    .resolves.toEqual({ action: PaymentActions.NOT_SUPPORTED })
  await expect(provider.authorizePayment({ data: retry.data, context }))
    .resolves.toMatchObject({ status: PaymentSessionStatus.CAPTURED })
})

it.each(["paid", "authorized", "captured", "initiated", "voided"])(
  "does not replace a payment with status %s even if the cached status says failed", async status => {
    get.mockResolvedValueOnce({ data: { ...payment, status } })
    await expect(provider.updatePayment({
      ...terms, data: { ...data, id, status: "failed", payment_id: retryId },
    })).rejects.toThrow()
    expect(get.mock.calls).toEqual([[`/payments/${id}`]])
  }
)

it("checks replacement terms and rejects a different payment even if both input IDs change", async () => {
  get.mockResolvedValueOnce({ data: { ...payment, status: "failed" } })
    .mockResolvedValueOnce({ data: { ...payment, id: retryId, amount: 100 } })
  await expect(provider.updatePayment({ ...terms, data: { ...data, id, payment_id: retryId } })).rejects.toThrow()
  get.mockResolvedValue({ data: payment })
  await expect(provider.updatePayment({ ...terms, data: { ...data, id: retryId, payment_id: retryId } })).rejects.toThrow()
  expect(get).toHaveBeenLastCalledWith(`/payments/${id}`)
})

it.each([{ amount: 30 }, { currency_code: "usd" }, { data: { payment_id: retryId } }])(
  "rejects a stale session at authorization %j", async mismatch => {
    list.mockResolvedValue([{ id: session_id, ...terms, data, provider_id: "pp_moyasar_moyasar", ...mismatch }])
    await expect(provider.authorizePayment({ data, context })).rejects.toThrow()
    expect(get).not.toHaveBeenCalled()
  }
)

it("rejects conflicting stored references in webhooks and authorization", async () => {
  list.mockResolvedValue([{
    id: session_id, ...terms, data: { ...data, id: retryId }, provider_id: "pp_moyasar_moyasar",
  }])
  await expect(provider.getWebhookActionAndData(webhook())).resolves.toEqual({ action: PaymentActions.NOT_SUPPORTED })
  await expect(provider.authorizePayment({ data, context })).rejects.toThrow()
  expect(get).not.toHaveBeenCalled()
})

it("preserves the redirect and method without exposing cardholder details or tokens", async () => {
  const created_at = "2026-01-01T10:00:00Z"
  const transaction_url = "https://example.com/3ds"
  const source = { type: "creditcard", company: "visa", transaction_url }
  get.mockResolvedValue({ data: {
    ...payment, status: "initiated", created_at,
    source: { ...source, name: "Customer", number: "masked", token: "private" },
  } })
  const update = await provider.updatePayment({ ...terms, data })
  expect(update.data).toMatchObject({ method_type: "creditcard", created_at, transaction_url })
  expect(update.data?.source).toEqual(source)
  const pending = await provider.authorizePayment({ data: update.data, context })
  expect(pending.status).toBe(PaymentSessionStatus.PENDING)
  expect(pending.data?.source).toEqual(source)
})
