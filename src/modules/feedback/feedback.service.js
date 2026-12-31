// Website feedback: a 5-star rating + optional comment about the SITE itself
// (the popup), completely separate from the per-order product/seller reviews.
// One submission per user per 7 days (cooldown), plus an in-memory rate limit
// on the route. Admin read is paginated with one aggregation for the stats.
import { websiteFeedback } from "../../config/db.js";
import { attachUserNames, getPagination, pageBody } from "../../utils/helpers.js";
import { bad, intInRange, strInRange, trimmed } from "../../utils/validate.js";

const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CONTEXT = 100;

export const create = async (user, body) => {
    if (body?.rating === undefined || body?.rating === null) return bad("rating is required");
    const rating = Number(body.rating);
    if (!intInRange(rating, 1, 5)) return bad("rating must be a whole number from 1 to 5");

    // Comment: optional; when present it is either empty or 2-1000 chars.
    let comment = "";
    if (body?.comment !== undefined && body?.comment !== null) {
        if (typeof body.comment !== "string") return bad("comment must be a string");
        comment = trimmed(body.comment);
        if (comment.length > 0 && !strInRange(comment, 2, 1000)) {
            return bad("comment must be 2-1000 characters");
        }
    }

    // Context: optional free-text (e.g. which action opened the popup), <=100 chars.
    let context = null;
    if (body?.context !== undefined && body?.context !== null) {
        if (typeof body.context !== "string") return bad("context must be a string");
        context = trimmed(body.context);
        if (context.length > MAX_CONTEXT) return bad(`context must be at most ${MAX_CONTEXT} characters`);
        if (!context) context = null;
    }

    // Cooldown: a submission newer than 7 days blocks the next one.
    const cooldownSince = new Date(Date.now() - COOLDOWN_MS);
    const recent = await websiteFeedback.findOne({ userId: user.id, createdAt: { $gt: cooldownSince } });
    if (recent) {
        return {
            status: 429,
            body: { message: "Thanks! You recently shared feedback — you can share more in a few days." },
        };
    }

    const doc = { userId: user.id, rating, comment, context, createdAt: new Date() };
    const result = await websiteFeedback.insertOne(doc);
    return { status: 201, body: { message: "Thanks for your feedback!", data: { ...doc, id: String(result.insertedId) } } };
};

/** Admin list: paginated items + { count, average, distribution } in one facet. */
export const list = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = {};
    const minRaw = query.minRating;
    if (minRaw !== undefined && minRaw !== "") {
        const min = Number(minRaw);
        if (!intInRange(min, 1, 5)) return bad("minRating must be a whole number from 1 to 5");
        match.rating = { $gte: min };
    }

    const [total, items, facetRows] = await Promise.all([
        websiteFeedback.countDocuments(match),
        websiteFeedback.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
        // Single aggregation: totals + per-rating distribution for the same filter.
        websiteFeedback.aggregate([
            { $match: match },
            {
                $facet: {
                    totals: [{ $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$rating" } } }],
                    dist: [{ $group: { _id: "$rating", n: { $sum: 1 } } }],
                },
            },
        ]).toArray(),
    ]);

    const facet = facetRows[0] ?? { totals: [], dist: [] };
    const t = facet.totals[0];
    const distribution = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
    for (const row of facet.dist) {
        if (row._id >= 1 && row._id <= 5) distribution[String(row._id)] = row.n;
    }
    const stats = {
        count: t?.count ?? 0,
        average: t && t.count ? Math.round((t.total / t.count) * 10) / 10 : 0,
        distribution,
    };

    const out = await attachUserNames(items, "userId"); // userName = submitter's name
    return { status: 200, body: { ...pageBody("Feedback fetched", out, total, { page, limit }), stats } };
};
