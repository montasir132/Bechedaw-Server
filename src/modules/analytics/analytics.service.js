// Marketplace analytics (admin): MongoDB aggregation pipelines over the real
// collections — no cached/duplicated stat documents to drift out of sync.
import { listings, orders, payments, reviews, sellerApplications, users } from "../../config/db.js";
import { bad } from "../../utils/validate.js";

const MARKETPLACE_ORDER = { listingId: { $exists: true } };

const readDays = (raw) => {
    const n = raw === undefined || raw === "" ? 30 : Number(raw);
    if (!Number.isInteger(n) || n < 7 || n > 90) return { error: "days must be a whole number from 7 to 90" };
    return { days: n };
};

export const overview = async (query) => {
    const { days, error } = readDays(query.days);
    if (error) return bad(error);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const [
        dailyRevenue,
        topCategories,
        topSellers,
        ordersByStatus,
        listingsByStatus,
        usersByRole,
        reviewStats,
        pendingApplications,
    ] = await Promise.all([
        // Revenue per day (paid payments only) — empty days are filled client-side.
        payments.aggregate([
            { $match: { status: "paid", paidAt: { $gte: since } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$paidAt" } }, revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
            { $sort: { _id: 1 } },
        ]).toArray(),

        // Revenue + sold count per category (listings -> categories lookup).
        listings.aggregate([
            { $match: { status: { $in: ["approved", "sold"] } } },
            { $lookup: { from: "categories", localField: "categoryId", foreignField: "_id", as: "category" } },
            { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
            { $group: { _id: "$category.name", listings: { $sum: 1 }, sold: { $sum: { $cond: [{ $eq: ["$status", "sold"] }, 1, 0] } }, avgPrice: { $avg: "$price" } } },
            { $sort: { listings: -1 } },
            { $limit: 8 },
        ]).toArray(),

        // Top sellers by revenue (payments -> users lookup).
        payments.aggregate([
            { $match: { status: "paid" } },
            { $group: { _id: "$sellerId", revenue: { $sum: "$amount" }, sales: { $sum: 1 } } },
            { $lookup: { from: "user", localField: "_id", foreignField: "_id", as: "seller" } },
            { $unwind: { path: "$seller", preserveNullAndEmptyArrays: true } },
            { $project: { revenue: 1, sales: 1, name: "$seller.name" } },
            { $sort: { revenue: -1 } },
            { $limit: 8 },
        ]).toArray(),

        orders.aggregate([{ $match: MARKETPLACE_ORDER }, { $group: { _id: "$status", n: { $sum: 1 } } }]).toArray(),
        listings.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]).toArray(),
        users.aggregate([
            { $project: { role: { $toLower: { $trim: { input: { $ifNull: ["$role", ""] } } } } } },
            { $group: { _id: "$role", n: { $sum: 1 } } },
        ]).toArray(),
        reviews.aggregate([{ $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } }]).toArray(),
        sellerApplications.countDocuments({ status: "pending" }),
    ]);

    const toMap = (rows, key = "n") => Object.fromEntries(rows.map((r) => [r._id, r[key] ?? r.n]));
    const rolesRaw = toMap(usersByRole);
    const roles = {
        user: (rolesRaw.user ?? 0) + (rolesRaw.customer ?? 0),
        seller: (rolesRaw.seller ?? 0) + (rolesRaw.vendor ?? 0),
        admin: rolesRaw.admin ?? 0,
    };

    return {
        status: 200,
        body: {
            message: "Analytics fetched",
            data: {
                windowDays: days,
                revenue: {
                    daily: dailyRevenue.map((d) => ({ date: d._id, revenue: d.revenue, count: d.count })),
                    total: dailyRevenue.reduce((s, d) => s + d.revenue, 0),
                },
                topCategories: topCategories.map((c) => ({ category: c._id ?? "Uncategorized", listings: c.listings, sold: c.sold, avgPrice: Math.round((c.avgPrice ?? 0) * 100) / 100 })),
                topSellers: topSellers.map((s) => ({ sellerId: s._id, name: s.name ?? null, revenue: s.revenue, sales: s.sales })),
                ordersByStatus: toMap(ordersByStatus),
                listingsByStatus: toMap(listingsByStatus),
                usersByRole: roles,
                reviews: { average: reviewStats[0] ? Math.round(reviewStats[0].average * 10) / 10 : 0, count: reviewStats[0]?.count ?? 0 },
                pendingApplications,
            },
        },
    };
};
