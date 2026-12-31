import { MongoClient } from "mongodb";
import { MONGODB_URI, DB_NAME } from "./env.js";

// One shared client for the whole app. connectDb() is called by the entry
// point BEFORE the server starts listening; nothing else opens a connection.
const client = new MongoClient(MONGODB_URI);

// Collection names are shared with the client's Better Auth adapter:
// user/session/account/verification are auth, everything else is the marketplace.
export const db = client.db(DB_NAME);
export const users = db.collection("user");
export const orders = db.collection("orders");
export const transactions = db.collection("transactions"); // legacy subscription payments

// Marketplace collections (Bechedaw.com)
export const categories = db.collection("categories");
export const listings = db.collection("listings");
export const payments = db.collection("payments");
export const reviews = db.collection("reviews");
export const sellerApplications = db.collection("sellerApplications");
export const auditLogs = db.collection("auditLogs"); // admin action history (role changes, bans, suspensions)
export const websiteFeedback = db.collection("websiteFeedback"); // site-wide rating popup (separate from per-order reviews)
export const pageViews = db.collection("pageViews"); // anonymised page-view tracking (visitorId only, no IP/UA)
export const passwordResetRequests = db.collection("passwordResetRequests"); // admin-reviewed password recovery (hashed one-time codes only)

/** Connects to MongoDB. Exits the process on failure (nothing can run without it). */
export async function connectDb() {
    try {
        await client.connect();
        console.log(`Connected to MongoDB (database: ${DB_NAME})`);
    } catch (err) {
        console.error("MongoDB connection failed:", err.message);
        process.exit(1);
    }
}

/** Indexes make the filtered/sorted lists fast. Safe to run on every start. */
export async function ensureIndexes() {
    // Reviews now allow one product + one seller review per order, so the old
    // unique orderId_1 index must go. It may not exist yet on a fresh
    // database — a failed drop is fine, everything else must still run.
    try {
        await reviews.dropIndex("orderId_1");
    } catch {
        // index does not exist — nothing to drop
    }
    try {
        await Promise.all([
            // Legacy PizzaHub menu/subscription indexes are intentionally NOT
            // created here: the fresh Bechedaw database has no pizza menu, and
            // creating an index would materialise an empty collection.
            transactions.createIndex({ vendorId: 1, createdAt: -1 }),
            // One transaction row per Stripe session: makes /verifyCheckout idempotent
            // even under a race between the API call and the webhook.
            transactions.createIndex(
                { stripeSessionId: 1 },
                { unique: true, partialFilterExpression: { stripeSessionId: { $exists: true } } }
            ),

            // ---- Marketplace (Bechedaw.com) ----
            // Public browse: approved listings newest-first / by price / by views.
            listings.createIndex({ status: 1, createdAt: -1 }),
            listings.createIndex({ status: 1, price: 1 }),
            listings.createIndex({ status: 1, views: -1 }),
            listings.createIndex({ status: 1, isFeatured: 1, createdAt: -1 }),
            listings.createIndex({ sellerId: 1, status: 1 }),
            listings.createIndex({ categoryId: 1, status: 1 }),
            // Category names are unique (case-insensitive via collation).
            categories.createIndex({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } }),
            // Order lists for both sides of every trade.
            orders.createIndex({ buyerId: 1, createdAt: -1 }),
            orders.createIndex({ sellerId: 1, createdAt: -1 }),
            orders.createIndex({ listingId: 1, createdAt: -1 }),
            // Prevent duplicate payable orders for the same buyer+listing.
            orders.createIndex(
                { buyerId: 1, listingId: 1 },
                { unique: true, partialFilterExpression: { paymentStatus: "unpaid", status: { $in: ["pending", "confirmed"] } } }
            ),
            // One payment row per Stripe session + per payment intent: makes
            // webhook processing idempotent under retries and races.
            payments.createIndex(
                { stripeSessionId: 1 },
                { unique: true, partialFilterExpression: { stripeSessionId: { $exists: true } } }
            ),
            payments.createIndex(
                { transactionId: 1 },
                { unique: true, partialFilterExpression: { transactionId: { $exists: true } } }
            ),
            payments.createIndex({ orderId: 1 }),
            // One review per (order, type): a buyer can leave a product review
            // AND a seller review for the same order, never two of either.
            // (Legacy missing-type docs index as `type: null` — the old unique
            // orderId_1 index is dropped just below.)
            reviews.createIndex({ orderId: 1, type: 1 }, { unique: true }),
            reviews.createIndex({ listingId: 1, createdAt: -1 }),
            reviews.createIndex({ sellerId: 1, createdAt: -1 }),
            // Website feedback: a user's own history + newest-first admin pages.
            websiteFeedback.createIndex({ userId: 1, createdAt: -1 }),
            websiteFeedback.createIndex({ createdAt: -1 }),
            // Page views: per-day rollups, per-kind rollups, 30-min de-dupe lookups.
            pageViews.createIndex({ day: 1 }),
            pageViews.createIndex({ kind: 1, day: 1 }),
            pageViews.createIndex({ visitorId: 1, path: 1, createdAt: -1 }),
            // Password recovery: one pending request per user, fast admin lists,
            // unique token hash for the single-use reset code.
            passwordResetRequests.createIndex({ userId: 1, status: 1 }),
            passwordResetRequests.createIndex({ status: 1, createdAt: -1 }),
            passwordResetRequests.createIndex({ tokenHash: 1 }, { unique: true, partialFilterExpression: { tokenHash: { $exists: true } } }),
            // One active application per user at a time. The composite index
            // below serves lookups; the unique partial index makes the
            // "one pending application" rule hold under concurrent submits
            // (apply() maps E11000 -> 409).
            sellerApplications.createIndex({ userId: 1, status: 1 }),
            sellerApplications.createIndex(
                { userId: 1 },
                { unique: true, partialFilterExpression: { status: "pending" } }
            ),
            sellerApplications.createIndex({ status: 1, createdAt: -1 }),
            // Admin user management: role filters + name/email search.
            users.createIndex({ role: 1 }),
            users.createIndex({ email: 1 }),
            // Audit log reads: newest-first pages, action-filtered pages, target lookups.
            auditLogs.createIndex({ createdAt: -1 }),
            auditLogs.createIndex({ action: 1, createdAt: -1 }),
            auditLogs.createIndex({ targetId: 1 }),
        ]);
        console.log(`Indexes ready on database "${DB_NAME}"`);
    } catch (err) {
        console.warn("Could not create indexes:", err.message);
    }
}
