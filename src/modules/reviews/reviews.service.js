// Reviews: one review per delivered order, written only by that order's
// buyer. Ratings roll up onto the listing/seller pages. Ownership is derived
// from the verified JWT; reviewerId/sellerId are never taken from the body.
import { ObjectId } from "mongodb";
import { listings, orders, reviews, users } from "../../config/db.js";
import { asString, attachUserNames, getPagination, isValidId, pageBody } from "../../utils/helpers.js";
import { bad, collect, intInRange, strInRange, trimmed } from "../../utils/validate.js";

const RATINGS = { min: 1, max: 5 };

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
        return { ...rest, reviewerName: r.reviewerName }; // reviewerId hidden from public payloads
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

    const order = await orders.findOne({ _id: new ObjectId(orderId), listingId: { $exists: true } });
    if (!order) return { status: 404, body: { message: "Order not found" } };
    if (order.buyerId !== user.id) return { status: 403, body: { message: "You can only review your own orders" } };
    if (order.status !== "delivered") return { status: 409, body: { message: "You can review an order once it is delivered" } };

    const existing = await reviews.findOne({ orderId });
    if (existing) return { status: 409, body: { message: "You already reviewed this order" } };

    const now = new Date();
    const doc = {
        orderId,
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
            return { status: 409, body: { message: "You already reviewed this order" } };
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
// Public reads
// ---------------------------------------------------------------------------

export const forListing = async (listingId, query) => {
    if (!isValidId(listingId)) return bad("Invalid listing id");
    const { page, limit, skip } = getPagination(query);
    const match = { listingId };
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
    const match = { sellerId };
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
