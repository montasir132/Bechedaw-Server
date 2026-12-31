// Dashboard statistics: one aggregate/count per stat instead of many queries.
// Marketplace entities only — legacy PizzaHub stats (pizzas/vendor) are gone.
import { ObjectId } from "mongodb";
import { users, orders, listings, payments, reviews, sellerApplications } from "../../config/db.js";
import { countByStatus, sum, asString } from "../../utils/helpers.js";
import { isPremium, subscriptionProjection, getFreeSlots } from "../../utils/subscription.js";
import { scopeId } from "../../middlewares/authMiddleware.js";

const MARKETPLACE_ORDER = { listingId: { $exists: true } }; // excludes legacy pizza orders

// Seller dashboard: listing funnel + order fulfilment + revenue + plan.
export const sellerStats = async (user) => {
    const sellerId = user.id;
    const [listingCounts, orderCounts, revenue, seller, freeSlots] = await Promise.all([
        countByStatus(listings, { sellerId }),
        countByStatus(orders, { ...MARKETPLACE_ORDER, sellerId }),
        payments
            .aggregate([
                { $match: { sellerId, status: "paid" } },
                { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
            ])
            .toArray(),
        users.findOne({ _id: new ObjectId(sellerId) }, { projection: subscriptionProjection }),
        getFreeSlots(user), // fresh from `user` + listings — same helper as /addListing
    ]);

    return {
        status: 200,
        body: {
            message: "Seller stats fetched successfully",
            data: {
                totalListings: sum(listingCounts),
                activeListings: listingCounts.approved ?? 0,
                pendingListings: listingCounts.pending ?? 0,
                soldListings: listingCounts.sold ?? 0,
                totalOrders: sum(orderCounts),
                pendingOrders: orderCounts.pending ?? 0,
                confirmedOrders: orderCounts.confirmed ?? 0,
                preparingOrders: orderCounts.preparing ?? 0,
                shippedOrders: orderCounts.shipped ?? 0,
                deliveredOrders: orderCounts.delivered ?? 0,
                revenue: revenue[0]?.total ?? 0,
                paidCount: revenue[0]?.count ?? 0,
                subscriptionPlan: isPremium(seller) ? "premium" : "free",
                freeSlots,
            },
        },
    };
};

// Buyer dashboard: their own order history + payments + reviews written.
export const buyerStats = async (user, query) => {
    const buyerId = scopeId(user, asString(query.buyerId));
    const [orderCounts, spent, reviewCount] = await Promise.all([
        countByStatus(orders, { ...MARKETPLACE_ORDER, buyerId }),
        payments.aggregate([
            { $match: { buyerId, status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
        ]).toArray(),
        reviews.countDocuments({ reviewerId: buyerId }),
    ]);

    return {
        status: 200,
        body: {
            message: "Buyer stats fetched successfully",
            data: {
                totalOrders: sum(orderCounts),
                pendingOrders: orderCounts.pending ?? 0,
                confirmedOrders: orderCounts.confirmed ?? 0,
                preparingOrders: orderCounts.preparing ?? 0,
                shippedOrders: orderCounts.shipped ?? 0,
                deliveredOrders: orderCounts.delivered ?? 0,
                cancelledOrders: orderCounts.cancelled ?? 0,
                refundedOrders: orderCounts.refunded ?? 0,
                totalSpent: spent[0]?.total ?? 0,
                reviewsWritten: reviewCount,
            },
        },
    };
};

// Admin dashboard: platform-wide counts across every marketplace collection.
export const adminStats = async () => {
    const [roleRows, listingCounts, orderCounts, paymentsAgg, pendingApplications, pendingListings, paidOrderCount] = await Promise.all([
        // Roles normalized at read time so legacy customer/vendor rows still count.
        users.aggregate([
            { $project: { role: { $toLower: { $trim: { input: { $ifNull: ["$role", ""] } } } } } },
            { $group: { _id: "$role", n: { $sum: 1 } } },
        ]).toArray(),
        countByStatus(listings, {}),
        countByStatus(orders, MARKETPLACE_ORDER),
        payments.aggregate([
            { $group: { _id: "$status", total: { $sum: "$amount" }, n: { $sum: 1 } } },
        ]).toArray(),
        sellerApplications.countDocuments({ status: "pending" }),
        listings.countDocuments({ status: "pending" }),
        // Orders whose money actually landed (order statuses are fulfilment
        // states — "paid" is paymentStatus, not a status value).
        orders.countDocuments({ ...MARKETPLACE_ORDER, paymentStatus: "paid" }),
    ]);

    const roles = {};
    for (const r of roleRows) {
        const canonical = { customer: "user", vendor: "seller" }[r._id] ?? r._id;
        roles[canonical] = (roles[canonical] ?? 0) + r.n;
    }
    const money = Object.fromEntries(paymentsAgg.map((p) => [p._id, { total: p.total, count: p.n }]));

    return {
        status: 200,
        body: {
            message: "Admin stats fetched successfully",
            data: {
                totalUsers: sum(roles),
                totalSellers: roles.seller ?? 0,
                totalBuyers: roles.user ?? 0,
                totalAdmins: roles.admin ?? 0,
                totalListings: sum(listingCounts),
                pendingListings,
                totalOrders: sum(orderCounts),
                paidOrders: paidOrderCount,
                preparingOrders: orderCounts.preparing ?? 0,
                grossRevenue: money.paid?.total ?? 0,
                refundedRevenue: money.refunded?.total ?? 0,
                pendingApplications,
            },
        },
    };
};
