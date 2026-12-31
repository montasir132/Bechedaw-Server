// Marketplace order lifecycle. Order status and payment status are ALWAYS
// separate fields: status = fulfilment (pending -> confirmed -> preparing ->
// shipped -> delivered, plus cancelled/refunded), paymentStatus = money state
// (unpaid/paid/failed/refunded). Ownership is derived from the verified JWT —
// buyerId/sellerId in the request body are never trusted.
import { ObjectId } from "mongodb";
import { listings, orders, payments, users } from "../../config/db.js";
import { asString, attachUserNames, contains, getPagination, isValidId, pageBody, readStatus } from "../../utils/helpers.js";
import { bad } from "../../utils/validate.js";
import { stripe } from "../../config/stripe.js";

export const ORDER_STATUSES = ["pending", "confirmed", "preparing", "shipped", "delivered", "cancelled", "refunded"];
export const PAYMENT_STATUSES = ["unpaid", "paid", "failed", "refunded"];

const VALID_TRANSITIONS = {
    // buyer cancels an unpaid order; seller declines an unpaid order
    pending: ["cancelled"],
    // paid (set by Stripe): seller starts preparing the item
    confirmed: ["preparing"],
    // seller ships the prepared item
    preparing: ["shipped"],
    // buyer confirms receipt (seller/admin can never set delivered — see updateStatus)
    shipped: ["delivered"],
    delivered: [],
    cancelled: [],
    refunded: [],
};

const ORDER_FIELDS = {
    buyerId: 1, sellerId: 1, listingId: 1, listingTitle: 1, listingImage: 1,
    amount: 1, currency: 1, status: 1, paymentStatus: 1, shippingAddress: 1,
    createdAt: 1, updatedAt: 1, paidAt: 1, shippedAt: 1, deliveredAt: 1,
};

/** Fetches one order the given user is allowed to see (buyer, seller, admin). */
const findVisibleOrder = async (user, id) => {
    if (!isValidId(id)) return { error: bad("Invalid order id") };
    const order = await orders.findOne({ _id: new ObjectId(id), listingId: { $exists: true } }); // marketplace orders only
    if (!order) return { error: { status: 404, body: { message: "Order not found" } } };
    const allowed = user.role === "admin" || order.buyerId === user.id || order.sellerId === user.id;
    if (!allowed) return { error: { status: 403, body: { message: "You don't have access to this order" } } };
    return { order };
};

const withNames = async (items) => {
    let out = await attachUserNames(items, "buyerId", { email: true });
    out = await attachUserNames(out, "sellerId");
    return out;
};

// ---------------------------------------------------------------------------
// Buyer
// ---------------------------------------------------------------------------

export const myOrders = async (user, query) => {
    const { page, limit, skip } = getPagination(query);
    const match = { buyerId: user.id, listingId: { $exists: true } };
    const { value: status, error } = readStatus(query.status, ORDER_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;
    const { value: paymentStatus, error: payErr } = readStatus(query.paymentStatus, PAYMENT_STATUSES);
    if (payErr) return bad(payErr);
    if (paymentStatus) match.paymentStatus = paymentStatus;

    const total = await orders.countDocuments(match);
    const items = await orders.find(match, { projection: ORDER_FIELDS }).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    return { status: 200, body: pageBody("Orders fetched", await withNames(items), total, { page, limit }) };
};

export const details = async (user, id) => {
    const { order, error } = await findVisibleOrder(user, id);
    if (error) return error;
    const [withBuyer] = await withNames([order]);
    // Payment info for the details page (own order payment records only).
    const payment = await payments.findOne({ orderId: id }, { sort: { createdAt: -1 } });
    let listingDoc = null;
    if (isValidId(order.listingId)) {
        listingDoc = await listings.findOne({ _id: new ObjectId(order.listingId) }, { projection: { status: 1, title: 1, images: 1 } });
    }
    return {
        status: 200,
        body: {
            message: "Order fetched",
            data: {
                ...withBuyer,
                id,
                payment: payment
                    ? { transactionId: payment.transactionId ?? null, amount: payment.amount, method: payment.method ?? null, status: payment.status, paidAt: payment.paidAt ?? null, createdAt: payment.createdAt }
                    : null,
                listing: listingDoc ? { id: String(listingDoc._id), title: listingDoc.title, status: listingDoc.status } : null,
            },
        },
    };
};

/** Buyer cancels their own order while it is still unpaid and pending. */
export const cancel = async (user, id) => {
    const { order, error } = await findVisibleOrder(user, id);
    if (error) return error;
    if (order.buyerId !== user.id) return { status: 403, body: { message: "Only the buyer can cancel this order" } };
    if (order.status !== "pending" || order.paymentStatus !== "unpaid") {
        return { status: 409, body: { message: "Only unpaid orders can be cancelled. Ask an admin for a refund instead." } };
    }

    // Compare-and-set: re-assert the state we just read so a concurrent
    // payment (pending -> confirmed/paid) or seller action can't be overwritten.
    const res = await orders.updateOne(
        { _id: order._id, status: "pending", paymentStatus: "unpaid" },
        { $set: { status: "cancelled", updatedAt: new Date() } }
    );
    if (res.matchedCount === 0) {
        return { status: 409, body: { message: "Order state changed — it may have just been paid. Refresh and try again." } };
    }

    // Only reached if we won the cancel: expire the Stripe session so it can't
    // be paid afterwards (a completed session makes expire() throw, which we
    // swallow — the CAS above already guarantees we didn't cancel a paid order).
    if (order.stripeSessionId && stripe) {
        try {
            await stripe.checkout.sessions.expire(order.stripeSessionId);
        } catch (err) {
            console.warn(`Could not expire Stripe session ${order.stripeSessionId}:`, err.message);
        }
    }

    return { status: 200, body: { message: "Order cancelled" } };
};

/** Buyer confirms receipt after the seller ships. */
export const markDelivered = async (user, id) => {
    const { order, error } = await findVisibleOrder(user, id);
    if (error) return error;
    if (order.buyerId !== user.id) return { status: 403, body: { message: "Only the buyer can confirm delivery" } };
    if (order.status !== "shipped") return { status: 409, body: { message: "Only shipped orders can be marked as delivered" } };
    // Compare-and-set on the state we read — a racing transition loses cleanly.
    const res = await orders.updateOne(
        { _id: order._id, status: "shipped" },
        { $set: { status: "delivered", deliveredAt: new Date(), updatedAt: new Date() } }
    );
    if (res.matchedCount === 0) return { status: 409, body: { message: "Order status changed — refresh and try again" } };
    return { status: 200, body: { message: "Order marked as delivered" } };
};

// ---------------------------------------------------------------------------
// Seller
// ---------------------------------------------------------------------------

export const sellerOrders = async (user, query) => {
    const { page, limit, skip } = getPagination(query);
    const match = { sellerId: user.id, listingId: { $exists: true } };
    const { value: status, error } = readStatus(query.status, ORDER_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;
    const { value: paymentStatus, error: payErr } = readStatus(query.paymentStatus, PAYMENT_STATUSES);
    if (payErr) return bad(payErr);
    if (paymentStatus) match.paymentStatus = paymentStatus;

    const total = await orders.countDocuments(match);
    const items = await orders.find(match, { projection: ORDER_FIELDS }).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    return { status: 200, body: pageBody("Orders fetched", await withNames(items), total, { page, limit }) };
};

/** Seller fulfilment actions: decline an unpaid order, prepare/ship a paid one. */
export const updateStatus = async (user, id, body) => {
    const { order, error } = await findVisibleOrder(user, id);
    if (error) return error;
    const isAdmin = user.role === "admin";
    if (!isAdmin && order.sellerId !== user.id) return { status: 403, body: { message: "You can only update your own orders" } };

    const { value: next, error: statusError } = readStatus(body?.status, ORDER_STATUSES);
    if (statusError) return bad(statusError);
    if (!next) return bad(`status must be ${ORDER_STATUSES.join(", ")}`);

    // Delivery is the BUYER's assertion of receipt — a seller can never claim
    // it through this endpoint (admins may set it on the buyer's behalf).
    if (next === "delivered" && !isAdmin) {
        return { status: 403, body: { message: "Only the buyer can confirm delivery" } };
    }

    const allowed = VALID_TRANSITIONS[order.status] ?? [];
    if (!allowed.includes(next)) {
        return { status: 409, body: { message: `An order can't go from ${order.status} to ${next}` } };
    }
    // Money state can never be flipped through this endpoint.
    const update = { status: next, updatedAt: new Date() };
    if (next === "shipped") update.shippedAt = new Date();
    // Compare-and-set on the status we validated the transition from, so two
    // concurrent seller actions can't both land (e.g. shipped + cancelled).
    const res = await orders.updateOne(
        { _id: order._id, status: order.status },
        { $set: update }
    );
    if (res.matchedCount === 0) return { status: 409, body: { message: "Order status changed — refresh and try again" } };
    return { status: 200, body: { message: `Order marked as ${next}` } };
};

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export const adminList = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = { listingId: { $exists: true } };

    const { value: status, error } = readStatus(query.status, ORDER_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;
    const { value: paymentStatus, error: payErr } = readStatus(query.paymentStatus, PAYMENT_STATUSES);
    if (payErr) return bad(payErr);
    if (paymentStatus) match.paymentStatus = paymentStatus;

    // Search: order id, listing title, or buyer/seller name/email.
    const search = asString(query.search);
    if (search) {
        const clauses = [{ listingTitle: contains(search) }];
        if (isValidId(search)) clauses.push({ _id: new ObjectId(search) });
        const people = await users
            .find({ $or: [{ name: contains(search) }, { email: contains(search) }] }, { projection: { _id: 1 } })
            .toArray();
        if (people.length) {
            const ids = people.map((p) => String(p._id));
            clauses.push({ buyerId: { $in: ids } }, { sellerId: { $in: ids } });
        }
        match.$or = clauses;
    }

    // Date range on createdAt (?from=YYYY-MM-DD&to=YYYY-MM-DD)
    if (asString(query.from) || asString(query.to)) {
        const range = {};
        if (asString(query.from)) {
            const from = new Date(query.from);
            if (Number.isNaN(from.getTime())) return bad("from must be a valid date (YYYY-MM-DD)");
            range.$gte = from;
        }
        if (asString(query.to)) {
            const to = new Date(query.to);
            if (Number.isNaN(to.getTime())) return bad("to must be a valid date (YYYY-MM-DD)");
            to.setHours(23, 59, 59, 999);
            range.$lte = to;
        }
        match.createdAt = range;
    }

    const total = await orders.countDocuments(match);
    const items = await orders.find(match, { projection: ORDER_FIELDS }).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    return { status: 200, body: pageBody("Orders fetched", await withNames(items), total, { page, limit }) };
};

export { findVisibleOrder, VALID_TRANSITIONS };
