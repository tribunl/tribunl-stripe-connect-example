import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { TribunlClient } from "@tribunl/sdk";
import {
  clientsFromEnv,
  createAgreementHold,
  createMemoryStore,
  handleStripeWebhook,
  retryRelease,
  settleOnComplete,
} from "../src/index.mjs";

const AGREEMENT = "job-100";
const ACCOUNT = "acct_seller123";
const AMOUNT = 50000; // $500.00

function mockBridge(verdict = "complete", judgedHoursAgo = 49) {
  return async (_url, init) => {
    const reply = (json) => ({ status: 200, text: async () => JSON.stringify(json) });
    if ((init?.method ?? "GET") === "POST") return reply({ result: { task: { id: "task-1" } } });
    return reply({
      id: "task-1",
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [
        { name: "tribunl-verdict-text", parts: [{ text: `${verdict}: summary` }] },
        { name: "tribunl-verdict-data", parts: [{ data: {
          verdict,
          leaf: "0x" + "ab".repeat(32),
          rubricVersion: "core@1.0.0",
          receiptUrl: "https://thetribunl.com/verdicts/task-1",
          tvfSigner: "0x2e00640fb3a1bef2a12dbe6c77a995178c782f43",
          evidenceBundle: {
            jobId: 9000000012, verdict,
            evidenceHash: "0x" + "11".repeat(32),
            evaluator: "0xEE06d152480b1D5A99047E803018F0B4B8ccd1d1",
            judgedAt: new Date(Date.now() - judgedHoursAgo * 3600 * 1000).toISOString(),
            checks: [{ id: "claims-cited", result: "pass", detail: "ok" }],
          },
        } }] },
      ],
    });
  };
}

function mockStripe(overrides = {}) {
  const calls = [];
  const intent = {
    id: "pi_123",
    amount: AMOUNT,
    currency: "usd",
    status: "requires_capture",
    transfer_group: `tribunl_${AGREEMENT}`,
    metadata: { tribunl_agreement: AGREEMENT, tribunl_connected_account: ACCOUNT },
    latest_charge: "ch_123",
    ...overrides.intent,
  };
  const stripe = {
    calls,
    paymentIntents: {
      create: async (params, options) => {
        calls.push({ method: "paymentIntents.create", params, options });
        return { ...intent, client_secret: "pi_123_secret" };
      },
      retrieve: async (id) => {
        calls.push({ method: "paymentIntents.retrieve", id });
        return intent;
      },
      capture: async (id, params, options) => {
        calls.push({ method: "paymentIntents.capture", id, params, options });
        if (overrides.captureError) throw new Error(overrides.captureError);
        intent.status = "succeeded";
        return intent;
      },
      cancel: async (id, params, options) => {
        calls.push({ method: "paymentIntents.cancel", id, params, options });
        intent.status = "canceled";
        return intent;
      },
    },
    transfers: {
      create: async (params, options) => {
        calls.push({ method: "transfers.create", params, options });
        if (overrides.transferError) throw new Error(overrides.transferError);
        return { id: "tr_123", ...params };
      },
    },
    webhooks: {
      // Faithful stand-in for stripe-node constructEvent: HMAC-SHA256
      // over `${timestamp}.${rawBody}`, 300s tolerance.
      constructEvent(rawBody, signature, secret) {
        const parts = Object.fromEntries(signature.split(",").map((p) => p.split("=")));
        const expected = createHmac("sha256", secret)
          .update(`${parts.t}.${rawBody}`)
          .digest("hex");
        if (expected !== parts.v1) throw new Error("signature mismatch");
        if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) throw new Error("timestamp outside tolerance");
        return JSON.parse(rawBody);
      },
    },
  };
  return stripe;
}

const baseInput = (overrides = {}) => ({
  stripe: mockStripe(),
  client: new TribunlClient({ apiKey: "test-key", fetch: mockBridge() }),
  paymentIntentId: "pi_123",
  agreementId: AGREEMENT,
  amountMinor: AMOUNT,
  connectedAccountId: ACCOUNT,
  brief: "Research memo",
  deliverable: "Memo text",
  sources: [],
  jobValueUsd: 500,
  store: createMemoryStore(),
  ...overrides,
});

const methods = (stripe) => stripe.calls.map((c) => c.method);

test("hold authorizes with manual capture and binding metadata", async () => {
  const stripe = mockStripe();
  const hold = await createAgreementHold({
    stripe, agreementId: AGREEMENT, amountMinor: AMOUNT, connectedAccountId: ACCOUNT,
  });
  assert.equal(hold.client_secret, "pi_123_secret");
  const create = stripe.calls[0];
  assert.equal(create.params.capture_method, "manual");
  assert.equal(create.params.transfer_group, `tribunl_${AGREEMENT}`);
  assert.equal(create.params.metadata.tribunl_connected_account, ACCOUNT);
  assert.equal(create.options.idempotencyKey, `${AGREEMENT}:authorize`);
  assert.equal(create.params.transfer_data, undefined); // separate charges and transfers
});

test("final complete captures once and transfers seller share", async () => {
  const input = baseInput({ platformFeeMinor: 5000 });
  const result = await settleOnComplete(input);
  assert.equal(result.state, "released");
  assert.equal(result.stripeAction, "captured-and-transferred");
  const capture = input.stripe.calls.find((c) => c.method === "paymentIntents.capture");
  assert.equal(capture.params.amount_to_capture, AMOUNT);
  assert.equal(capture.options.idempotencyKey, `${AGREEMENT}:capture`);
  const transfer = input.stripe.calls.find((c) => c.method === "transfers.create");
  assert.equal(transfer.params.amount, AMOUNT - 5000);
  assert.equal(transfer.params.destination, ACCOUNT);
  assert.equal(transfer.params.source_transaction, "ch_123");
  assert.equal(transfer.params.transfer_group, `tribunl_${AGREEMENT}`);
  assert.equal(transfer.options.idempotencyKey, `${AGREEMENT}:transfer`);
  // Duplicate settle returns the settled result, no second capture.
  const again = await settleOnComplete(input);
  assert.equal(again.state, "released");
  assert.equal(methods(input.stripe).filter((m) => m === "paymentIntents.capture").length, 1);
  assert.equal(methods(input.stripe).filter((m) => m === "transfers.create").length, 1);
});

test("complete inside appeal window captures nothing until finalize", async () => {
  const input = baseInput({
    client: new TribunlClient({ apiKey: "test-key", fetch: mockBridge("complete", 1) }),
  });
  const result = await settleOnComplete(input);
  assert.equal(result.state, "pending-finality");
  assert.equal(result.stripeAction, "none-pending-finality");
  assert.deepEqual(methods(input.stripe), []);
  const finalized = await result.finalize({ appealWaived: true });
  assert.equal(finalized.state, "released");
  assert.equal(finalized.stripeAction, "captured-and-transferred");
  assert.equal(methods(input.stripe).filter((m) => m === "transfers.create").length, 1);
});

test("reject cancels the authorization, never captures or transfers", async () => {
  const input = baseInput({
    client: new TribunlClient({ apiKey: "test-key", fetch: mockBridge("reject") }),
  });
  const result = await settleOnComplete(input);
  assert.equal(result.state, "held");
  assert.equal(result.stripeAction, "authorization-canceled");
  assert.ok(methods(input.stripe).includes("paymentIntents.cancel"));
  assert.ok(!methods(input.stripe).includes("paymentIntents.capture"));
  assert.ok(!methods(input.stripe).includes("transfers.create"));
});

test("binding mismatch holds: no capture, no transfer, no cancel", async () => {
  const stripe = mockStripe({ intent: { amount: 90000 } });
  const result = await settleOnComplete(baseInput({ stripe }));
  assert.equal(result.state, "release-failed");
  assert.match(result.error, /amount mismatch/);
  assert.ok(!methods(stripe).includes("paymentIntents.capture"));
  assert.ok(!methods(stripe).includes("transfers.create"));
});

test("transfer failure retries only the transfer, capture not repeated", async () => {
  const store = createMemoryStore();
  const failing = mockStripe({ transferError: "balance unavailable" });
  const result = await settleOnComplete(baseInput({ stripe: failing, store }));
  assert.equal(result.state, "release-failed");
  const retryStripe = mockStripe();
  const record = await retryRelease({
    stripe: retryStripe, paymentIntentId: "pi_123", agreementId: AGREEMENT,
    amountMinor: AMOUNT, connectedAccountId: ACCOUNT, store,
  });
  assert.equal(record.transferId, "tr_123");
  assert.ok(!methods(retryStripe).includes("paymentIntents.capture"));
  assert.equal(methods(retryStripe).filter((m) => m === "transfers.create").length, 1);
});

test("retryRelease fails closed without a final complete verdict", async () => {
  await assert.rejects(
    retryRelease({
      stripe: mockStripe(), paymentIntentId: "pi_123", agreementId: "never-judged",
      amountMinor: AMOUNT, connectedAccountId: ACCOUNT, store: createMemoryStore(),
    }),
    /never authorized/,
  );
});

function signedWebhook(event, secret = "whsec_test", timestamp = Math.floor(Date.now() / 1000)) {
  const rawBody = JSON.stringify(event);
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return { rawBody, signature: `t=${timestamp},v1=${v1}` };
}

test("webhook verifies signature, dedupes replay, rejects forgery and stale", async () => {
  const stripe = mockStripe();
  const store = createMemoryStore();
  const event = {
    id: "evt_1", type: "payment_intent.amount_capturable_updated", livemode: false,
    data: { object: { id: "pi_123", metadata: { tribunl_agreement: AGREEMENT } } },
  };
  const { rawBody, signature } = signedWebhook(event);
  const first = await handleStripeWebhook({ stripe, rawBody, signature, webhookSecret: "whsec_test", store });
  assert.equal(first.ok, true);
  assert.equal(first.agreementId, AGREEMENT);
  const replay = await handleStripeWebhook({ stripe, rawBody, signature, webhookSecret: "whsec_test", store });
  assert.equal(replay.duplicate, true);
  const forged = await handleStripeWebhook({
    stripe, rawBody, signature: signature.replace(/v1=.*/, "v1=deadbeef"),
    webhookSecret: "whsec_test", store,
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.status, 400);
  const stale = signedWebhook({ ...event, id: "evt_2" }, "whsec_test", Math.floor(Date.now() / 1000) - 3600);
  const staleResult = await handleStripeWebhook({
    stripe, rawBody: stale.rawBody, signature: stale.signature, webhookSecret: "whsec_test", store,
  });
  assert.equal(staleResult.ok, false);
  const live = signedWebhook({ ...event, id: "evt_3", livemode: true });
  const liveResult = await handleStripeWebhook({
    stripe, rawBody: live.rawBody, signature: live.signature, webhookSecret: "whsec_test", store,
  });
  assert.equal(liveResult.ok, false);
  assert.match(liveResult.reason, /livemode/);
});

test("env clients refuse live keys without deliberate override", async () => {
  class FakeStripe { constructor(key) { this.key = key; } }
  await assert.rejects(
    clientsFromEnv({ STRIPE_SECRET_KEY: "sk_live_x", TRIBUNL_API_KEY: "k" }, FakeStripe),
    /refusing non-test/,
  );
  const { stripe } = await clientsFromEnv(
    { STRIPE_SECRET_KEY: "sk_test_x", TRIBUNL_API_KEY: "k" }, FakeStripe,
  );
  assert.equal(stripe.key, "sk_test_x");
});
