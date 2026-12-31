// Marketplace analytics (admin + scoped seller/buyer views) and page-view
// tracking. Everything numeric is a MongoDB aggregation pipeline over the real
// collections — no cached/duplicated stat documents to drift out of sync, and
// no whole-collection downloads into Node. The only JS-side loops zero-fill a
// bounded calendar (<= 91 days / 12 months) from aggregation results.
import { ObjectId } from "mongodb";
import { listings, orders, pageViews, payments, reviews, sellerApplications, users } from "../../config/db.js";
import { asString, countByStatus, isValidId, sum } from "../../utils/helpers.js";
import { bad } from "../../utils/validate.js";
import { getFreeSlots } from "../../utils/subscription.js";

const MARKETPLACE_ORDER = { listingId: { $exists: true } };
const DAY_MS = 24 * 60 * 60 * 1000;

const readDays = (raw) => {
    const n = raw === undefined || raw === "" ? 30 : Number(raw);
    if (!Number.isInteger(n) || n < 7 || n > 90) return { error: "days must be a whole number from 7 to 90" };
    return { days: n };
};

// ---- calendar helpers (UTC — aligned with $dateToString, no timezone drift) ----
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const monthKey = (d) => new Date(d).toISOString().slice(0, 7);

/** Every UTC day (YYYY-MM-DD) from the start of `since` through today. */
const eachDay = (since) => {
    const start = new Date(since);
    start.setUTCHours(0, 0, 0, 0);
    const out = [];
    for (let t = start.getTime(); t <= Date.now(); t += DAY_MS) out.push(dayKey(t));
    return out;
};

/** First day of the month `n` months back (UTC). */
const monthsAgo = (n) => {
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCMonth(d.getUTCMonth() - n);
    return d;
};

/** The last 12 calendar months (YYYY-MM), oldest first, current month included. */
const eachMonth = () => {
    const out = [];
    for (let i = 11; i >= 0; i--) out.push(monthKey(monthsAgo(i)));
    return out;
};

export const overview = async (query) => {
    const { days, error } = readDays(query.days);
    if (error) return bad(error);
    const since = new Date(Date.now() - days * DAY_MS);
    const monthSince = monthsAgo(11); // start of the oldest of the last 12 months

    const [
        dailyRevenue,
        topCategories,
        topSellers,
        ordersByStatus,
        listingsByStatus,
        usersByRole,
        reviewStats,
        pendingApplications,
        revenueAllTimeRows,
        registrationsDailyRows,
        registrationsMonthlyRows,
        monthlyRevenueRows,
        monthlyOrdersRows,
        visitsRows,
        websiteVisitsRows,
        mostViewedRows,
        listingViewsTotalRows,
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

        // ---- Phase 7 additions (all via aggregation) ----
        // All-time paid revenue.
        payments.aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
        // New account signups per day inside the window.
        users.aggregate([
            { $match: { createdAt: { $gte: since } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, count: { $sum: 1 } } },
            { $sort: { _id: 1 } },
        ]).toArray(),
        // New account signups per month, last 12 months.
        users.aggregate([
            { $match: { createdAt: { $gte: monthSince } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, count: { $sum: 1 } } },
        ]).toArray(),
        // Paid revenue per month (paidAt), last 12 months.
        payments.aggregate([
            { $match: { status: "paid", paidAt: { $gte: monthSince } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } }, revenue: { $sum: "$amount" } } },
        ]).toArray(),
        // Marketplace orders placed per month (createdAt), last 12 months.
        orders.aggregate([
            { $match: { ...MARKETPLACE_ORDER, createdAt: { $gte: monthSince } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, orders: { $sum: 1 } } },
        ]).toArray(),
        // Page views per day in the window, split by kind.
        pageViews.aggregate([
            { $match: { createdAt: { $gte: since } } },
            { $group: {
                _id: "$day",
                views: { $sum: { $cond: [{ $eq: ["$kind", "page"] }, 1, 0] } },
                listingViews: { $sum: { $cond: [{ $eq: ["$kind", "listing"] }, 1, 0] } },
            } },
            { $sort: { _id: 1 } },
        ]).toArray(),
        // Window totals + distinct visitorIds (uniqueVisitors).
        pageViews.aggregate([
            { $match: { createdAt: { $gte: since } } },
            { $group: {
                _id: null,
                total: { $sum: 1 },
                listingViews: { $sum: { $cond: [{ $eq: ["$kind", "listing"] }, 1, 0] } },
                visitors: { $addToSet: "$visitorId" },
            } },
            { $project: { total: 1, listingViews: 1, uniqueVisitors: { $size: "$visitors" } } },
        ]).toArray(),
        // Top 10 approved/sold listings by the views counter, category resolved in-pipeline.
        listings.aggregate([
            { $match: { status: { $in: ["approved", "sold"] } } },
            { $sort: { views: -1 } },
            { $limit: 10 },
            { $lookup: { from: "categories", localField: "categoryId", foreignField: "_id", as: "category" } },
            { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
            { $project: { title: 1, views: { $ifNull: ["$views", 0] }, categoryName: "$category.name" } },
        ]).toArray(),
        // All-time sum of the listings.views counter.
        listings.aggregate([{ $group: { _id: null, total: { $sum: { $ifNull: ["$views", 0] } } } }]).toArray(),
    ]);

    const toMap = (rows, key = "n") => Object.fromEntries(rows.map((r) => [r._id, r[key] ?? r.n]));
    const rolesRaw = toMap(usersByRole);
    const roles = {
        user: (rolesRaw.user ?? 0) + (rolesRaw.customer ?? 0),
        seller: (rolesRaw.seller ?? 0) + (rolesRaw.vendor ?? 0),
        admin: rolesRaw.admin ?? 0,
    };

    const topCategoryItems = topCategories.map((c) => ({ category: c._id ?? "Uncategorized", listings: c.listings, sold: c.sold, avgPrice: Math.round((c.avgPrice ?? 0) * 100) / 100 }));

    // Bounded calendar fills from the aggregation rows (no collection downloads).
    const regDaily = new Map(registrationsDailyRows.map((r) => [r._id, r.count]));
    const regMonthly = new Map(registrationsMonthlyRows.map((r) => [r._id, r.count]));
    const revMonthly = new Map(monthlyRevenueRows.map((r) => [r._id, r.revenue]));
    const ordMonthly = new Map(monthlyOrdersRows.map((r) => [r._id, r.orders]));
    const visitsByDay = new Map(visitsRows.map((r) => [r._id, r]));
    const windowVisits = websiteVisitsRows[0] ?? {};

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
                topCategories: topCategoryItems,
                // Alias the spec's name onto the exact same computation.
                popularCategories: topCategoryItems,
                topSellers: topSellers.map((s) => ({ sellerId: s._id, name: s.name ?? null, revenue: s.revenue, sales: s.sales })),
                ordersByStatus: toMap(ordersByStatus),
                listingsByStatus: toMap(listingsByStatus),
                usersByRole: roles,
                reviews: { average: reviewStats[0] ? Math.round(reviewStats[0].average * 10) / 10 : 0, count: reviewStats[0]?.count ?? 0 },
                pendingApplications,
                // ---- Phase 7 additions ----
                revenueAllTime: revenueAllTimeRows[0]?.total ?? 0,
                registrationsDaily: eachDay(since).map((day) => ({ day, count: regDaily.get(day) ?? 0 })),
                registrationsMonthly: eachMonth().map((month) => ({ month, count: regMonthly.get(month) ?? 0 })),
                monthly: eachMonth().map((month) => ({
                    month,
                    revenue: revMonthly.get(month) ?? 0,
                    orders: ordMonthly.get(month) ?? 0,
                })),
                visits: eachDay(since).map((day) => ({
                    day,
                    views: visitsByDay.get(day)?.views ?? 0,
                    listingViews: visitsByDay.get(day)?.listingViews ?? 0,
                })),
                websiteVisits: {
                    total: windowVisits.total ?? 0,
                    listingViews: windowVisits.listingViews ?? 0,
                    uniqueVisitors: windowVisits.uniqueVisitors ?? 0,
                },
                mostViewedListings: mostViewedRows.map((l) => ({
                    id: String(l._id),
                    title: l.title,
                    views: l.views ?? 0,
                    categoryName: l.categoryName ?? null,
                })),
                listingViewsTotal: listingViewsTotalRows[0]?.total ?? 0,
            },
        },
    };
};

// ---------------------------------------------------------------------------
// Page-view tracking (public, optionalAuth — logged-in users get userId)
// ---------------------------------------------------------------------------

export const track = async (user, body) => {
    const path = typeof body?.path === "string" ? body.path : null;
    if (!path || !path.startsWith("/") || path.length > 300) {
        return bad("path must start with / and be at most 300 characters");
    }
    const visitorId = asString(body?.visitorId);
    if (!visitorId) return bad("visitorId is required");
    if (visitorId.length > 100) return bad("visitorId must be at most 100 characters");

    const listingId = asString(body?.listingId);
    if (listingId && !isValidId(listingId)) return bad("listingId must be a valid id");

    const now = new Date();
    // De-dupe: the same visitor on the same path within 30 minutes (reload or
    // back/forward) is not counted twice.
    const recent = await pageViews.findOne({
        visitorId,
        path,
        createdAt: { $gt: new Date(now.getTime() - 30 * 60 * 1000) },
    });
    if (recent) return { status: 200, body: { recorded: false, deduped: true } };

    // Whitelisted fields ONLY — no IP, no user agent, no names/emails, and
    // nothing else from the body can ever reach the database.
    await pageViews.insertOne({
        path,
        kind: listingId ? "listing" : "page",
        listingId: listingId ?? null,
        visitorId,
        userId: user?.id ?? null, // attached by optionalAuth when a token was sent
        day: now.toISOString().slice(0, 10),
        createdAt: now,
    });
    return { status: 200, body: { recorded: true } };
};

// ---------------------------------------------------------------------------
// Seller analytics (scope = the JWT user id, never a query param)
// ---------------------------------------------------------------------------

export const seller = async (user) => {
    const sellerId = user.id;
    const monthSince = monthsAgo(11);
    const [listingCounts, orderCounts, paidRows, monthlyPaidRows, topRows, freeSlots] = await Promise.all([
        countByStatus(listings, { sellerId }),
        countByStatus(orders, { ...MARKETPLACE_ORDER, sellerId }),
        // One row: all-time paid count + revenue for this seller.
        payments.aggregate([
            { $match: { sellerId, status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]).toArray(),
        payments.aggregate([
            { $match: { sellerId, status: "paid", paidAt: { $gte: monthSince } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } }, revenue: { $sum: "$amount" } } },
        ]).toArray(),
        // Top 8 listings by views, with order count + paid revenue resolved
        // in-pipeline ($lookup) — one aggregation, no per-row queries.
        listings.aggregate([
            { $match: { sellerId } },
            { $sort: { views: -1 } },
            { $limit: 8 },
            { $lookup: {
                from: "orders",
                let: { lid: "$_id" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$listingId", { $toString: "$lid" }] }, listingId: { $exists: true } } },
                    { $count: "n" },
                ],
                as: "orderRows",
            } },
            { $lookup: {
                from: "payments",
                let: { lid: "$_id" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$listingId", { $toString: "$lid" }] }, status: "paid" } },
                    { $group: { _id: null, revenue: { $sum: "$amount" } } },
                ],
                as: "payRows",
            } },
            { $project: {
                title: 1,
                status: 1,
                views: { $ifNull: ["$views", 0] },
                orders: { $ifNull: [{ $first: "$orderRows.n" }, 0] },
                revenue: { $ifNull: [{ $first: "$payRows.revenue" }, 0] },
            } },
        ]).toArray(),
        getFreeSlots(user), // same helper as /addListing and the seller dashboard
    ]);

    const paid = paidRows[0];
    const statusCounts = { ...listingCounts, total: sum(listingCounts) };
    const paidByMonth = new Map(monthlyPaidRows.map((r) => [r._id, r.revenue]));

    return {
        status: 200,
        body: {
            message: "Seller analytics fetched",
            data: {
                totalListings: sum(listingCounts),
                statusCounts,
                activeListings: listingCounts.approved ?? 0,
                pendingListings: listingCounts.pending ?? 0,
                soldListings: listingCounts.sold ?? 0,
                rejectedListings: listingCounts.rejected ?? 0,
                inactiveListings: listingCounts.inactive ?? 0,
                totalSales: paid?.count ?? 0, // paid payment count, all time
                revenue: paid?.total ?? 0, // paid sum, all time
                monthlyRevenue: eachMonth().map((month) => ({ month, revenue: paidByMonth.get(month) ?? 0 })),
                orderStatusCounts: orderCounts,
                topListings: topRows.map((l) => ({
                    id: String(l._id),
                    title: l.title,
                    views: l.views ?? 0,
                    status: l.status,
                    orders: l.orders,
                    revenue: l.revenue,
                })),
                freeSlots,
            },
        },
    };
};

// ---------------------------------------------------------------------------
// Buyer analytics (scope = the JWT user id, never a query param)
// ---------------------------------------------------------------------------

export const buyer = async (user) => {
    const buyerId = user.id;
    const monthSince = monthsAgo(11);
    const [orderCounts, spentRows, account, reviewCount, monthlySpentRows, recent] = await Promise.all([
        countByStatus(orders, { ...MARKETPLACE_ORDER, buyerId }),
        payments.aggregate([
            { $match: { buyerId, status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
        ]).toArray(),
        // Wishlist lives as an array on the user doc — one projected read.
        users.findOne({ _id: new ObjectId(buyerId) }, { projection: { wishlist: 1 } }),
        reviews.countDocuments({ reviewerId: buyerId }),
        payments.aggregate([
            { $match: { buyerId, status: "paid", paidAt: { $gte: monthSince } } },
            { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } }, amount: { $sum: "$amount" } } },
        ]).toArray(),
        orders
            .find({ ...MARKETPLACE_ORDER, buyerId }, { projection: { listingTitle: 1, amount: 1, status: 1, createdAt: 1 } })
            .sort({ createdAt: -1 })
            .limit(5)
            .toArray(),
    ]);

    const spentByMonth = new Map(monthlySpentRows.map((r) => [r._id, r.amount]));

    return {
        status: 200,
        body: {
            message: "Buyer analytics fetched",
            data: {
                totalOrders: sum(orderCounts),
                orderStatusCounts: orderCounts,
                totalSpent: spentRows[0]?.total ?? 0, // own paid payments, all time
                wishlistCount: Array.isArray(account?.wishlist) ? account.wishlist.length : 0,
                reviewsWritten: reviewCount,
                monthlySpending: eachMonth().map((month) => ({ month, amount: spentByMonth.get(month) ?? 0 })),
                recentPurchases: recent.map((o) => ({
                    listingTitle: o.listingTitle ?? null,
                    amount: o.amount ?? 0,
                    status: o.status,
                    createdAt: o.createdAt,
                })),
            },
        },
    };
};
