// Subscription/Stripe business logic: the vendor's plan view, Checkout
// verification, the signed webhook, transactions and the admin approval
// workflow (approve / reject / refund). Every fact used to grant premium is
// re-read from the Stripe API, so a forged payload can never activate it.
// Functions return { status, body } — never touch req/res.
import { ObjectId } from "mongodb";
import { users, transactions } from "../../config/db.js";
import { stripe, stripeWebhookSecret, premiumPriceId } from "../../config/stripe.js";
import { isValidId, asString } from "../../utils/helpers.js";
import * as paymentsService from "../payments/payments.service.js";
import {
    isPremium,
    subscriptionProjection,
    displaySubscriptionStatus,
    FREE_PLAN_MAX_ACTIVE_ITEMS,
    PREMIUM_SUBSCRIPTION_STATUSES,
    getFreeSlots,
} from "../../utils/subscription.js";

// ---------------------------------------------------------------------------
// Stripe helpers
// ---------------------------------------------------------------------------
const priceIdOf = (subscription) => subscription?.items?.data?.[0]?.price?.id ?? null;

// Newer Stripe API versions moved current_period_end from the subscription
// onto its items; read whichever is present.
const periodEndOf = (subscription) =>
    subscription?.current_period_end ?? subscription?.items?.data?.[0]?.current_period_end ?? null;

/**
 * Records a verified Stripe payment as PENDING admin approval and stores the
 * Stripe ids on the user. Premium is NOT granted here — an admin must approve
 * the payment first (/approveSubscriptionPayment). Idempotent by stripeSessionId:
 * a re-verification or a racing webhook can never duplicate the row, and a
 * session that was already approved is never downgraded back to pending.
 */
const recordSubscriptionPayment = async (userId, session, subscription) => {
    const now = new Date();
    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

    // Re-verification of an already-approved session must not reset the gate.
    const existingTx = await transactions.findOne(
        { stripeSessionId: session.id },
        { projection: { approvalStatus: 1 } }
    );
    if (existingTx?.approvalStatus !== "approved") {
        await users.updateOne({ _id: new ObjectId(userId) }, {
            $set: {
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                subscriptionPriceId: priceIdOf(subscription),
                subscriptionApprovalStatus: "pending",
                updatedAt: now,
            },
        });
    }

    await transactions.updateOne(
        { stripeSessionId: session.id },
        {
            $setOnInsert: {
                userId,
                vendorId: userId, // /getTransactions scopes rows by vendorId
                vendorName: session.customer_details?.name ?? null, // denormalised for the admin list
                customerEmail: session.customer_details?.email ?? session.customer_email ?? null,
                stripeSessionId: session.id,
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                amountTotal: session.amount_total,
                currency: session.currency,
                paymentStatus: session.payment_status,
                subscriptionPlan: "premium",
                approvalStatus: "pending",
                createdAt: now,
            },
        },
        { upsert: true }
    );
};

/** Maps a Stripe Subscription back to the PizzaHub user that bought it. */
const findSubscriber = async (subscription) => {
    const metaId = subscription.metadata?.userId ?? subscription.metadata?.vendorId;
    if (isValidId(metaId)) {
        const byMeta = await users.findOne({ _id: new ObjectId(metaId) });
        if (byMeta) return byMeta;
    }
    const bySub = await users.findOne({ stripeSubscriptionId: subscription.id });
    if (bySub) return bySub;
    const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
    return customerId ? users.findOne({ stripeCustomerId: customerId }) : null;
};

/** Syncs one Stripe Subscription onto the user doc: status + renewal date + ids. */
const syncSubscriptionState = async (userId, subscription) => {
    const update = {
        subscriptionStatus: subscription.status,
        stripeSubscriptionId: subscription.id,
        updatedAt: new Date(),
    };
    const priceId = priceIdOf(subscription);
    if (priceId) update.subscriptionPriceId = priceId;
    if (PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) {
        // Premium is ONLY granted by an admin approval — a live Stripe
        // subscription alone must never activate it (payments can still be
        // pending or rejected). Vendors approved before this gate existed
        // keep their plan via the subscriptionPlan fallback.
        const current = await users.findOne(
            { _id: userId },
            { projection: { subscriptionApprovalStatus: 1, subscriptionPlan: 1 } }
        );
        if (current?.subscriptionApprovalStatus === "approved" || current?.subscriptionPlan === "premium") {
            update.subscriptionPlan = "premium"; // only ever written by this server
            const periodEnd = periodEndOf(subscription);
            if (periodEnd) update.subscriptionExpiresAt = new Date(periodEnd * 1000);
        }
    }
    await users.updateOne({ _id: userId }, { $set: update });
};

/**
 * Resolves the payment intent to refund for a checkout session.
 * Basil-era subscription checkouts expose NEITHER session.payment_intent NOR
 * invoice.payment_intent — walk session → subscription → invoice → invoice
 * payment instead. Returns null when nothing refundable is found.
 */
const resolvePaymentIntent = async (session) => {
    if (session.payment_intent) {
        return typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent.id;
    }
    const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (!subId) return null;
    const sub = await stripe.subscriptions.retrieve(subId);
    const invId = typeof sub.latest_invoice === "string" ? sub.latest_invoice : sub.latest_invoice?.id;
    if (!invId) return null;
    const payments = await stripe.invoicePayments.list({ invoice: invId, limit: 10 });
    const paid = payments.data.find((p) => p.payment?.type === "payment_intent" && p.status === "paid")
        ?? payments.data.find((p) => p.payment?.type === "payment_intent");
    const pi = paid?.payment?.payment_intent;
    return typeof pi === "string" ? pi : pi?.id ?? null;
};

/** Loads one payment record; returns { error: {status, body} } when it can't. */
const loadPayment = async (transactionId) => {
    if (!isValidId(transactionId)) {
        return { error: { status: 400, body: { message: "transactionId is required" } } };
    }
    const tx = await transactions.findOne({ _id: new ObjectId(transactionId) });
    if (!tx) {
        return { error: { status: 404, body: { message: "Payment record not found" } } };
    }
    return { tx };
};

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

// GET /getSubscription — read-only view of the plan state written by the Stripe flow.
export const getSubscription = async (user) => {
    const vendorId = user.id;
    const vendor = await users.findOne(
        { _id: new ObjectId(vendorId) },
        { projection: { name: 1, ...subscriptionProjection, subscriptionStartedAt: 1, subscriptionApprovalStatus: 1 } }
    );
    if (!vendor) return { status: 404, body: { message: "Vendor not found" } };

    const premium = isPremium(vendor);
    // plan = what they are subscribed to; isPremium = whether it is usable right now.
    const plan = vendor.subscriptionPlan === "premium" ? "premium" : "free";

    // Latest payment record drives payment/approval display on the vendor page
    // (falls back to the user-level gate for records from before this flow).
    const latest = await transactions
        .find({ vendorId })
        .sort({ createdAt: -1 })
        .limit(1)
        .toArray();

    // Live free-listing usage — same helper as /addListing and the dashboard,
    // so the limit shown here can never diverge from the limit enforced there.
    const freeSlots = await getFreeSlots(user);

    return {
        status: 200,
        body: {
            message: "Subscription fetched successfully",
            data: {
                vendorId,
                vendorName: vendor.name,
                plan,
                isPremium: premium,
                status: displaySubscriptionStatus(vendor, premium),
                startedAt: vendor.subscriptionStartedAt ?? null,
                expiresAt: plan === "premium" ? vendor.subscriptionExpiresAt ?? null : null,
                maxActiveMenuItems: premium ? null : FREE_PLAN_MAX_ACTIVE_ITEMS,
                freeSlots,
                approvalStatus: latest[0]?.approvalStatus ?? vendor.subscriptionApprovalStatus ?? null,
                paymentStatus: latest[0]?.paymentStatus ?? null,
                refundStatus: latest[0]?.refundStatus ?? null,
                paymentAmount: latest[0]?.amountTotal ?? null,
                paymentCurrency: latest[0]?.currency ?? null,
                paymentAt: latest[0]?.createdAt ?? null,
            },
        },
    };
};

// POST /verifyCheckout { session_id } — the client only ever sends a session id.
// requireAuth + vendor role establish who is asking; the session itself must
// prove it was created for that same vendor (metadata.userId) and actually paid.
export const verifyCheckout = async (user, body) => {
    const sessionId = asString(body.session_id);
    if (!sessionId) return { status: 400, body: { message: "session_id is required" } };
    if (!stripe) return { status: 500, body: { message: "Stripe is not configured on the server" } };

    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["subscription"] });
    } catch (err) {
        if (err?.type === "StripeInvalidRequestError" || err?.code === "resource_missing") {
            return { status: 404, body: { message: "Checkout session not found" } };
        }
        throw err; // → handle() 500
    }

    // 1. The session must belong to the signed-in vendor (metadata set at creation;
    //    the spec uses userId, the frontend's checkout route writes vendorId — accept either).
    const sessionUserId = session.metadata?.userId ?? session.metadata?.vendorId;
    if (sessionUserId !== user.id) {
        return { status: 403, body: { message: "This checkout session does not belong to you" } };
    }
    // 2. Only subscription checkouts grant premium.
    if (session.mode !== "subscription") {
        return { status: 400, body: { message: "Invalid checkout session: subscription mode required" } };
    }
    // 3. Payment must have actually gone through.
    if (session.status !== "complete") {
        return { status: 409, body: { message: "Checkout session is still pending" } };
    }
    if (session.payment_status !== "paid") {
        return { status: 402, body: { message: "Payment for this checkout session has not been completed" } };
    }

    const subscription = session.subscription;
    if (!subscription || typeof subscription === "string" || !subscription.id) {
        return { status: 400, body: { message: "Checkout session has no subscription" } };
    }
    // 4. The subscription itself must be live.
    if (!PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) {
        return { status: 402, body: { message: `Subscription is not active (status: ${subscription.status})` } };
    }
    // 5. ...and it must be the premium price we sell.
    if (premiumPriceId && priceIdOf(subscription) !== premiumPriceId) {
        return { status: 400, body: { message: "This checkout session is not for the premium plan" } };
    }

    await recordSubscriptionPayment(user.id, session, subscription);

    // Report the CURRENT approval state — re-verifying an already-approved
    // session says "approved", a fresh payment says "pending".
    const tx = await transactions.findOne(
        { stripeSessionId: session.id },
        { projection: { approvalStatus: 1 } }
    );
    const approvalStatus = tx?.approvalStatus ?? "pending";
    return {
        status: 200,
        body: {
            success: true,
            message: approvalStatus === "approved"
                ? "Premium subscription is active."
                : "Payment verified — waiting for admin approval.",
            subscription: {
                plan: approvalStatus === "approved" ? "premium" : "free",
                approvalStatus,
                paymentStatus: session.payment_status,
            },
        },
    };
};

// POST /webhook — Stripe sends signed events here (the raw-body express.raw
// mount sits above the JSON parser — see app setup). Recurring billing lives
// entirely in these events: the initial Checkout can't tell us about renewals,
// failed payments or cancels.
export const handleWebhook = async (rawBody, signatureHeader) => {
    if (!stripe || !stripeWebhookSecret) {
        // Not a server error: the endpoint is deliberately unconfigured until
        // STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET are set. 503 tells Stripe
        // the service isn't ready rather than implying we broke the request.
        return { status: 503, body: { message: "Stripe webhook is not configured (set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET)" } };
    }

    // Signature check: recomputed from the exact bytes Stripe sent. Reject anything else.
    let event;
    try {
        event = stripe.webhooks.constructEvent(rawBody, signatureHeader || "", stripeWebhookSecret);
    } catch (err) {
        return { status: 400, body: { message: `Webhook signature verification failed: ${err.message}` } };
    }

    // Marketplace order payments share this one signed endpoint (same raw-body
    // mount). Sessions tagged metadata.type="order" are routed to the payments
    // module; everything else is legacy subscription billing handled below.
    // A `charge.refunded` object is a charge, not a session, so its metadata
    // does NOT carry type="order" — the order handler reports back whether the
    // refund actually matched a marketplace payment so we don't swallow legacy
    // subscription refunds here.
    const obj = event.data.object;
    const isOrderSession = obj?.metadata?.type === "order";
    if (event.type.startsWith("checkout.session.") && isOrderSession) {
        await paymentsService.handleOrderWebhook(event);
        return { status: 200, body: { received: true } };
    }
    if (event.type === "charge.refunded") {
        const handled = await paymentsService.handleOrderWebhook(event);
        if (handled) return { status: 200, body: { received: true } };
        // Not ours — fall through to the legacy subscription switch.
    }

    switch (event.type) {
        // First payment completed → activate premium + record the transaction.
        case "checkout.session.completed": {
            const session = event.data.object;
            const userId = session.metadata?.userId ?? session.metadata?.vendorId; // spec vs frontend key
            const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
            if (session.mode !== "subscription" || session.payment_status !== "paid" || !isValidId(userId) || !subId) {
                console.warn(`Webhook ${event.id}: session ${session.id} is not an activatable premium purchase`);
                break;
            }
            const subscription = await stripe.subscriptions.retrieve(subId);
            if (!PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) break;
            if (premiumPriceId && priceIdOf(subscription) !== premiumPriceId) {
                console.warn(`Webhook ${event.id}: session ${session.id} is not for the premium price`);
                break;
            }
            // Records the payment as pending admin approval (same path as
            // /verifyCheckout — whichever arrives first wins the upsert).
            await recordSubscriptionPayment(userId, session, subscription);
            break;
        }

        // Renewals, plan changes, first payments → keep status + renewal date in sync.
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "invoice.paid": {
            let subscription = event.data.object;
            if (event.type === "invoice.paid") {
                // Invoices carry their subscription under parent... (new API) or subscription (old).
                const subId = subscription.parent?.subscription_details?.subscription ?? subscription.subscription;
                if (!subId) break; // one-off invoice, not subscription billing
                subscription = await stripe.subscriptions.retrieve(subId);
            }
            const user = await findSubscriber(subscription);
            if (!user) {
                console.warn(`Webhook ${event.id}: no user mapped to subscription ${subscription.id}`);
                break;
            }
            await syncSubscriptionState(user._id, subscription);
            break;
        }

        // A recurring payment failed: the signed invoice already says so, so mark
        // it immediately instead of waiting for Stripe's retry state to catch up.
        // (No API round-trip: the event itself is the source of truth here.)
        case "invoice.payment_failed": {
            const invoice = event.data.object;
            const subId = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
            if (!subId) break; // one-off invoice, not subscription billing
            const user = await findSubscriber({ id: subId, customer: invoice.customer });
            if (!user) {
                console.warn(`Webhook ${event.id}: no user mapped to subscription ${subId}`);
                break;
            }
            await users.updateOne(
                { _id: user._id },
                { $set: { subscriptionStatus: "past_due", updatedAt: new Date() } }
            );
            break;
        }

        // Canceled → premium ends immediately.
        case "customer.subscription.deleted": {
            const user = await findSubscriber(event.data.object);
            if (!user) break;
            await users.updateOne(
                { _id: user._id },
                {
                    $set: {
                        subscriptionPlan: "free",
                        subscriptionStatus: "canceled",
                        subscriptionExpiresAt: new Date(),
                        updatedAt: new Date(),
                    },
                }
            );
            break;
        }

        default:
            break; // unhandled event types are acknowledged so Stripe stops retrying them
    }

    return { status: 200, body: { received: true } };
};

// GET /getTransactions — read-only; rows are written only by the verified Stripe flow.
export const listTransactions = async (user, query) => {
    const asked = asString(query.vendorId);
    if (asked && !isValidId(asked)) return { status: 400, body: { message: "vendorId must be a valid id" } };

    const filter = {};
    if (user.role === "seller") {
        if (asked && asked !== user.id) return { status: 403, body: { message: "You can only view your own transactions" } };
        filter.vendorId = user.id;
    } else if (asked) {
        filter.vendorId = asked; // admin, optionally scoped to one vendor
    }

    const items = await transactions.find(filter).sort({ createdAt: -1 }).toArray();
    const vendorIds = [...new Set(items.map((t) => t.vendorId))].filter(isValidId);
    const vendors = vendorIds.length
        ? await users.find({ _id: { $in: vendorIds.map((v) => new ObjectId(v)) } }, { projection: { name: 1, email: 1 } }).toArray()
        : [];
    const byId = new Map(vendors.map((v) => [String(v._id), v]));

    return {
        status: 200,
        body: {
            message: "Transactions fetched successfully",
            data: items.map((t) => {
                const v = byId.get(t.vendorId);
                return { ...t, vendor: v ? { id: String(v._id), name: v.name, email: v.email } : { id: t.vendorId } };
            }),
        },
    };
};

// GET /getSubscriptionPayments — admin list of subscription payment records
// (latest decision first). Real records only; an empty array is the expected
// state before the first checkout. Optional ?approvalStatus= filters.
export const listPayments = async (query) => {
    const filter = {};
    const approvalStatus = asString(query?.approvalStatus);
    if (approvalStatus) {
        if (!["pending", "approved", "rejected"].includes(approvalStatus)) {
            return { status: 400, body: { message: "approvalStatus must be pending, approved or rejected" } };
        }
        filter.approvalStatus = approvalStatus;
    }

    const rows = await transactions
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();

    // Vendor name/email come from the account (the Stripe session may not
    // carry them) — one extra query, all ids at once.
    const vendorIds = [...new Set(rows.map((tx) => tx.vendorId).filter(Boolean))];
    const vendors = vendorIds.length
        ? await users
              .find({ _id: { $in: vendorIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1, email: 1 } })
              .toArray()
        : [];
    const vendorById = new Map(vendors.map((v) => [String(v._id), v]));

    return {
        status: 200,
        body: {
            message: "Subscription payments fetched successfully",
            data: rows.map((tx) => {
                const vendor = tx.vendorId ? vendorById.get(String(tx.vendorId)) : undefined;
                return {
                    id: String(tx._id),
                    vendorId: tx.vendorId ?? null,
                    vendorName: vendor?.name ?? tx.vendorName ?? null,
                    vendorEmail: vendor?.email ?? tx.customerEmail ?? null,
                    amountTotal: tx.amountTotal ?? null,
                    currency: tx.currency ?? null,
                    paymentStatus: tx.paymentStatus ?? null,
                    approvalStatus: tx.approvalStatus ?? "pending",
                    subscriptionPlan: tx.subscriptionPlan ?? "premium",
                    stripeSessionId: tx.stripeSessionId ?? null,
                    stripeSubscriptionId: tx.stripeSubscriptionId ?? null,
                    createdAt: tx.createdAt ?? null,
                    approvedAt: tx.approvedAt ?? null,
                    rejectedAt: tx.rejectedAt ?? null,
                    refundStatus: tx.refundStatus ?? null,
                    refundId: tx.refundId ?? null,
                    refundAmount: tx.refundAmount ?? null,
                    refundedAt: tx.refundedAt ?? null,
                    subscriptionCancelStatus: tx.subscriptionCancelStatus ?? null,
                    rejectReason: tx.rejectReason ?? null,
                };
            }),
            total: rows.length,
        },
    };
};

// POST /approveSubscriptionPayment { transactionId } — admin grants premium.
// The payment is re-read from Stripe first (paid? live subscription? our
// price?), then pending → approved is claimed atomically so two admins can
// never both decide, and a rejected record can never flip to approved.
export const approve = async (user, body) => {
    const loaded = await loadPayment(asString(body.transactionId));
    if (loaded.error) return loaded.error;
    const tx = loaded.tx;

    if (tx.approvalStatus === "approved") return { status: 409, body: { message: "This payment is already approved" } };
    if (tx.approvalStatus !== "pending") return { status: 409, body: { message: "Only pending payments can be approved" } };
    if (!stripe) return { status: 500, body: { message: "Stripe is not configured on the server" } };
    if (!tx.stripeSessionId) return { status: 400, body: { message: "This record has no Stripe session to verify" } };

    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(tx.stripeSessionId, { expand: ["subscription"] });
    } catch (err) {
        if (err?.type === "StripeInvalidRequestError" || err?.code === "resource_missing") {
            return { status: 404, body: { message: "Checkout session no longer exists in Stripe" } };
        }
        throw err; // → handle() 500
    }
    if (session.mode !== "subscription" || session.payment_status !== "paid") {
        return { status: 409, body: { message: "This checkout session has not been paid" } };
    }
    const subscription = session.subscription;
    if (!subscription || typeof subscription === "string" || !subscription.id) {
        return { status: 400, body: { message: "Checkout session has no subscription" } };
    }
    if (!PREMIUM_SUBSCRIPTION_STATUSES.includes(subscription.status)) {
        return {
            status: 409,
            body: { message: `Subscription is not active (status: ${subscription.status}) — the vendor must check out again` },
        };
    }
    if (premiumPriceId && priceIdOf(subscription) !== premiumPriceId) {
        return { status: 400, body: { message: "This payment is not for the premium plan" } };
    }

    // Claim the decision first: only one admin decision can ever win.
    const now = new Date();
    const claim = await transactions.updateOne(
        { _id: tx._id, approvalStatus: "pending" },
        { $set: { approvalStatus: "approved", approvedAt: now, approvedBy: user.id, paymentStatus: session.payment_status } }
    );
    if (claim.matchedCount === 0) {
        return { status: 409, body: { message: "This payment has already been decided" } };
    }

    // Grant premium — only ever written by this server, only after approval.
    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
    const periodEnd = periodEndOf(subscription);
    await users.updateOne({ _id: new ObjectId(tx.vendorId) }, {
        $set: {
            subscriptionPlan: "premium",
            subscriptionApprovalStatus: "approved",
            subscriptionStatus: subscription.status,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscription.id,
            subscriptionPriceId: priceIdOf(subscription),
            subscriptionStartedAt: now,
            ...(periodEnd ? { subscriptionExpiresAt: new Date(periodEnd * 1000) } : {}),
            updatedAt: now,
        },
    });

    return {
        status: 200,
        body: {
            success: true,
            message: "Payment approved — premium activated for the vendor.",
            data: { id: String(tx._id), approvalStatus: "approved", approvedAt: now },
        },
    };
};

// POST /rejectSubscriptionPayment { transactionId, reason? } — admin rejects a
// pending payment: claims the decision, cancels the Stripe subscription (no
// more recurring charges), then revokes premium immediately. The claim runs
// BEFORE the cancellation so the decision can never be applied twice, and an
// approval racing this call re-reads Stripe and fails on the canceled sub.
export const reject = async (user, body) => {
    const loaded = await loadPayment(asString(body.transactionId));
    if (loaded.error) return loaded.error;
    const tx = loaded.tx;

    if (tx.approvalStatus === "rejected") return { status: 409, body: { message: "This payment is already rejected" } };
    if (tx.approvalStatus !== "pending") return { status: 409, body: { message: "Only pending payments can be rejected" } };

    const now = new Date();
    const reason = asString(body.reason);

    // 1. Claim pending → rejected (atomic: exactly one admin decision wins).
    const claim = await transactions.updateOne(
        { _id: tx._id, approvalStatus: "pending" },
        { $set: { approvalStatus: "rejected", rejectedAt: now, rejectedBy: user.id, ...(reason ? { rejectReason: reason } : {}) } }
    );
    if (claim.matchedCount === 0) {
        return { status: 409, body: { message: "This payment has already been decided" } };
    }

    // 2. Cancel the Stripe subscription so billing stops. Idempotent: an
    //    already-canceled subscription counts as success (never double-cancel).
    let cancelStatus = "no_subscription";
    let canceledAt = null;
    if (tx.stripeSubscriptionId) {
        if (!stripe) {
            await transactions.updateOne({ _id: tx._id }, { $set: { subscriptionCancelStatus: "failed" } });
            return {
                status: 500,
                body: { message: "Payment was rejected, but Stripe is not configured — cancel the subscription in the Stripe dashboard." },
            };
        }
        try {
            await stripe.subscriptions.cancel(tx.stripeSubscriptionId);
            cancelStatus = "canceled";
            canceledAt = new Date();
        } catch (err) {
            if (err?.code === "resource_missing" || err?.statusCode === 404) {
                cancelStatus = "already_canceled";
                canceledAt = now;
            } else {
                console.error(`Could not cancel subscription ${tx.stripeSubscriptionId}:`, err.message);
                await transactions.updateOne({ _id: tx._id }, { $set: { subscriptionCancelStatus: "failed" } });
                return {
                    status: 502,
                    body: { message: "Payment was rejected, but cancelling the Stripe subscription failed. Cancel it in the Stripe dashboard to stop recurring charges." },
                };
            }
        }
    }
    await transactions.updateOne(
        { _id: tx._id },
        { $set: { subscriptionCancelStatus: cancelStatus, ...(canceledAt ? { subscriptionCanceledAt: canceledAt } : {}) } }
    );

    // 3. Revoke premium immediately (plan back to free → isPremium() is false).
    await users.updateOne({ _id: new ObjectId(tx.vendorId) }, {
        $set: {
            subscriptionPlan: "free",
            subscriptionApprovalStatus: "rejected",
            subscriptionStatus: "canceled", // dashboard maps this to "Cancelled"
            subscriptionExpiresAt: now,
            updatedAt: now,
        },
    });

    return {
        status: 200,
        body: {
            success: true,
            message: cancelStatus === "no_subscription"
                ? "Payment rejected and premium revoked."
                : "Payment rejected — the Stripe subscription was cancelled and premium revoked.",
            data: { id: String(tx._id), approvalStatus: "rejected", subscriptionCancelStatus: cancelStatus },
        },
    };
};

// POST /refundSubscriptionPayment { transactionId } — admin issues a FULL
// refund through Stripe. Deliberately separate from approval/rejection:
// refunding never changes the approval decision. Duplicate protection is the
// atomic refundStatus claim (pending | succeeded block a second attempt;
// "failed" stays retryable).
export const refund = async (user, body) => {
    const loaded = await loadPayment(asString(body.transactionId));
    if (loaded.error) return loaded.error;
    const tx = loaded.tx;

    if (tx.paymentStatus !== "paid") return { status: 409, body: { message: "Only paid payments can be refunded" } };
    if (tx.refundStatus === "succeeded") return { status: 409, body: { message: "This payment has already been refunded" } };
    if (!stripe) return { status: 500, body: { message: "Stripe is not configured on the server" } };
    if (!tx.stripeSessionId) return { status: 400, body: { message: "This record has no Stripe session to refund" } };

    const now = new Date();
    const claim = await transactions.updateOne(
        { _id: tx._id, refundStatus: { $nin: ["pending", "succeeded"] } },
        { $set: { refundStatus: "pending", refundRequestedAt: now, refundRequestedBy: user.id } }
    );
    if (claim.matchedCount === 0) {
        return { status: 409, body: { message: "A refund for this payment is already in progress or completed" } };
    }

    try {
        const session = await stripe.checkout.sessions.retrieve(tx.stripeSessionId);
        const paymentIntent = await resolvePaymentIntent(session);
        if (!paymentIntent) {
            await transactions.updateOne(
                { _id: tx._id, refundStatus: "pending" },
                { $set: { refundStatus: "failed", refundError: "Could not locate the payment to refund" } }
            );
            return { status: 409, body: { message: "This checkout session has no payment to refund" } };
        }
        // Full refund: omitting `amount` refunds the entire charge.
        const refundResult = await stripe.refunds.create({ payment_intent: paymentIntent });
        await transactions.updateOne(
            { _id: tx._id, refundStatus: "pending" },
            {
                $set: {
                    refundStatus: refundResult.status, // succeeded | pending | failed
                    refundId: refundResult.id,
                    refundAmount: refundResult.amount,
                    refundedAt: new Date(),
                    refundedBy: user.id,
                },
            }
        );
        return {
            status: 200,
            body: {
                success: true,
                message: refundResult.status === "succeeded" ? "Full refund issued via Stripe." : `Refund created (status: ${refundResult.status}).`,
                data: { id: String(tx._id), refundStatus: refundResult.status, refundId: refundResult.id },
            },
        };
    } catch (err) {
        console.error("Refund failed:", err);
        await transactions.updateOne(
            { _id: tx._id, refundStatus: "pending" },
            { $set: { refundStatus: "failed", refundError: String(err?.message ?? err).slice(0, 300) } }
        );
        return {
            status: 502,
            body: { message: "Refund failed — nothing was refunded. You can try again." },
        };
    }
};
