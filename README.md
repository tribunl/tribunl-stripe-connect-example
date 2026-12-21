# Pay on Complete with Stripe Connect

Your agent said it is done. Is it?

Call Tribunl before your marketplace captures the buyer's payment or
transfers money to the seller. The deliverable is judged inside a
TEE against a checklist locked before the job started. Complete
captures and transfers. Reject cancels the hold. Nothing moves on
error, timeout, unsigned verdict, or pending finality.

The flow is Stripe Connect separate charges and transfers with
manual capture: the buyer's card is authorized on your platform
account at agreement time, and only a final signed complete verdict
captures it and transfers the seller share to their connected
account. Reject cancels the authorization, so there is no charge
and no refund to issue.

## Install

```bash
npm install @tribunl/sdk stripe
```

Credentials come from the environment only. Copy `.env.example` to
`.env` and use test-mode keys. The example refuses live Stripe keys
unless `TRIBUNL_EXAMPLE_ALLOW_LIVE=1` is set deliberately.

## 1. Authorize at agreement time

```js
import { clientsFromEnv, createAgreementHold } from "./src/index.mjs";

const { stripe, client, connectedAccountId } = await clientsFromEnv();

const hold = await createAgreementHold({
  stripe,
  agreementId: "job-100",
  amountMinor: 50000, // $500.00
  connectedAccountId, // seller's acct_...
  checklist: "core-research",
});
// Confirm hold.client_secret with the buyer in your checkout.
// The card is authorized, not charged. Status: requires_capture.
```

## 2. Judge and settle at delivery

```js
import { settleOnComplete } from "./src/index.mjs";

const result = await settleOnComplete({
  stripe,
  client,
  paymentIntentId: hold.id,
  agreementId: "job-100",
  amountMinor: 50000,
  connectedAccountId,
  platformFeeMinor: 5000, // your platform keeps $50, seller gets $450
  checklist: "core-research",
  brief, deliverable, sources,
  jobValueUsd: 500,
});

if (result.state === "released") {
  // Captured, seller transferred. result.receipt is the Release Signal.
} else if (result.state === "pending-finality") {
  // Complete, inside the 48 hour appeal window. Nothing captured.
  // After the deadline, or with a recorded appeal waiver:
  // await result.finalize();
} else if (result.stripeAction === "authorization-canceled") {
  // Reject. Hold released, buyer never charged.
} else {
  // Held. result.receipt.reason says why. The authorization stays
  // in place so judging can be retried before it expires.
}
```

Before capturing, the example re-reads the PaymentIntent and checks
amount, currency, transfer group, agreement, and connected account
against the agreement. Any mismatch holds. Every Stripe call
carries a derived idempotency key (`job-100:authorize`,
`:capture`, `:transfer`, `:cancel`), duplicate settles run once,
and `retryRelease()` after a partial failure runs only the missing
step, and only if a final complete verdict already authorized
release.

## 3. Webhooks reconcile, never release

```js
import { handleStripeWebhook } from "./src/index.mjs";

// Express: use express.raw() on this route so the body is the exact
// bytes Stripe signed. Never pass parsed JSON.
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const result = await handleStripeWebhook({
    stripe,
    rawBody: req.body,
    signature: req.headers["stripe-signature"],
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    onEvent: async (event, summary) => updateOrderState(summary),
  });
  res.status(result.status).json(result);
});
```

Signature verification uses Stripe's `constructEvent` (raw body,
300 second tolerance). Livemode mismatches are rejected, and event
ids are deduped so retries and replays change nothing twice. A
webhook never captures or transfers; only the verdict path does.

## Honest limits

- Stripe and your platform hold the money, never Tribunl. Tribunl
  never holds funds, never signs payments, and takes no percentage
  of the job. The verdict fee is flat: $2 core and retail, $25 B2B.
  Your platform fee, if any, is yours and is set by you.
- A card authorization is a hold, not escrow. Online card
  authorizations typically expire in about 7 days, and Visa
  merchant-initiated authorizations in about 4 days 18 hours. The
  job plus the 48 hour appeal window must fit inside the
  `capture_before` time on the charge, or choose
  `finality: "immediate"` at agreement time, or capture up front
  and refund on reject instead. Only some payment methods support
  manual capture.
- Under separate charges and transfers your platform carries
  Stripe fees, refunds, and chargebacks, automatic payouts can
  interfere with transfers that have no `source_transaction` (this
  example always sets it), and cross-border transfers are limited
  to supported regions. Check the current Connect rules for your
  countries before committing to this design.
- Finality defaults to the 48 hour appeal window. `immediate` is
  explicit opt-in: it releases on complete, and a later appeal can
  change the record, not money already transferred. Transfer
  reversal is a separate platform decision.
- This example is mock-tested. No live payment has been made with
  it yet, and it claims no Stripe listing or endorsement.

## Test

```bash
npm test
```

Mock judge, mock Stripe. No account, no spend, no signing. The test suite has 9 tests in `test/example.test.mjs`.

## License

MIT. See [LICENSE](LICENSE).
