// Premium/free-plan business rules, shared by the subscription and
// dashboard modules. Subscription state lives on the user document and is
// written ONLY by the verified Stripe flow (/verifyCheckout + /webhook + the
// admin approval endpoints).
import { ObjectId } from "mongodb";
import { listings, users } from "../config/db.js";

export const PREMIUM_SUBSCRIPTION_STATUSES = ["active", "trialing"];

export const isPremium = (vendor) => {
    if (!vendor || vendor.subscriptionPlan !== "premium") return false;
    // An expiry date in the past always wins: even if a stale "active"
    // status was never cleaned up by the webhook, an expired subscription
    // must not read as premium (listing limits, premium badge).
    if (vendor.subscriptionExpiresAt && new Date(vendor.subscriptionExpiresAt).getTime() <= Date.now()) return false;
    // Otherwise subscriptionStatus (kept current by the webhook) decides:
    // past_due / canceled are never premium.
    if (vendor.subscriptionStatus) return PREMIUM_SUBSCRIPTION_STATUSES.includes(vendor.subscriptionStatus);
    return true;
};

export const subscriptionProjection = { subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1 };

// Free plan: at most 3 listings (surfaced to sellers as plan info by
// /getSubscription). Premium: unlimited.
export const FREE_PLAN_MAX_ACTIVE_ITEMS = 3;

// ---------------------------------------------------------------------------
// Free listing slots — THE single source of truth for the 3-free-listing rule.
// Used by listings.create (enforcement), getMyListings, the seller dashboard
// and /getSubscription so the number can never diverge between endpoints.
// ---------------------------------------------------------------------------

// Statuses that occupy a slot. `rejected` frees the slot; `inactive`
// (withdrawn via the seller delete) STILL counts — deliberate, so a seller
// can't bypass the limit by deleting listings.
export const FREE_SLOT_STATUSES = ["pending", "approved", "sold", "inactive"];

/** How many of this seller's listings occupy a free slot right now. */
export const countFreeSlotListings = async (sellerId) =>
    listings.countDocuments({ sellerId, status: { $in: FREE_SLOT_STATUSES } });

/**
 * Fresh slot usage for a signed-in user. Subscription fields are read from the
 * `user` collection (req.user never carries them) — premium subscribers are
 * unlimited. Returns `{ used, limit, remaining, premium }` where `remaining`
 * is `max(0, limit - used)` on the free plan and `null` when premium.
 */
export const getFreeSlots = async (user) => {
    const userId = typeof user === "string" ? user : user?.id;
    const [account, used] = await Promise.all([
        users.findOne({ _id: new ObjectId(userId) }, { projection: subscriptionProjection }),
        countFreeSlotListings(userId),
    ]);
    const premium = isPremium(account);
    return {
        used,
        limit: FREE_PLAN_MAX_ACTIVE_ITEMS,
        remaining: premium ? null : Math.max(0, FREE_PLAN_MAX_ACTIVE_ITEMS - used),
        premium,
    };
};

// Stripe's raw status → the four values the dashboard renders
// (active | inactive | cancelled | past_due).
const DASHBOARD_SUBSCRIPTION_STATUSES = ["active", "inactive", "cancelled", "past_due"];
export const displaySubscriptionStatus = (vendor, premium) => {
    const raw = String(vendor.subscriptionStatus ?? "").trim().toLowerCase();
    const mapped = raw === "canceled" ? "cancelled" : raw === "trialing" ? "active" : raw;
    if (DASHBOARD_SUBSCRIPTION_STATUSES.includes(mapped)) return mapped;
    return premium ? "active" : "inactive";
};
