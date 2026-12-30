// Marketplace order payments: Stripe Checkout for a single listing purchase.
// The flow is deliberately split from the legacy subscription flow:
//   1. POST /createCheckout  -> pending/unpaid order + Stripe session
//   2. buyer pays on Stripe's hosted page
//   3. webhook (metadata.type="order") OR POST /verifyOrderPayment finalizes
//      it — both call finalizeOrderPayment(), which is idempotent.
// Money state lives ONLY in payments + the verified Stripe API; the client
// can never flip paymentStatus itself.
import { ObjectId } from "mongodb";
import { listings, orders, payments, users } from "../../config/db.js";
import { clientOrigin } from "../../config/env.js";
import { stripe, stripeWebhookSecret } from "../../config/stripe.js";
import { asString, attachUserNames, getPagination, isValidId, pageBody, readStatus } from "../../utils/helpers.js";
import { bad, collect, strInRange, trimmed } from "../../utils/validate.js";

export const PAYMENT_STATUSES = ["pending", "paid", "failed", "refunded"];
const CURRENCY = "usd"; // Stripe test-mode account currency (BDT unsupported on this account)

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Validates the shipping address object; returns { value } or { error }. */
const validateAddress = (raw, fallbackName, fallbackPhone) => {
    // Accept either a structured object or a plain string (legacy client).
    if (!raw) return { error: "shippingAddress is required" };

    let value;
    if (typeof raw === "string") {
        // Legacy client sends a single string — treat as line1, use fallback for name/phone.
        value = {
            recipient: fallbackName || "Buyer",
            phone: fallbackPhone || "0000000000",
            line1: trimmed(raw),
            city: "Unknown",
        };
    } else if (typeof raw === "object" && !Array.isArray(raw)) {
        value = {
            recipient: trimmed(raw.recipient),
            phone: trimmed(raw.phone),
            line1: trimmed(raw.line1),
            city: trimmed(raw.city),
        };
    } else {
        return { error: "shippingAddress must be an object or string" };
    }

    const errors = collect(
        !strInRange(value.recipient, 2, 100) ? "shippingAddress.recipient must be 2-100 characters" : null,
        !/^[+0-9][0-9 +\-()]{5,19}$/.test(value.phone) ? "shippingAddress.phone must be a valid phone number" : null,
        !strInRange(value.line1, 5, 200) ? "shippingAddress.line1 must be 5-200 characters" : null,
        !strInRange(value.city, 2, 80) ? "shippingAddress.city must be 2-80 characters" : null
    );
    if (errors) return { error: errors };
    return { value };
};

const cents = (amount) => Math.round(Number(amount) * 100);

/**
 * Idempotent "money arrived" transition: marks the payment paid and the order
 * confirmed (never touches fulfilment beyond that). Safe to call from BOTH the
 * webhook and /verifyOrderPayment, in any order, any number of times.
 */
export const finalizeOrderPayment = async (sessionId) => {
    const payment = await payments.findOne({ stripeSessionId: sessionId });
    if (!payment) return null;
    if (payment.status === "paid") {
        // Even if already paid, ensure order/listing are in correct state (crash recovery).
        await orders.updateOne(
            { _id: new ObjectId(payment.orderId), paymentStatus: { $ne: "paid" } },
            { $set: { status: "confirmed", paymentStatus: "paid", updatedAt: new Date() } }
        );
        if (isValidId(payment.listingId)) {
            await listings.updateOne(
                { _id: new ObjectId(payment.listingId), status: "approved" },
                { $set: { status: "sold", updatedAt: new Date() } }
            );
        }
        return payments.findOne({ _id: payment._id });
    }

    // Retrieve the session from Stripe to get the payment_intent (transactionId).
    // This is safe to do repeatedly — Stripe returns the same session.
    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent"] });
    } catch {
        // If we can't retrieve, still try to claim the payment locally.
        session = null;
    }

    const now = new Date();
    const transactionId = session?.payment_intent
        ? (typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id)
        : null;

    // Atomic claim: only one caller can move pending/failed -> paid.
    const claimed = await payments.updateOne(
        { _id: payment._id, status: { $in: ["pending", "failed"] } },
        { $set: { status: "paid", paidAt: now, updatedAt: now, ...(transactionId ? { transactionId } : {}) } }
    );
    if (claimed.matchedCount === 0) return payments.findOne({ _id: payment._id });

    await orders.updateOne(
        { _id: new ObjectId(payment.orderId), paymentStatus: { $ne: "paid" } },
        { $set: { status: "confirmed", paymentStatus: "paid", paidAt: now, updatedAt: now } }
    );
    // Unique item: paid -> sold (admin can re-approve if the deal falls through).
    if (isValidId(payment.listingId)) {
        await listings.updateOne(
            { _id: new ObjectId(payment.listingId), status: "approved" },
            { $set: { status: "sold", updatedAt: now } }
        );
    }
    return payments.findOne({ _id: payment._id });
};

/** Marks an unpaid order's payment as failed (session expired / card failed). */
const failPayment = async (sessionId, reason) => {
    const payment = await payments.findOne({ stripeSessionId: sessionId });
    if (!payment || payment.status === "paid" || payment.status === "refunded") return;
    await payments.updateOne(
        { _id: payment._id, status: { $in: ["pending", "failed"] } },
        { $set: { status: "failed", failureReason: reason ?? null, updatedAt: new Date() } }
    );
};

// ---------------------------------------------------------------------------
// Buyer: create checkout
// ---------------------------------------------------------------------------

export const createCheckout = async (user, body) => {
    if (!stripe) return { status: 503, body: { message: "Payments are not configured (set STRIPE_SECRET_KEY)" } };

    const listingId = asString(body?.listingId);
    const address = validateAddress(body?.shippingAddress, user.name, user.phone);
    if (!listingId) return bad("listingId is required");
    if (!isValidId(listingId)) return bad("listingId must be a valid id");
    if (address.error) return bad(address.error);

    const listing = await listings.findOne({ _id: new ObjectId(listingId) });
    if (!listing || listing.status !== "approved") {
        return { status: 409, body: { message: "This listing is not available for purchase" } };
    }
    if (listing.sellerId === user.id) return bad("You cannot buy your own listing");
    if (user.role === "admin") return bad("Admin accounts cannot place orders");

    const seller = await users.findOne(
        { _id: new ObjectId(listing.sellerId) },
        { projection: { isBlocked: 1, isBanned: 1, sellerStatus: 1, sellerSuspended: 1 } }
    );
    if (!seller || seller.isBlocked || seller.isBanned || seller.sellerStatus !== "approved" || seller.sellerSuspended) {
        return { status: 409, body: { message: "The seller is not accepting orders right now" } };
    }

    const now = new Date();
    const order = {
        buyerId: user.id,
        sellerId: listing.sellerId,
        listingId,
        listingTitle: listing.title,
        listingImage: listing.images?.[0] ?? null,
        amount: listing.price, // server-side price — never from the request
        currency: CURRENCY,
        status: "pending",
        paymentStatus: "unpaid",
        shippingAddress: address.value,
        createdAt: now,
        updatedAt: now,
    };
    let inserted;
    try {
        inserted = await orders.insertOne(order);
    } catch (err) {
        // Duplicate key on {buyerId, listingId} partial index → buyer already has an open order.
        if (err.code === 11000) {
            const existing = await orders.findOne({
                buyerId: user.id, listingId, paymentStatus: "unpaid", status: { $in: ["pending", "confirmed"] },
            }, { projection: { _id: 1 } });
            return { status: 409, body: { message: "You already have an open order for this listing", data: { orderId: String(existing._id) } } };
        }
        throw err;
    }
    const orderId = String(inserted.insertedId);

    let session;
    try {
        session = await stripe.checkout.sessions.create({
            mode: "payment",
            customer_email: user.email,
            line_items: [
                {
                    quantity: 1,
                    price_data: {
                        currency: CURRENCY,
                        unit_amount: cents(listing.price),
                        product_data: { name: listing.title, description: `Bechedaw.com order ${orderId}` },
                    },
                },
            ],
            metadata: { type: "order", orderId, listingId, buyerId: user.id },
            success_url: `${clientOrigin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${clientOrigin}/listing/${listingId}?checkout=cancelled`,
        });
    } catch (err) {
        console.error("Stripe checkout creation failed:", err.message);
        // Don't leave a dangling unpaid order the buyer can't pay for.
        await orders.deleteOne({ _id: inserted.insertedId, paymentStatus: "unpaid" });
        return { status: 502, body: { message: "Could not start checkout with Stripe" } };
    }

    // Upsert keyed on stripeSessionId (unique partial index) — retries are safe.
    await payments.updateOne(
        { stripeSessionId: session.id },
        {
            $setOnInsert: {
                orderId, listingId, buyerId: user.id, sellerId: listing.sellerId,
                amount: listing.price, currency: CURRENCY, method: "card",
                status: "pending", createdAt: now,
            },
        },
        { upsert: true }
    );
    await orders.updateOne({ _id: inserted.insertedId }, { $set: { stripeSessionId: session.id, updatedAt: new Date() } });

    return {
        status: 200,
        body: { message: "Checkout session created", data: { orderId, sessionId: session.id, url: session.url } },
    };
};

/**
 * Post-payment confirmation for the redirect-back flow (the webhook may not
 * have arrived yet). Reads the session FROM STRIPE — the client only sends an
 * opaque session id, and payment status is whatever Stripe says.
 */
export const verifyOrderPayment = async (user, body) => {
    if (!stripe) return { status: 503, body: { message: "Payments are not configured (set STRIPE_SECRET_KEY)" } };
    const sessionId = asString(body?.sessionId);
    if (!sessionId) return bad("sessionId is required");

    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch {
        return { status: 404, body: { message: "Checkout session not found" } };
    }
    if (session.metadata?.type !== "order") return bad("This checkout session is not a marketplace order");

    const payment = await payments.findOne({ stripeSessionId: sessionId });
    if (!payment) return { status: 404, body: { message: "Payment record not found" } };
    if (payment.buyerId !== user.id && user.role !== "admin") {
        return { status: 403, body: { message: "This checkout session does not belong to you" } };
    }

    if (session.payment_status === "paid") {
        const settled = await finalizeOrderPayment(sessionId);
        return {
            status: 200,
            body: { message: "Payment confirmed", data: { orderId: payment.orderId, paymentStatus: settled?.status ?? "paid" } },
        };
    }
    if (session.status === "expired") {
        await failPayment(sessionId, "session expired");
        return { status: 409, body: { message: "This checkout session expired before payment" } };
    }
    return { status: 409, body: { message: "Payment is still pending — complete it on the Stripe page" } };
};

// ---------------------------------------------------------------------------
// Stripe webhook (order branch) — called from the subscription webhook dispatcher
// ---------------------------------------------------------------------------

/**
 * Stripe webhook (order branch) — called from the subscription webhook dispatcher.
 * Returns true when the event was recognised as a marketplace-order event and
 * acted on (the dispatcher uses this to decide whether a `charge.refunded`
 * belongs to us or to legacy subscription billing).
 */
export const handleOrderWebhook = async (event) => {
    const session = event.data.object;

    switch (event.type) {
        case "checkout.session.completed": {
            if (session.payment_status === "paid" && session.metadata?.orderId) {
                // Store transactionId (payment_intent) on the payment record for refunds.
                const paymentIntent = typeof session.payment_intent === "string"
                    ? session.payment_intent
                    : session.payment_intent?.id;
                if (paymentIntent) {
                    await payments.updateOne(
                        { stripeSessionId: session.id },
                        { $set: { transactionId: paymentIntent } }
                    );
                }
                await finalizeOrderPayment(session.id);
                return true;
            }
            return false;
        }
        case "checkout.session.expired": {
            await failPayment(session.id, "session expired");
            return true;
        }
        case "checkout.session.async_payment_failed": {
            await failPayment(session.id, "async payment failed");
            return true;
        }
        case "charge.refunded": {
            // Admin refund issued in Stripe -> reflect it here.
            const paymentIntent = typeof session.payment_intent === "string"
                ? session.payment_intent
                : session.payment_intent?.id;
            if (!paymentIntent) return false;
            const payment = await payments.findOne({ transactionId: paymentIntent });
            // Not a marketplace payment (e.g. a legacy subscription refund).
            if (!payment) return false;
            if (payment.status === "refunded") return true;
            await payments.updateOne({ _id: payment._id, status: { $ne: "refunded" } }, { $set: { status: "refunded", refundedAt: new Date(), updatedAt: new Date() } });
            await orders.updateOne(
                { _id: new ObjectId(payment.orderId) },
                { $set: { status: "refunded", paymentStatus: "refunded", updatedAt: new Date() } }
            );
            // Unique item goes back on the shelf.
            if (isValidId(payment.listingId)) {
                await listings.updateOne(
                    { _id: new ObjectId(payment.listingId), status: "sold" },
                    { $set: { status: "approved", updatedAt: new Date() } }
                );
            }
            return true;
        }
        default:
            return false;
    }
};

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const withNames = async (items) => {
    let out = await attachUserNames(items, "buyerId", { email: true });
    out = await attachUserNames(out, "sellerId");
    return out;
};

/** Buyer's own payment history. */
export const myPayments = async (user, query) => {
    const { page, limit, skip } = getPagination(query);
    const match = { buyerId: user.id };
    const { value: status, error } = readStatus(query.status, PAYMENT_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;

    const total = await payments.countDocuments(match);
    const items = await payments.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    return { status: 200, body: pageBody("Payments fetched", await withNames(items), total, { page, limit }) };
};

/** Admin list across the marketplace. */
export const adminList = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = {};
    const { value: status, error } = readStatus(query.status, PAYMENT_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;
    const orderId = asString(query.orderId);
    if (orderId) {
        if (!isValidId(orderId)) return bad("orderId must be a valid id");
        match.orderId = orderId;
    }

    const total = await payments.countDocuments(match);
    const items = await payments.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    return { status: 200, body: pageBody("Payments fetched", await withNames(items), total, { page, limit }) };
};

// ---------------------------------------------------------------------------
// Admin refund (verified against Stripe, then finalized locally)
// ---------------------------------------------------------------------------

export const refundOrder = async (admin, orderId) => {
    if (!stripe) return { status: 503, body: { message: "Payments are not configured (set STRIPE_SECRET_KEY)" } };
    if (!isValidId(orderId)) return bad("Invalid order id");

    const payment = await payments.findOne({ orderId, status: "paid" }, { sort: { createdAt: -1 } });
    if (!payment) return { status: 409, body: { message: "No paid payment found for this order" } };
    if (!payment.transactionId) return { status: 409, body: { message: "This payment has no charge to refund yet" } };

    try {
        await stripe.refunds.create({ payment_intent: payment.transactionId, amount: cents(payment.amount) });
    } catch (err) {
        if (err?.code !== "charge_already_refunded") {
            console.error("Stripe refund failed:", err.message);
            return { status: 502, body: { message: "Stripe could not refund this payment" } };
        }
    }
    // Reflect locally even if Stripe says already-refunded (idempotent).
    const now = new Date();
    await payments.updateOne({ _id: payment._id, status: { $ne: "refunded" } }, { $set: { status: "refunded", refundedAt: now, refundedBy: admin.id, updatedAt: now } });
    await orders.updateOne(
        { _id: new ObjectId(payment.orderId), paymentStatus: { $ne: "refunded" } },
        { $set: { status: "refunded", paymentStatus: "refunded", updatedAt: now } }
    );
    if (isValidId(payment.listingId)) {
        await listings.updateOne({ _id: new ObjectId(payment.listingId), status: "sold" }, { $set: { status: "approved", updatedAt: now } });
    }
    return { status: 200, body: { message: "Payment refunded", data: { orderId, amount: payment.amount, currency: payment.currency } } };
};
