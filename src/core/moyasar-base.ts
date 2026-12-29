/**
 * Moyasar Payment Provider Base Class
 * 
 * Abstract base class that implements the AbstractPaymentProvider interface
 * for Moyasar payment gateway integration with Medusa.
 * 
 * Follows the Stripe implementation pattern for consistency.
 */

import { AbstractPaymentProvider, MedusaError, PaymentSessionStatus, PaymentActions } from "@medusajs/framework/utils"
import type {
  PaymentSessionDTO,
  ProviderWebhookPayload,
  WebhookActionResult,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
} from "@medusajs/framework/types"
import axios, { AxiosInstance, AxiosError } from "axios"
import {
  convertToSmallestUnit,
  convertFromSmallestUnit,
} from "../utils/currency-converter"
import type {
  MoyasarOptions,
  MoyasarPayment,
  MoyasarPaymentStatus,
  MoyasarWebhookPayload,
  MoyasarErrorResponse,
  HandledErrorType,
} from "../types"

/**
 * Abstract base class for Moyasar payment providers
 * Subclasses must implement getSourceType() and getPaymentOptions()
 */
abstract class MoyasarBase<
  TOptions extends MoyasarOptions = MoyasarOptions
> extends AbstractPaymentProvider<TOptions> {
  static identifier = "moyasar-base"

  protected readonly options_: TOptions
  protected readonly moyasarClient_: AxiosInstance

  /**
   * Validate provider options
   */
  static validateOptions(options: MoyasarOptions): void {
    if (!options.apiKey) {
      throw new Error(
        "Required option `apiKey` is missing in Moyasar payment provider configuration"
      )
    }
  }

  protected constructor(
    cradle: Record<string, unknown>,
    options: TOptions
  ) {
    // @ts-ignore
    super(...arguments)

    this.options_ = options

    // Validate required options
    MoyasarBase.validateOptions(options)

    // Initialize Axios client with Moyasar API configuration
    this.moyasarClient_ = axios.create({
      baseURL: "https://api.moyasar.com/v1",
      auth: {
        username: options.apiKey,
        password: "", // Moyasar uses empty password
      },
      headers: {
        "Content-Type": "application/json",
      },
      timeout: 30000, // 30 second timeout
    })
  }

  /**
   * Get the payment source type for this provider
   * Can be overridden by subclasses for default behavior
   */
  get sourceType(): string {
    return "creditcard" // Default to credit card
  }

  /**
   * Get payment-specific options for a given source type
   * @param sourceType - The payment method type (creditcard, applepay, stcpay, samsungpay)
   */
  /**
   * Get provider options
   */
  get options(): TOptions {
    return this.options_
  }

  /**
   * Build error with contextual information
   */
  protected buildError(message: string, error: any): Error {
    const moyasarError = error.response?.data as MoyasarErrorResponse | undefined
    
    let fullMessage = message
    if (moyasarError) {
      fullMessage += `: ${moyasarError.message}`
      if (moyasarError.errors) {
        const errorDetails = Object.entries(moyasarError.errors)
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`)
          .join("; ")
        fullMessage += ` - ${errorDetails}`
      }
    } else if (error.message) {
      fullMessage += `: ${error.message}`
    }

    return new Error(fullMessage)
  }

  /**
   * Handle Moyasar-specific errors for retry logic
   */
  protected handleMoyasarError(error: any): HandledErrorType {
    if (!axios.isAxiosError(error)) {
      return { retry: false }
    }

    const axiosError = error as AxiosError<MoyasarErrorResponse>
    const errorType = axiosError.response?.data?.type

    switch (errorType) {
      case "invalid_request":
      case "authentication_error":
        // Client/auth errors - don't retry
        return { retry: false }
      
      case "api_error":
        // Server error - retry
        return { retry: true }
      
      default:
        // Network errors - retry
        return !axiosError.response ? { retry: true } : { retry: false }
    }
  }

  /**
   * Execute API call with exponential backoff retry logic
   */
  protected async executeWithRetry<T>(
    apiCall: () => Promise<T>,
    maxRetries: number = this.options_.retryAttempts || 3,
    baseDelay: number = 1000,
    currentAttempt: number = 1
  ): Promise<T> {
    try {
      return await apiCall()
    } catch (error) {
      const handledError = this.handleMoyasarError(error)

      if (handledError.retry && currentAttempt <= maxRetries) {
        // Exponential backoff with jitter
        const delay = baseDelay * Math.pow(2, currentAttempt - 1) * (0.5 + Math.random() * 0.5)
        await new Promise((resolve) => setTimeout(resolve, delay))
        
        return this.executeWithRetry(apiCall, maxRetries, baseDelay, currentAttempt + 1)
      }

      // Retries exhausted or shouldn't retry
      throw this.buildError(
        "An error occurred in Moyasar payment operation",
        error
      )
    }
  }

  /**
   * Map Moyasar payment status to Medusa payment session status
   */
  protected getStatus(payment: MoyasarPayment): {
    status: PaymentSessionStatus
    data: Record<string, unknown>
  } {
    const statusMap: Record<MoyasarPaymentStatus, PaymentSessionStatus> = {
      initiated: PaymentSessionStatus.PENDING,
      paid: PaymentSessionStatus.CAPTURED,
      authorized: PaymentSessionStatus.AUTHORIZED,
      captured: PaymentSessionStatus.CAPTURED,
      failed: PaymentSessionStatus.ERROR,
      voided: PaymentSessionStatus.CANCELED,
      refunded: PaymentSessionStatus.ERROR,
      verified: PaymentSessionStatus.ERROR, // Token verification does not move funds
    }

    return {
      status: statusMap[payment.status] || PaymentSessionStatus.PENDING,
      data: payment as unknown as Record<string, unknown>,
    }
  }

  async initiatePayment({
    currency_code,
    amount,
    data,
  }: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const sessionId = data?.session_id
    if (typeof sessionId !== "string" || !sessionId) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Missing Medusa payment session ID")
    }

    const units = convertToSmallestUnit(amount, currency_code)
    return {
      id: "",
      status: PaymentSessionStatus.PENDING,
      data: {
        // Medusa merges storefront input with this result.
        id: null,
        payment_id: null,
        session_id: sessionId,
        provider_id: "moyasar",
        amount: units,
        currency: currency_code.toUpperCase(),
        amount_original: amount,
        amount_original_unit: units,
      },
    }
  }

  private paymentId(data: Record<string, unknown>, previous?: string): string | undefined {
    const id = data.payment_id ?? data.id
    if (typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id) &&
        (data.id == null || data.id === id || data.id === previous)) {
      return id
    }
  }

  private async storedSession(sessionId: unknown): Promise<PaymentSessionDTO | undefined> {
    if (typeof sessionId !== "string" || !sessionId) {
      return
    }
    const sessions = this.container.paymentSessionService as {
      list(filter: { id: string }): Promise<PaymentSessionDTO[]>
    }
    const [session] = await sessions.list({ id: sessionId })
    if (!session || session.id !== sessionId || !/^pp_moyasar(?:_|$)/.test(session.provider_id)) {
      return
    }

    const { data } = session
    if (data.session_id !== sessionId ||
        data.amount_original_unit !== convertToSmallestUnit(session.amount, session.currency_code) ||
        data.currency !== session.currency_code.toUpperCase() ||
        ((data.id != null || data.payment_id != null) && !this.paymentId(data))) {
      return
    }
    return session
  }

  private matchesSession(payment: MoyasarPayment, data: Record<string, unknown>): boolean {
    return payment.id === this.paymentId(data) &&
      payment.metadata?.session_id === data.session_id &&
      Number.isSafeInteger(payment.amount) && payment.amount > 0 &&
      payment.amount === data.amount_original_unit &&
      typeof payment.currency === "string" && payment.currency === data.currency &&
      payment.refunded === 0 &&
      (payment.status !== "captured" || payment.captured === payment.amount)
  }

  private async usedByAnotherSession(id: string, sessionId: string): Promise<boolean> {
    // Medusa persists the gateway ID in Payment.data.id, including after capture and refund.
    const payments = this.container.paymentService as {
      list(filters: Record<string, unknown>, config: Record<string, unknown>): Promise<unknown[]>
    }
    const matches = await payments.list(
      { data: { id }, payment_session: { $ne: sessionId } },
      { select: ["id"], take: 1, withDeleted: true }
    )
    return matches.length > 0
  }

  private async fetchPayment(id: string): Promise<MoyasarPayment> {
    return this.executeWithRetry(() =>
      this.moyasarClient_.get<MoyasarPayment>(`/payments/${id}`).then(res => res.data)
    )
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const sessionId = input.context?.idempotency_key
    const data = input.data
    if (!sessionId || sessionId !== data?.session_id) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Incorrect Medusa payment session")
    }
    const session = await this.storedSession(sessionId)
    if (!session || this.paymentId(data) !== this.paymentId(session.data) ||
        data.amount_original_unit !== session.data.amount_original_unit ||
        data.currency !== session.data.currency) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Stale Medusa payment session")
    }
    return this.getPaymentStatus({ data: session.data })
  }

  async getPaymentStatus({ data }: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const id = data && this.paymentId(data)
    if (!id || typeof data?.session_id !== "string" || !data.session_id) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid Moyasar payment reference")
    }

    const payment = await this.fetchPayment(id)
    if (!this.matchesSession(payment, data) || await this.usedByAnotherSession(id, data.session_id)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Moyasar payment does not match the payment session")
    }

    const { source } = payment
    const transactionUrl = source && "transaction_url" in source ? source.transaction_url : undefined
    return {
      status: this.getStatus(payment).status,
      data: {
        id,
        payment_id: id,
        session_id: data.session_id,
        provider_id: "moyasar",
        amount: payment.amount,
        amount_original: data.amount_original,
        amount_original_unit: data.amount_original_unit,
        currency: payment.currency,
        status: payment.status,
        created_at: payment.created_at,
        method_type: source?.type,
        transaction_url: transactionUrl,
        source: source && {
          type: source.type,
          company: "company" in source ? source.company : undefined,
          transaction_url: transactionUrl,
        },
      },
    }
  }

  /**
   * Cancel a payment (void)
   * 
   * Note: Can only void payments that are "authorized" but not yet "captured".
   * Already captured/paid payments cannot be voided - they must be refunded instead.
   */
  async cancelPayment({
    data,
    context,
  }: CancelPaymentInput): Promise<CancelPaymentOutput> {
    try {
      let paymentId = data?.id as string | undefined
      
      if (!paymentId) {
        paymentId = data?.payment_id as string | undefined
      }

      if (!paymentId) {
        return { data: data as Record<string, unknown> }
      }

      // Check current payment status first - can only void authorized payments
      const payment = await this.moyasarClient_.get<MoyasarPayment>(
        `/payments/${paymentId}`
      ).then(res => res.data)

      // If already captured/paid, we cannot void - payment is complete
      // Return success since the payment is already done
      if (payment.status === "captured" || payment.status === "paid") {
        console.log(`[Moyasar] Payment ${paymentId} already ${payment.status}, skipping void`)
        return { data: payment as unknown as Record<string, unknown> }
      }

      // If already voided, return success
      if (payment.status === "voided") {
        return { data: payment as unknown as Record<string, unknown> }
      }

      // Only void if authorized (not yet captured)
      const res = await this.executeWithRetry(() =>
        this.moyasarClient_.post<MoyasarPayment>(
          `/payments/${paymentId}/void`,
          {},
          {
            headers: context?.idempotency_key 
              ? { "Idempotency-Key": context.idempotency_key } 
              : {},
          }
        ).then(res => res.data)
      )
      
      return { data: res as unknown as Record<string, unknown> }
    } catch (error: any) {
      const handledError = this.handleMoyasarError(error)
      
      if (!handledError.retry) {
        let checkId = data?.id as string | undefined
        if (!checkId) {
          checkId = data?.payment_id as string | undefined
        }
        
        if (checkId) {
          try {
            const payment = await this.moyasarClient_.get<MoyasarPayment>(
              `/payments/${checkId}`
            ).then(res => res.data)
            
            if (payment.status === "voided") {
              return { data: payment as unknown as Record<string, unknown> }
            }
          } catch {
            // Ignore lookup error
          }
        }
      }

      throw this.buildError("An error occurred in cancelPayment", error)
    }
  }

  /**
   * Delete a payment (alias for cancelPayment)
   */
  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return await this.cancelPayment(input)
  }

  /**
   * Capture an authorized payment
   */
  async capturePayment({
    data,
    context,
  }: CapturePaymentInput): Promise<CapturePaymentOutput> {
    let paymentId = data?.id as string | undefined
    
    if (!paymentId) {
      paymentId = data?.payment_id as string | undefined
    }

    try {
      const payment = await this.executeWithRetry(() =>
        this.moyasarClient_.post<MoyasarPayment>(
          `/payments/${paymentId}/capture`,
          {},
          {
            headers: context?.idempotency_key 
              ? { "Idempotency-Key": context.idempotency_key } 
              : {},
          }
        ).then(res => res.data)
      )
      
      return { data: payment as unknown as Record<string, unknown> }
    } catch (error: any) {
      const handledError = this.handleMoyasarError(error)
      
      if (!handledError.retry && paymentId) {
        try {
          const payment = await this.moyasarClient_.get<MoyasarPayment>(
            `/payments/${paymentId}`
          ).then(res => res.data)
          
          if (payment.status === "captured" || payment.status === "paid") {
            return { data: payment as unknown as Record<string, unknown> }
          }
        } catch {
          // Ignore lookup error
        }
      }

      throw this.buildError("An error occurred in capturePayment", error)
    }
  }

  /**
   * Refund a payment
   */
  async refundPayment({
    data,
    amount,
    context,
  }: RefundPaymentInput): Promise<RefundPaymentOutput> {
    let paymentId = data?.id as string | undefined
    
    if (!paymentId) {
      paymentId = data?.payment_id as string | undefined
    }
    
    const currency = (data as any)?.currency as string

    const refundData = amount
      ? { amount: convertToSmallestUnit(amount, currency) }
      : {}

    try {
      const payment = await this.executeWithRetry(() =>
        this.moyasarClient_.post<MoyasarPayment>(
          `/payments/${paymentId}/refund`,
          refundData,
          {
            headers: context?.idempotency_key 
              ? { "Idempotency-Key": context.idempotency_key } 
              : {},
          }
        ).then(res => res.data)
      )
      
      return { data: payment as unknown as Record<string, unknown> }
    } catch (error: any) {
      const handledError = this.handleMoyasarError(error)
      
      if (!handledError.retry && paymentId) {
        try {
          const payment = await this.moyasarClient_.get<MoyasarPayment>(
            `/payments/${paymentId}`
          ).then(res => res.data)
          
          if (payment.status === "refunded") {
            return { data: payment as unknown as Record<string, unknown> }
          }
        } catch {
          // Ignore lookup error
        }
      }

      throw this.buildError("An error occurred in refundPayment", error)
    }
  }

  /**
   * Retrieve payment details
   */
  async retrievePayment({
    data,
  }: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const id = (data?.payment_id || data?.id) as string

    if (!id) {
      return { data: {} }
    }

    const payment = await this.moyasarClient_.get<MoyasarPayment>(
      `/payments/${id}`
    ).then(res => res.data)

    return { data: payment as unknown as Record<string, unknown> }
  }

  async updatePayment({ data = {}, amount, currency_code }: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    // Rebuild terms from Medusa. Never PATCH shopper-supplied metadata onto a payment.
    const session = await this.initiatePayment({ data, amount, currency_code })
    const stored = await this.storedSession(data.session_id)
    if (!stored) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid Medusa payment session")
    }
    const previous = this.paymentId(stored.data)
    if (!previous && data.payment_id == null && data.id == null) {
      return { data: session.data }
    }
    const id = this.paymentId(data, previous)
    if (!id) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "Invalid Moyasar payment reference")
    }

    const retry = previous !== undefined && previous !== id
    if (retry) {
      const prior = await this.fetchPayment(previous)
      if (stored.authorized_at || prior.status !== "failed" || !this.matchesSession(prior, stored.data)) {
        throw new MedusaError(MedusaError.Types.INVALID_DATA, "Cannot replace this Moyasar payment")
      }
    }

    const result = await this.getPaymentStatus({ data: { ...session.data, payment_id: id } })
    // A previous authorization error leaves the session ineligible for cart completion.
    return { data: result.data, status: retry ? PaymentSessionStatus.PENDING : undefined }
  }

  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    const event = payload.data as unknown as MoyasarWebhookPayload
    if (!this.options_.webhookSecret || event.secret_token !== this.options_.webhookSecret) {
      return { action: PaymentActions.FAILED }
    }

    const ignored = { action: PaymentActions.NOT_SUPPORTED }
    const payment = event.data
    const sessionId = payment?.metadata?.session_id
    if (typeof sessionId !== "string" || !sessionId ||
        event.type !== `payment_${payment.status}`) {
      return ignored
    }

    const actions: Partial<Record<MoyasarPaymentStatus, PaymentActions>> = {
      paid: PaymentActions.SUCCESSFUL,
      captured: PaymentActions.SUCCESSFUL,
      authorized: PaymentActions.AUTHORIZED,
      failed: PaymentActions.FAILED,
      voided: PaymentActions.CANCELED,
    }
    const action = actions[payment.status]
    if (!action || typeof action !== "string") {
      return ignored
    }

    // Webhook metadata is a lookup hint. Only act on a payment already bound by Medusa.
    const session = await this.storedSession(sessionId)
    if (!session || !payment.id || !this.matchesSession(payment, session.data)) {
      return ignored
    }

    const live = await this.fetchPayment(payment.id)
    if (live.status !== payment.status || !this.matchesSession(live, session.data) ||
        await this.usedByAnotherSession(payment.id, sessionId)) {
      return ignored
    }
    return {
      action,
      data: {
        session_id: sessionId,
        amount: convertFromSmallestUnit(live.amount, live.currency),
      },
    }
  }
}

export { MoyasarBase }
