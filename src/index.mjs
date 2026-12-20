// Pay on Complete for Stripe Connect marketplaces.
//
// Trigger: call settleOnComplete BEFORE your platform captures the
// buyer's payment or transfers money to the seller. Tribunl judges
// the deliverable against a checklist locked before the job started.
// Final complete captures the authorization and transfers the seller
// share. Reject cancels the authorization and releases the hold.
// Error, timeout, unsigned, and pending-finality move no money.
//
// Flow (separate charges and transfers + manual capture):
//   1. createAgreementHold: PaymentIntent on YOUR platform account
//      with capture_method "manual". The buyer's card is authorized,
//      not charged. transfer_group binds charge and transfer.
//   2. settleOnComplete: judge first. Only a final signed complete
//      captures, then creates a Transfer to the seller's connected
//      account with source_transaction set to the captured charge,
//      so the transfer waits for those funds instead of failing on
//      platform balance.
//   3. Reject cancels the PaymentIntent. No capture, no transfer,
//      no refund needed because nothing was charged.
//
// Honest limits: Stripe and your platform hold the money, never
// Tribunl. Tribunl never holds funds, never signs payments, and
// takes no percentage of the job. A card authorization is a hold,
// not escrow: online card authorizations typically expire in about
// 7 days (Visa merchant-initiated about 4 days 18 hours), so the
// job plus the 48 hour appeal window must fit inside the window on
// the charge's capture_before field, or use finality "immediate"
// chosen at agreement time, or capture up front and refund on
// reject instead. Your platform carries Stripe fees, refunds, and
// chargebacks under Connect separate charges and transfers rules,
// and cross-border transfers are limited to supported regions.
// Webhooks reconcile state only; a webhook never releases money.

import { TribunlClient } from "@tribunl/sdk";

export const WEBHOOK_EVENT_TYPES = new Set([
  "payment_intent.amount_capturable_updated",
  "payment_intent.succeeded",
  "payment_intent.canceled",
  "payment_intent.payment_failed",
  "transfer.created",
  "charge.refunded",
  "charge.dispute.created",
]);

/** In-memory dedupe store. Use your database in production. */
export function createMemoryStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => map.set(key, value),
  };
}

const sharedStore = createMemoryStore();

function requireFields(input, fields) {
  for (const field of fields) {
    if (input[field] === undefined || input[field] === null || input[field] === "") {
      throw new Error(`${field} is required`);
    }
  }
}

function validateMoney({ amountMinor, platformFeeMinor = 0, currency = "usd" }) {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new Error("amountMinor must be a positive integer (minor units, e.g. cents)");
  }
  if (!Number.isInteger(platformFeeMinor) || platformFeeMinor < 0 || platformFeeMinor >= amountMinor) {
    throw new Error("platformFeeMinor must be an integer from 0 to less than amountMinor");
  }
  if (!/^[a-z]{3}$/.test(currency)) throw new Error("currency must be a lowercase ISO code");
}

export function transferGroupFor(agreementId) {
  return `tribunl_${agreementId}`;
}

/**
 * Step 1, at agreement time: authorize the buyer's card on your
 * platform account. Returns the PaymentIntent; confirm it with the
 * buyer (client_secret) or pass paymentMethodId + confirm to
 * authorize server-side. Nothing is charged yet.
 */
export async function createAgreementHold({
  stripe,
  agreementId,
  amountMinor,
  currency = "usd",
  connectedAccountId,
  checklist = "core-research",
  customerId,
  paymentMethodId,
  confirm = false,
}) {
  requireFields({ stripe, agreementId, connectedAccountId }, ["stripe", "agreementId", "connectedAccountId"]);
  validateMoney({ amountMinor, currency });
  if (confirm && !paymentMethodId) throw new Error("paymentMethodId is required when confirm is true");
  return stripe.paymentIntents.create(
    {
      amount: amountMinor,
      currency,
      capture_method: "manual",
      transfer_group: transferGroupFor(agreementId),
      ...(customerId ? { customer: customerId } : {}),
      ...(paymentMethodId ? { payment_method: paymentMethodId } : {}),
      ...(confirm ? { confirm: true } : {}),
      metadata: {
        tribunl_agreement: agreementId,
        tribunl_checklist: checklist,
        tribunl_connected_account: connectedAccountId,
      },
    },
    { idempotencyKey: `${agreementId}:authorize` },
  );
}

async function verifyHoldBinding(stripe, expected) {
  const intent = await stripe.paymentIntents.retrieve(expected.paymentIntentId);
  const problems = [];
  if (intent.amount !== expected.amountMinor) problems.push("amount mismatch");
  if (intent.currency !== expected.currency) problems.push("currency mismatch");
  if (intent.transfer_group !== transferGroupFor(expected.agreementId)) problems.push("transfer_group mismatch");
  if (intent.metadata?.tribunl_agreement !== expected.agreementId) problems.push("agreement metadata mismatch");
  if (intent.metadata?.tribunl_connected_account !== expected.connectedAccountId) {
    problems.push("connected account mismatch");
  }
  if (problems.length) throw new Error(`hold binding check failed: ${problems.join(", ")}`);
  return intent;
}

/**
 * Capture + transfer, exactly once per agreement. Only called from
 * the payOnComplete release callback (final signed complete) or
 * retryRelease after that callback authorized release. Each Stripe
 * call carries a derived idempotency key, and completed steps are
 * recorded so a retry after a partial failure runs only the
 * missing step.
 */
async function captureAndTransfer(stripe, expected, store) {
  const key = `agreement:${expected.agreementId}`;
  const record = store.get(key) ?? {};
  if (record.transferId) return record;
  const intent = await verifyHoldBinding(stripe, expected);
  if (!record.chargeId) {
    if (intent.status !== "requires_capture") {
      throw new Error(`PaymentIntent is ${intent.status}, not requires_capture; holding`);
    }
    const captured = await stripe.paymentIntents.capture(
      expected.paymentIntentId,
      { amount_to_capture: expected.amountMinor },
      { idempotencyKey: `${expected.agreementId}:capture` },
    );
    record.chargeId = captured.latest_charge;
    if (!record.chargeId) throw new Error("capture returned no charge; holding transfer");
    store.set(key, record);
  }
  const transfer = await stripe.transfers.create(
    {
      amount: expected.amountMinor - (expected.platformFeeMinor ?? 0),
      currency: expected.currency,
      destination: expected.connectedAccountId,
      source_transaction: record.chargeId,
      transfer_group: transferGroupFor(expected.agreementId),
      metadata: { tribunl_agreement: expected.agreementId },
    },
    { idempotencyKey: `${expected.agreementId}:transfer` },
  );
  record.transferId = transfer.id;
  store.set(key, record);
  return record;
}

/**
 * Step 2, at delivery: judge, then settle. Complete inside the
 * 48 hour appeal window returns pending-finality and captures
 * nothing; call result.finalize() after the deadline or with a
 * real appeal waiver. Reject cancels the authorization. Any other
 * hold (judge error, unsigned, payment required) leaves the
 * authorization in place so judging can be retried before it
 * expires. Duplicate calls with the same agreementId settle once.
 */
export async function settleOnComplete({
  stripe,
  client,
  apiKey,
  paymentIntentId,
  agreementId,
  amountMinor,
  currency = "usd",
  connectedAccountId,
  platformFeeMinor = 0,
  checklist = "core-research",
  brief,
  deliverable,
  sources,
  jobValueUsd,
  finality = "appeal-window",
  appealWaived = false,
  store = sharedStore,
}) {
  requireFields(
    { stripe, paymentIntentId, agreementId, connectedAccountId, brief, deliverable },
    ["stripe", "paymentIntentId", "agreementId", "connectedAccountId", "brief", "deliverable"],
  );
  validateMoney({ amountMinor, platformFeeMinor, currency });
  const expected = { paymentIntentId, agreementId, amountMinor, currency, connectedAccountId, platformFeeMinor };
  const key = `agreement:${agreementId}`;
  const prior = store.get(key);
  if (prior?.settledResult) return prior.settledResult;
  if (prior?.settling) return prior.settling;

  const settling = (async () => {
    const tribunl = client ?? new TribunlClient({ apiKey });
    const result = await tribunl.payOnComplete({
      checklist,
      brief,
      deliverable,
      sources,
      jobValueUsd,
      finality,
      appealWaived,
      agreementId,
      idempotencyKey: agreementId,
      rail: "stripe-connect",
      railJobId: paymentIntentId,
      seller: connectedAccountId,
      release: async () => {
        const record = store.get(key) ?? {};
        record.releaseAuthorized = true;
        store.set(key, record);
        return captureAndTransfer(stripe, expected, store);
      },
    });

    let stripeAction = "none";
    if (result.state === "released") stripeAction = "captured-and-transferred";
    if (result.state === "pending-finality") stripeAction = "none-pending-finality";
    if (result.state === "held" && result.verdict?.verdict === "reject") {
      try {
        await verifyHoldBinding(stripe, expected);
        await stripe.paymentIntents.cancel(
          paymentIntentId,
          {},
          { idempotencyKey: `${agreementId}:cancel` },
        );
        stripeAction = "authorization-canceled";
      } catch (error) {
        stripeAction = "cancel-failed";
        result.error = [result.error, `cancel failed: ${error.message}`].filter(Boolean).join("; ");
      }
    }

    const wrapped = {
      ...result,
      stripeAction,
      finalize: async (options) => {
        const finalized = await result.finalize(options);
        return {
          ...finalized,
          stripeAction: finalized.state === "released" ? "captured-and-transferred" : stripeAction,
        };
      },
    };
    if (result.state === "released" || stripeAction === "authorization-canceled") {
      const record = store.get(key) ?? {};
      record.settledResult = wrapped;
      store.set(key, record);
    }
    return wrapped;
  })();

  const record = store.get(key) ?? {};
  record.settling = settling;
  store.set(key, record);
  try {
    return await settling;
  } finally {
    const current = store.get(key) ?? {};
    delete current.settling;
    store.set(key, current);
  }
}

/**
 * Retry capture/transfer after release-failed. Fails closed unless
 * the release callback already ran, which only happens on a final
 * signed complete verdict. Never re-judges, never re-charges the
 * verdict fee.
 */
export async function retryRelease({
  stripe,
  paymentIntentId,
  agreementId,
  amountMinor,
  currency = "usd",
  connectedAccountId,
  platformFeeMinor = 0,
  store = sharedStore,
}) {
  requireFields({ stripe, paymentIntentId, agreementId, connectedAccountId }, [
    "stripe",
    "paymentIntentId",
    "agreementId",
    "connectedAccountId",
  ]);
  validateMoney({ amountMinor, platformFeeMinor, currency });
  const record = store.get(`agreement:${agreementId}`);
  if (!record?.releaseAuthorized) {
    throw new Error("release was never authorized by a final complete verdict; holding");
  }
  return captureAndTransfer(
    stripe,
    { paymentIntentId, agreementId, amountMinor, currency, connectedAccountId, platformFeeMinor },
    store,
  );
}

/**
 * Webhook endpoint helper. Verifies the Stripe-Signature header
 * against the RAW request body (never parsed JSON) with the
 * endpoint secret, rejects livemode mismatches, and dedupes by
 * event id so Stripe retries and replays change nothing twice.
 * Returns a plain result your framework can turn into a response.
 * A webhook never captures or transfers; it only reconciles state.
 */
export async function handleStripeWebhook({
  stripe,
  rawBody,
  signature,
  webhookSecret,
  expectedLivemode = false,
  store = sharedStore,
  onEvent,
}) {
  requireFields({ stripe, rawBody, signature, webhookSecret }, ["stripe", "rawBody", "signature", "webhookSecret"]);
  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (error) {
    return { ok: false, status: 400, reason: `signature verification failed: ${error.message}` };
  }
  if (Boolean(event.livemode) !== expectedLivemode) {
    return { ok: false, status: 400, reason: "livemode mismatch" };
  }
  const key = `webhook:${event.id}`;
  if (store.get(key)) return { ok: true, status: 200, duplicate: true, type: event.type };
  store.set(key, { receivedAt: new Date().toISOString() });
  const object = event.data?.object ?? {};
  const summary = {
    ok: true,
    status: 200,
    duplicate: false,
    type: event.type,
    known: WEBHOOK_EVENT_TYPES.has(event.type),
    objectId: object.id ?? null,
    agreementId: object.metadata?.tribunl_agreement ?? null,
  };
  if (summary.known && onEvent) await onEvent(event, summary);
  return summary;
}

/**
 * Build clients from environment only. Refuses live Stripe keys
 * unless TRIBUNL_EXAMPLE_ALLOW_LIVE=1 is set deliberately, so the
 * example cannot spend real money by accident.
 */
export async function clientsFromEnv(env = process.env, StripeCtor) {
  const secretKey = env.STRIPE_SECRET_KEY;
  if (!secretKey) throw new Error("STRIPE_SECRET_KEY is required (test key for this example)");
  if (!secretKey.startsWith("sk_test_") && env.TRIBUNL_EXAMPLE_ALLOW_LIVE !== "1") {
    throw new Error("refusing non-test Stripe key; set TRIBUNL_EXAMPLE_ALLOW_LIVE=1 to override deliberately");
  }
  if (!env.TRIBUNL_API_KEY) throw new Error("TRIBUNL_API_KEY is required");
  const Stripe = StripeCtor ?? (await import("stripe")).default;
  return {
    stripe: new Stripe(secretKey),
    client: new TribunlClient({ apiKey: env.TRIBUNL_API_KEY }),
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? null,
    connectedAccountId: env.STRIPE_CONNECTED_ACCOUNT_ID ?? null,
  };
}
