// Reviews: one review per delivered order, written only by that order's
// buyer. Ratings roll up onto the listing/seller pages. Ownership is derived
// from the verified JWT; reviewerId/sellerId are never taken from the body.
// Since the product/seller split an order may hold TWO reviews: one with
// type "product" (listing page) and one with type "seller" (seller page).
import { ObjectId } from "mongodb";
import { listings, orders, reviews, users } from "../../config/db.js";
import { asString, attachUserNames, getPagination, isValidId, oneOf, pageBody } from "../../utils/helpers.js";
import { bad, collect, intInRange, oneOfVal, strInRange, trimmed } from "../../utils/validate.js";

const RATINGS = { min: 1, max: 5 };
export const REVIEW_TYPES = ["product", "seller"];

/** Average rating for one listing or seller — one aggregation either way. */
export const ratingSummary = async (match) => {
    const [row] = await reviews.aggregate([
        { $match: match },
        { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } },
    ]).toArray();
    return { average: row ? Math.round(row.average * 10) / 10 : 0, count: row?.count ?? 0 };
};

const withReviewer = async (items) => {
    const out = await attachUserNames(items, "reviewerId");
    return out.map((r) => {
        const { reviewerId, ...rest } = r;
        // reviewerId hidden from public payloads; reply/repliedAt always present
        return { ...rest, reviewerName: r.reviewerName, reply: r.reply ?? null, repliedAt: r.repliedAt ?? null };
    });
};

const validateBody = (body, { requireAll } = {}) => {
    if (requireAll && (body?.rating === undefined || body?.rating === null)) {
        return { error: "rating is required" };
    }
    const get = (k) => (requireAll || body?.[k] !== undefined ? body?.[k] : undefined);
    const rating = get("rating");
    const comment = get("comment");
    const errors = collect(
        rating !== undefined && !intInRange(Number(rating), RATINGS.min, RATINGS.max) ? "rating must be a whole number from 1 to 5" : null,
        comment !== undefined && !strInRange(comment, 2, 1000) ? "comment must be 2-1000 characters" : null
    );
    if (errors) return { error: errors };
    const value = {};
    if (rating !== undefined) value.rating = Number(rating);
    if (comment !== undefined) value.comment = trimmed(comment);
    return { value };
};

// ---------------------------------------------------------------------------
// Buyer
// ---------------------------------------------------------------------------

export const create = async (user, body) => {
    const orderId = asString(body?.orderId);
    if (!orderId) return bad("orderId is required");
    if (!isValidId(orderId)) return bad("orderId must be a valid id");

    const v = validateBody(body, { requireAll: true });
    if (v.error) return bad(v.error);

    // Optional type: "product" (listing page) or "seller" (seller page).
    const rawType = body?.type;
    if (rawType !== undefined && rawType !== null && !oneOfVal(rawType, REVIEW_TYPES)) {
        return bad(`type must be ${oneOf(REVIEW_TYPES)}`);
    }
    const type = rawType === undefined || rawType === null ? "product" : rawType;

    const order = await orders.findOne({ _id: new ObjectId(orderId), listingId: { $exists: true } });
    if (!order) return { status: 404, body: { message: "Order not found" } };
    if (order.buyerId !== user.id) return { status: 403, body: { message: "You can only review your own orders" } };
    if (order.status !== "delivered") return { status: 409, body: { message: "You can review an order once it is delivered" } };

    // One duplicate check per (order, type). Legacy docs carry no `type` at
    // all — `{ type: null }` matches them, and they count as product reviews.
    const dupMatch =
        type === "seller" ? { orderId, type: "seller" } : { orderId, type: { $in: ["product", null] } };
    const dupMessage =
        type === "seller" ? "You already reviewed this seller for this order" : "You already reviewed this product";
    const existing = await reviews.findOne(dupMatch);
    if (existing) return { status: 409, body: { message: dupMessage } };

    const now = new Date();
    const doc = {
        orderId,
        type,
        listingId: order.listingId,
        sellerId: order.sellerId,
        reviewerId: user.id, // from the verified JWT
        rating: v.value.rating,
        comment: v.value.comment,
        createdAt: now,
        updatedAt: now,
    };
    let result;
    try {
        result = await reviews.insertOne(doc);
    } catch (err) {
        if (err.code === 11000) {
            return { status: 409, body: { message: dupMessage } };
        }
        throw err;
    }
    return { status: 201, body: { message: "Review submitted", data: { ...doc, id: String(result.insertedId) } } };
};

export const myReviews = async (user, query) => {
    const { page, limit, skip } = getPagination(query);
    const match = { reviewerId: user.id };
    const total = await reviews.countDocuments(match);
    const items = await reviews.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    return { status: 200, body: pageBody("Reviews fetched", items, total, { page, limit }) };
};

export const update = async (user, id, body) => {
    if (!isValidId(id)) return bad("Invalid review id");
    const existing = await reviews.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Review not found" } };
    if (existing.reviewerId !== user.id && user.role !== "admin") {
        return { status: 403, body: { message: "You can only edit your own review" } };
    }
    const v = validateBody(body);
    if (v.error) return bad(v.error);
    if (Object.keys(v.value).length === 0) return bad("Provide rating and/or comment");

    await reviews.updateOne({ _id: existing._id }, { $set: { ...v.value, updatedAt: new Date() } });
    return { status: 200, body: { message: "Review updated" } };
};

export const remove = async (user, id) => {
    if (!isValidId(id)) return bad("Invalid review id");
    const existing = await reviews.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Review not found" } };
    if (existing.reviewerId !== user.id && user.role !== "admin") {
        return { status: 403, body: { message: "You can only delete your own review" } };
    }
    await reviews.deleteOne({ _id: existing._id });
    return { status: 200, body: { message: "Review deleted" } };
};

// ---------------------------------------------------------------------------
// Seller
// ---------------------------------------------------------------------------

/**
 * Seller reply on a seller-type review. Ownership comes from the verified
 * JWT (review.sellerId === user.id) — never from the body. An empty reply
 * clears the previous one (repliedAt is unset so payloads show no reply).
 */
export const reply = async (user, id, body) => {
    if (!isValidId(id)) return bad("Invalid review id");
    const existing = await reviews.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Review not found" } };
    if (existing.type !== "seller") {
        return { status: 400, body: { message: "Only seller reviews can be replied to" } };
    }
    if (existing.sellerId !== user.id) {
        return { status: 403, body: { message: "You can only reply to reviews on your own listings" } };
    }

    const raw = body?.reply;
    if (raw === undefined || raw === null) return bad("reply is required");
    if (typeof raw !== "string") return bad("reply must be a string");
    const text = trimmed(raw);
    if (text.length > 0 && (text.length < 2 || text.length > 1000)) {
        return bad("reply must be 2-1000 characters");
    }

    const now = new Date();
    if (text.length === 0) {
        await reviews.updateOne(
            { _id: existing._id },
            { $set: { reply: "", updatedAt: now }, $unset: { repliedAt: "" } }
        );
    } else {
        await reviews.updateOne(
            { _id: existing._id },
            { $set: { reply: text, repliedAt: now, updatedAt: now } }
        );
    }
    return { status: 200, body: { message: "Reply saved" } };
};

// ---------------------------------------------------------------------------
// Public reads
// ---------------------------------------------------------------------------

export const forListing = async (listingId, query) => {
    if (!isValidId(listingId)) return bad("Invalid listing id");
    const { page, limit, skip } = getPagination(query);
    // Product reviews only; legacy docs without a `type` count as product.
    const match = { listingId, $or: [{ type: "product" }, { type: null }] };
    const [total, items, summary] = await Promise.all([
        reviews.countDocuments(match),
        reviews.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
        ratingSummary(match),
    ]);
    return {
        status: 200,
        body: { ...pageBody("Reviews fetched", await withReviewer(items), total, { page, limit }), rating: summary },
    };
};

export const forSeller = async (sellerId, query) => {
    if (!isValidId(sellerId)) return bad("Invalid seller id");
    const { page, limit, skip } = getPagination(query);
    // Seller reviews only — legacy no-type docs were product reviews, so
    // seller pages simply show none of them.
    const match = { sellerId, type: "seller" };
    const [total, items, summary] = await Promise.all([
        reviews.countDocuments(match),
        reviews.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
        ratingSummary(match),
    ]);
    return {
        status: 200,
        body: { ...pageBody("Reviews fetched", await withReviewer(items), total, { page, limit }), rating: summary },
    };
};

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export const adminList = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = {};
    const sellerId = asString(query.sellerId);
    if (sellerId) {
        if (!isValidId(sellerId)) return bad("sellerId must be a valid id");
        match.sellerId = sellerId;
    }
    const total = await reviews.countDocuments(match);
    const items = await reviews.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    const out = await attachUserNames(items, "reviewerId", { email: true });
    return { status: 200, body: pageBody("Reviews fetched", out, total, { page, limit }) };
};
