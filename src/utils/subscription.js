// Premium/free-plan business rules, shared by the subscription and
// dashboard modules. Subscription state lives on the user document and is
// written ONLY by the verified Stripe flow (/verifyCheckout + /webhook + the
// admin approval endpoints).

export const PREMIUM_SUBSCRIPTION_STATUSES = ["active", "trialing"];

export const isPremium = (vendor) => {
    if (!vendor || vendor.subscriptionPlan !== "premium") return false;
    // subscriptionStatus is kept current by the webhook and wins when present
    // (past_due / canceled → not premium). Older records without it fall back
    // to the expiry date.
    if (vendor.subscriptionStatus) return PREMIUM_SUBSCRIPTION_STATUSES.includes(vendor.subscriptionStatus);
    return !vendor.subscriptionExpiresAt || new Date(vendor.subscriptionExpiresAt).getTime() > Date.now();
};

export const subscriptionProjection = { subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1 };

// Free plan: at most 3 listings (surfaced to sellers as plan info by
// /getSubscription). Premium: unlimited.
export const FREE_PLAN_MAX_ACTIVE_ITEMS = 3;

// Stripe's raw status → the four values the dashboard renders
// (active | inactive | cancelled | past_due).
const DASHBOARD_SUBSCRIPTION_STATUSES = ["active", "inactive", "cancelled", "past_due"];
export const displaySubscriptionStatus = (vendor, premium) => {
    const raw = String(vendor.subscriptionStatus ?? "").trim().toLowerCase();
    const mapped = raw === "canceled" ? "cancelled" : raw === "trialing" ? "active" : raw;
    if (DASHBOARD_SUBSCRIPTION_STATUSES.includes(mapped)) return mapped;
    return premium ? "active" : "inactive";
};
