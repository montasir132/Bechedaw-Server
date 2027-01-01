import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";

import { requireRole, normalizeRole } from "../src/middlewares/authMiddleware.js";
import { auditLogs, categories, listings, orders, pageViews, passwordResetRequests, payments, reviews, sellerApplications, users, websiteFeedback } from "../src/config/db.js";
import * as adminService from "../src/modules/admin/admin.service.js";
import * as analyticsService from "../src/modules/analytics/analytics.service.js";
import * as feedbackService from "../src/modules/feedback/feedback.service.js";
import * as listingService from "../src/modules/listings/listings.service.js";
import * as orderService from "../src/modules/orders/orders.service.js";
import * as paymentService from "../src/modules/payments/payments.service.js";
import * as subscriptionService from "../src/modules/subscription/subscription.service.js";
import * as reviewService from "../src/modules/reviews/reviews.service.js";
import * as userService from "../src/modules/user/user.service.js";
import { getFreeSlots } from "../src/utils/subscription.js";
import { stripe, stripeWebhookSecret } from "../src/config/stripe.js";
import * as passwordResetService from "../src/modules/passwordReset/passwordReset.service.js";
import { detectLanguage, extractSearchIntent, looksLikeMarketplaceQuery, status as assistantStatus } from "../src/modules/assistant/assistant.service.js";
import * as wishlistService from "../src/modules/wishlist/wishlist.service.js";
import { attachUserNames, getPagination } from "../src/utils/helpers.js";

function stub(target, key, value) {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (previous) Object.defineProperty(target, key, previous);
        else delete target[key];
    };
}

function runGate(gate, user) {
    let status = null;
    let body = null;
    let next = false;
    const res = {
        status(code) { status = code; return this; },
        send(value) { body = value; return this; },
    };
    gate({ user }, res, () => { next = true; });
    return { status, body, next };
}

test("role normalization preserves legacy roles and role gates reject the wrong role", () => {
    assert.equal(normalizeRole("vendor "), "seller");
    assert.equal(normalizeRole("customer"), "user");
    assert.equal(normalizeRole("ADMIN"), "admin");

    const adminGate = requireRole("admin");
    assert.equal(runGate(adminGate, { role: "user" }).status, 403);
    assert.equal(runGate(adminGate, { role: "seller" }).status, 403);
    assert.equal(runGate(adminGate, { role: "admin" }).next, true);
});

test("listing creation takes seller/status fields from server-side identity and policy", async () => {
    const sellerId = new ObjectId().toHexString();
    const categoryId = new ObjectId();
    let inserted;
    const restoreCategory = stub(categories, "findOne", async () => ({ _id: categoryId, name: "Audit category", isActive: true }));
    // create() reads the free-slot state fresh (user doc + counted listings).
    const restoreUser = stub(users, "findOne", async () => ({ subscriptionPlan: "free" }));
    const restoreCount = stub(listings, "countDocuments", async () => 0);
    const restoreInsert = stub(listings, "insertOne", async (doc) => {
        inserted = doc;
        return { insertedId: new ObjectId() };
    });
    try {
        const result = await listingService.create(
            { id: sellerId, role: "seller", sellerStatus: "approved", sellerSuspended: false },
            {
                title: "Audit test item",
                description: "A test listing used by the backend test suite.",
                price: 25,
                categoryId: categoryId.toHexString(),
                condition: "used",
                location: "Dhaka",
                images: ["https://images.unsplash.com/photo-test"],
                sellerId: "attacker-controlled-id",
                status: "approved",
                isFeatured: true,
                views: 900,
            },
        );
        assert.equal(result.status, 201);
        assert.equal(inserted.sellerId, sellerId);
        assert.equal(inserted.status, "pending");
        assert.equal(inserted.isFeatured, false);
        assert.equal(inserted.views, 0);
    } finally {
        restoreInsert();
        restoreCount();
        restoreUser();
        restoreCategory();
    }
});

test("listing updates reject suspended sellers and invalid identifiers without database writes", async () => {
    let reads = 0;
    const restore = stub(listings, "findOne", async () => {
        reads += 1;
        return { _id: new ObjectId(), sellerId: "seller-1", title: "Existing item" };
    });
    try {
        const invalidId = await listingService.update({ id: "seller-1", role: "seller" }, "bad-id", { title: "Changed item" });
        assert.equal(invalidId.status, 400);
        assert.equal(reads, 0);

        const suspended = await listingService.update(
            { id: "seller-1", role: "seller", sellerStatus: "approved", sellerSuspended: true },
            new ObjectId().toHexString(),
            { title: "Changed item" },
        );
        assert.equal(suspended.status, 403);
        assert.equal(reads, 1);
    } finally {
        restore();
    }
});

test("order cancellation compare-and-set returns conflict when payment races cancellation", async () => {
    const id = new ObjectId();
    let updateFilter;
    const restoreFind = stub(orders, "findOne", async () => ({
        _id: id,
        buyerId: "buyer-1",
        sellerId: "seller-1",
        listingId: new ObjectId().toHexString(),
        status: "pending",
        paymentStatus: "unpaid",
    }));
    const restoreUpdate = stub(orders, "updateOne", async (filter) => {
        updateFilter = filter;
        return { matchedCount: 0 };
    });
    try {
        const result = await orderService.cancel({ id: "buyer-1", role: "user" }, id.toHexString());
        assert.equal(result.status, 409);
        assert.equal(updateFilter.status, "pending");
        assert.equal(updateFilter.paymentStatus, "unpaid");
    } finally {
        restoreUpdate();
        restoreFind();
    }
});

test("only the buyer may mark a shipped order delivered", async () => {
    const id = new ObjectId();
    const restoreFind = stub(orders, "findOne", async () => ({
        _id: id,
        buyerId: "buyer-1",
        sellerId: "seller-1",
        listingId: new ObjectId().toHexString(),
        status: "shipped",
        paymentStatus: "paid",
    }));
    let writes = 0;
    const restoreUpdate = stub(orders, "updateOne", async () => {
        writes += 1;
        return { matchedCount: 1 };
    });
    try {
        const denied = await orderService.markDelivered({ id: "seller-1", role: "seller" }, id.toHexString());
        assert.equal(denied.status, 403);
        assert.equal(writes, 0);

        const delivered = await orderService.markDelivered({ id: "buyer-1", role: "user" }, id.toHexString());
        assert.equal(delivered.status, 200);
        assert.equal(writes, 1);
    } finally {
        restoreUpdate();
        restoreFind();
    }
});

test("reviews require a delivered order owned by the authenticated buyer", async () => {
    const orderId = new ObjectId();
    const order = {
        _id: orderId,
        buyerId: "buyer-1",
        sellerId: "seller-1",
        listingId: new ObjectId().toHexString(),
        status: "delivered",
    };
    let inserted;
    const restoreFindOrder = stub(orders, "findOne", async () => order);
    const restoreFindReview = stub(reviews, "findOne", async () => null);
    const restoreInsert = stub(reviews, "insertOne", async (doc) => {
        inserted = doc;
        return { insertedId: new ObjectId() };
    });
    try {
        const missingRating = await reviewService.create(
            { id: "buyer-1", role: "user" },
            { orderId: orderId.toHexString(), comment: "Good item" },
        );
        assert.equal(missingRating.status, 400);

        const wrongBuyer = await reviewService.create(
            { id: "buyer-2", role: "user" },
            { orderId: orderId.toHexString(), rating: 5, comment: "Good item" },
        );
        assert.equal(wrongBuyer.status, 403);

        const result = await reviewService.create(
            { id: "buyer-1", role: "user" },
            { orderId: orderId.toHexString(), rating: 5, comment: "Good item", reviewerId: "spoofed" },
        );
        assert.equal(result.status, 201);
        assert.equal(inserted.reviewerId, "buyer-1");
        assert.equal(inserted.sellerId, "seller-1");
    } finally {
        restoreInsert();
        restoreFindReview();
        restoreFindOrder();
    }
});

test("profile updates cannot change roles or account authorization fields", async () => {
    const result = await userService.updateProfile(
        { id: new ObjectId().toHexString(), role: "user" },
        { name: "Audit User", role: "admin" },
    );
    assert.equal(result.status, 403);
});

test("payment creation rejects malformed listing ids before creating an order", async () => {
    const result = await paymentService.createCheckout(
        { id: "buyer-1", role: "user", name: "Audit Buyer", phone: "+880 123456789" },
        {
            listingId: "not-an-object-id",
            shippingAddress: { recipient: "Audit Buyer", phone: "+880 123456789", line1: "1 Audit Road", city: "Dhaka" },
        },
    );
    assert.equal(result.status, stripe ? 400 : 503);
});

test("webhook rejects an invalid signature and never accepts an unsigned paid event", async () => {
    const body = Buffer.from(JSON.stringify({ id: "evt_audit_invalid", type: "checkout.session.completed", data: { object: { payment_status: "paid" } } }));
    const result = await subscriptionService.handleWebhook(body, "t=1,v1=invalid");
    assert.equal(result.status, stripe && stripeWebhookSecret ? 400 : 503);
});

test("a repeated Stripe refund webhook does not repeat the local refund writes", async () => {
    const payment = {
        _id: new ObjectId(),
        orderId: new ObjectId().toHexString(),
        listingId: new ObjectId().toHexString(),
        transactionId: "pi_audit_already_refunded",
        status: "refunded",
    };
    let writes = 0;
    const restoreFind = stub(payments, "findOne", async () => payment);
    const restoreUpdate = stub(payments, "updateOne", async () => {
        writes += 1;
        return { matchedCount: 1 };
    });
    try {
        const event = {
            type: "charge.refunded",
            data: { object: { payment_intent: payment.transactionId } },
        };
        assert.equal(await paymentService.handleOrderWebhook(event), true);
        assert.equal(await paymentService.handleOrderWebhook(event), true);
        assert.equal(writes, 0);
    } finally {
        restoreUpdate();
        restoreFind();
    }
});

// ---------------------------------------------------------------------------
// Phase 2 — admin role management
// ---------------------------------------------------------------------------

test("role changes refuse self-edits, protect the last admin, and write an audit trail", async () => {
    const actorId = new ObjectId().toHexString();
    const targetId = new ObjectId().toHexString();
    const actor = { id: actorId, role: "admin", email: "admin@bechedaw.test" };

    let target = null; // what users.findOne returns
    let activeAdmins = 2; // what users.countDocuments returns
    let updateSet = null; // captured $set of the role write
    let auditDoc = null; // captured audit insert
    let writes = 0;

    const restoreFind = stub(users, "findOne", async () => target);
    const restoreCount = stub(users, "countDocuments", async () => activeAdmins);
    const restoreUpdate = stub(users, "updateOne", async (filter, update) => {
        writes += 1;
        updateSet = update.$set;
        return { matchedCount: 1 };
    });
    const restoreAudit = stub(auditLogs, "insertOne", async (doc) => {
        auditDoc = doc;
        return { insertedId: new ObjectId() };
    });
    try {
        // invalid role -> 400, no database access at all
        const badRole = await adminService.updateUserRole(actor, targetId, { role: "superuser" });
        assert.equal(badRole.status, 400);
        assert.equal(writes, 0);
        const missingRole = await adminService.updateUserRole(actor, targetId, {});
        assert.equal(missingRole.status, 400);
        assert.equal(auditDoc, null);

        // unknown target -> 404
        target = null;
        const missing = await adminService.updateUserRole(actor, targetId, { role: "user" });
        assert.equal(missing.status, 404);

        // changing your own role -> 400 (blocks self-promotion AND self-demotion)
        target = { _id: new ObjectId(actorId), role: "admin", email: actor.email };
        const self = await adminService.updateUserRole(actor, actorId, { role: "seller" });
        assert.equal(self.status, 400);
        assert.equal(self.body.message, "You can't change your own role");
        assert.equal(writes, 0);

        // demoting the last active admin -> 400
        target = { _id: new ObjectId(targetId), role: "admin", email: "other@bechedaw.test" };
        activeAdmins = 1;
        const lastAdmin = await adminService.updateUserRole(actor, targetId, { role: "user" });
        assert.equal(lastAdmin.status, 400);
        assert.equal(lastAdmin.body.message, "At least one active administrator must remain");
        assert.equal(writes, 0);

        // a blocked account can never be promoted to admin -> 400
        target = { _id: new ObjectId(targetId), role: "user", email: "blocked@bechedaw.test", isBanned: true };
        const blockedPromote = await adminService.updateUserRole(actor, targetId, { role: "admin" });
        assert.equal(blockedPromote.status, 400);
        assert.equal(writes, 0);

        // happy path: legacy alias input is stored canonically and audited
        target = { _id: new ObjectId(targetId), role: "customer", email: "legacy@bechedaw.test", name: "Legacy User" };
        const promoted = await adminService.updateUserRole(actor, targetId, { role: "vendor" });
        assert.equal(promoted.status, 200);
        assert.equal(updateSet.role, "seller");
        assert.equal(updateSet.sellerStatus, "approved");
        assert.equal(updateSet.sellerSuspended, false);
        assert.equal(updateSet.businessName, "Legacy User");
        assert.ok(updateSet.updatedAt instanceof Date);
        assert.equal(auditDoc.action, "role_change");
        assert.equal(auditDoc.actorId, actorId);
        assert.equal(auditDoc.actorEmail, actor.email);
        assert.equal(auditDoc.targetId, targetId);
        assert.equal(auditDoc.targetEmail, "legacy@bechedaw.test");
        assert.equal(auditDoc.previousRole, "user"); // "customer" normalized
        assert.equal(auditDoc.newRole, "seller"); // "vendor" normalized
        assert.ok(auditDoc.createdAt instanceof Date);
    } finally {
        restoreAudit();
        restoreUpdate();
        restoreCount();
        restoreFind();
    }

    // The service itself is only reachable behind verifyAdmin — non-admins
    // are rejected by the role gate before any business logic runs.
    assert.equal(runGate(requireRole("admin"), { role: "user" }).status, 403);
    assert.equal(runGate(requireRole("admin"), { role: "seller" }).status, 403);
    assert.equal(runGate(requireRole("admin"), { role: "admin" }).next, true);
});

// ---------------------------------------------------------------------------
// Phase 4 — three free listings
// ---------------------------------------------------------------------------

test("the free listing limit counts 3 slots, skips rejected, and never blocks premium", async () => {
    const sellerId = new ObjectId().toHexString();
    const categoryId = new ObjectId();
    let used = 3;
    let premium = false;
    let capturedFilter = null;
    let inserted = 0;

    const body = {
        title: "Limited test item",
        description: "A listing used to exercise the free plan limit.",
        price: 40,
        categoryId: categoryId.toHexString(),
        condition: "used",
        location: "Dhaka",
        images: ["https://images.unsplash.com/photo-limit-test"],
    };
    const seller = { id: sellerId, role: "seller", sellerStatus: "approved", sellerSuspended: false };

    const restoreCategory = stub(categories, "findOne", async () => ({ _id: categoryId, name: "Audit category", isActive: true }));
    const restoreUser = stub(users, "findOne", async () =>
        premium ? { subscriptionPlan: "premium", subscriptionStatus: "active" } : { subscriptionPlan: "free" }
    );
    const restoreCount = stub(listings, "countDocuments", async (filter) => {
        capturedFilter = filter;
        return used;
    });
    const restoreInsert = stub(listings, "insertOne", async () => {
        inserted += 1;
        return { insertedId: new ObjectId() };
    });
    try {
        const blocked = await listingService.create(seller, body);
        assert.equal(blocked.status, 403);
        assert.equal(blocked.body.code, "LISTING_LIMIT_REACHED"); // client Premium-popup contract
        assert.deepEqual(blocked.body.data, { used: 3, limit: 3, remaining: 0, premium: false });
        assert.equal(inserted, 0);
        // The counted statuses are pending/approved/sold/inactive — NOT rejected.
        assert.equal(capturedFilter.sellerId, sellerId);
        assert.deepEqual(capturedFilter.status.$in, ["pending", "approved", "sold", "inactive"]);
        assert.ok(!capturedFilter.status.$in.includes("rejected"));

        // Premium is unlimited even far above the free cap.
        premium = true;
        used = 9;
        const overCap = await listingService.create(seller, body);
        assert.equal(overCap.status, 201);
        assert.equal(inserted, 1);

        // Under the cap the free plan creates the listing as usual.
        premium = false;
        used = 2;
        const underCap = await listingService.create(seller, body);
        assert.equal(underCap.status, 201);
        assert.equal(inserted, 2);
    } finally {
        restoreInsert();
        restoreCount();
        restoreUser();
        restoreCategory();
    }
});

test("getFreeSlots reports usage with a floor of zero and null remaining for premium", async () => {
    const userId = new ObjectId().toHexString();
    let used = 5;
    let premium = false;
    const restoreUser = stub(users, "findOne", async () =>
        premium ? { subscriptionPlan: "premium", subscriptionStatus: "active" } : { subscriptionPlan: "free" }
    );
    const restoreCount = stub(listings, "countDocuments", async () => used);
    try {
        assert.deepEqual(await getFreeSlots({ id: userId }), { used: 5, limit: 3, remaining: 0, premium: false });
        used = 1;
        assert.deepEqual(await getFreeSlots({ id: userId }), { used: 1, limit: 3, remaining: 2, premium: false });
        premium = true;
        assert.deepEqual(await getFreeSlots({ id: userId }), { used: 1, limit: 3, remaining: null, premium: true });
    } finally {
        restoreCount();
        restoreUser();
    }
});

test("seller delete withdraws a listing without orders and refuses one with order history", async () => {
    const id = new ObjectId();
    const seller = { id: "seller-1", role: "seller", sellerStatus: "approved", sellerSuspended: false };
    let orderRefs = 0;
    let updateSet = null;
    let hardDeletes = 0;

    const restoreFind = stub(listings, "findOne", async () => ({ _id: id, sellerId: "seller-1", title: "Existing item", status: "approved" }));
    const restoreOrders = stub(orders, "countDocuments", async () => orderRefs);
    const restoreUpdate = stub(listings, "updateOne", async (filter, update) => {
        updateSet = update.$set;
        return { matchedCount: 1 };
    });
    const restoreDelete = stub(listings, "deleteOne", async () => {
        hardDeletes += 1;
        return { deletedCount: 1 };
    });
    try {
        orderRefs = 1;
        const refused = await listingService.remove(seller, id.toHexString());
        assert.equal(refused.status, 409);
        assert.equal(refused.body.message, "This listing has order history and can't be removed");
        assert.equal(updateSet, null);

        orderRefs = 0;
        const withdrawn = await listingService.remove(seller, id.toHexString());
        assert.equal(withdrawn.status, 200);
        assert.equal(withdrawn.body.message, "Listing withdrawn");
        assert.equal(updateSet.status, "inactive");
        assert.ok(updateSet.updatedAt instanceof Date);
        assert.equal(hardDeletes, 0); // the seller path is never a hard delete
    } finally {
        restoreDelete();
        restoreUpdate();
        restoreOrders();
        restoreFind();
    }
});

// ---------------------------------------------------------------------------
// Phase 5 — order fulfilment gains "preparing"
// ---------------------------------------------------------------------------

test("preparing is a first-class order status in the fulfilment table", () => {
    assert.ok(orderService.ORDER_STATUSES.includes("preparing"));
    assert.deepEqual(orderService.VALID_TRANSITIONS.pending, ["cancelled"]);
    assert.deepEqual(orderService.VALID_TRANSITIONS.confirmed, ["preparing"]);
    assert.deepEqual(orderService.VALID_TRANSITIONS.preparing, ["shipped"]);
    assert.deepEqual(orderService.VALID_TRANSITIONS.shipped, ["delivered"]);
    assert.deepEqual(orderService.VALID_TRANSITIONS.delivered, []);
    // every status is accepted by the ?status= filters (they read ORDER_STATUSES)
    assert.ok(orderService.ORDER_STATUSES.includes("confirmed"));
    assert.ok(orderService.ORDER_STATUSES.includes("shipped"));
});

test("orders move confirmed -> preparing -> shipped and only the buyer can be marked delivered", async () => {
    const id = new ObjectId();
    let current = {
        _id: id,
        buyerId: "buyer-1",
        sellerId: "seller-1",
        listingId: new ObjectId().toHexString(),
        status: "confirmed",
        paymentStatus: "paid",
    };
    let writes = 0;
    const restoreFind = stub(orders, "findOne", async () => ({ ...current }));
    const restoreUpdate = stub(orders, "updateOne", async (filter, update) => {
        if (filter.status !== undefined && filter.status !== current.status) return { matchedCount: 0 };
        writes += 1;
        current = { ...current, ...update.$set };
        return { matchedCount: 1 };
    });
    const seller = { id: "seller-1", role: "seller" };
    try {
        // confirmed can no longer jump straight to shipped
        const skip = await orderService.updateStatus(seller, id.toHexString(), { status: "shipped" });
        assert.equal(skip.status, 409);

        const prep = await orderService.updateStatus(seller, id.toHexString(), { status: "preparing" });
        assert.equal(prep.status, 200);
        assert.equal(current.status, "preparing");

        const ship = await orderService.updateStatus(seller, id.toHexString(), { status: "shipped" });
        assert.equal(ship.status, 200);
        assert.equal(current.status, "shipped");

        // the seller may NOT confirm delivery...
        const denied = await orderService.updateStatus(seller, id.toHexString(), { status: "delivered" });
        assert.equal(denied.status, 403);
        assert.equal(denied.body.message, "Only the buyer can confirm delivery");
        assert.equal(current.status, "shipped");
        assert.equal(writes, 2);

        // ...but an admin may set it on the buyer's behalf
        const byAdmin = await orderService.updateStatus({ id: "admin-1", role: "admin" }, id.toHexString(), { status: "delivered" });
        assert.equal(byAdmin.status, 200);
        assert.equal(current.status, "delivered");
        assert.equal(writes, 3);
    } finally {
        restoreUpdate();
        restoreFind();
    }
});

// ---------------------------------------------------------------------------
// Phase 9 — password recovery (admin-reviewed, Better Auth compatible hash)
// ---------------------------------------------------------------------------

test("password reset hashes with Better Auth's scrypt format and verifies round-trip", async () => {
    const hash = await passwordResetService.hashPassword("TestPass123");
    const [salt, key] = hash.split(":");
    assert.equal(salt.length, 32);
    assert.equal(key.length, 128);
    assert.equal(await passwordResetService.verifyPassword(hash, "TestPass123"), true);
    assert.equal(await passwordResetService.verifyPassword(hash, "WrongPass1"), false);
    // two hashes of the same password use different salts
    assert.notEqual(await passwordResetService.hashPassword("TestPass123"), hash);
});

test("password policy mirrors registration and request/reset validation rejects bad input", async () => {
    assert.match(passwordResetService.validatePassword("short"), /8-128/);
    assert.match(passwordResetService.validatePassword("alllowercase1"), /uppercase and lowercase/);
    assert.equal(passwordResetService.validatePassword("GoodPass1"), null);

    const badEmail = await passwordResetService.requestReset({ email: "not-an-email" });
    assert.equal(badEmail.status, 400);

    const badReset = await passwordResetService.resetPassword({ token: "x", newPassword: "GoodPass1" });
    assert.equal(badReset.status, 400);
    const weakReset = await passwordResetService.resetPassword({ token: "a".repeat(40), newPassword: "weak" });
    assert.equal(weakReset.status, 400);
    // unknown-but-well-formed token is a generic 400 (never reveals existence).
    // Stubbed so the test never opens a database connection.
    const restoreFind = stub(passwordResetRequests, "findOne", async () => null);
    try {
        const unknown = await passwordResetService.resetPassword({ token: "a".repeat(43), newPassword: "GoodPass1" });
        assert.equal(unknown.status, 400);
        assert.equal(unknown.body.message, "Invalid or expired reset code");
    } finally {
        restoreFind();
    }
});

// ---------------------------------------------------------------------------
// Phase 12 — bilingual assistant (pure detection / intent logic)
// ---------------------------------------------------------------------------

test("assistant detects Bangla, Banglish and English", () => {
    assert.equal(detectLanguage("ঢাকায় ৩০ হাজার টাকার মধ্যে ফোন আছে?"), "bn");
    assert.equal(detectLanguage("dhakay 30 hajarer moddhe phone ache?"), "bn-latn");
    assert.equal(detectLanguage("How do I become a seller?"), "en");
});

test("assistant extracts budget, city and product keywords from Bangla and English", () => {
    const bn = extractSearchIntent("ঢাকায় ৩০ হাজার টাকার মধ্যে ফোন আছে?");
    assert.equal(bn.maxPrice, 30000);
    assert.equal(bn.city, "dhaka");
    assert.ok(bn.keywords.includes("phone"));
    assert.ok(!bn.keywords.some((k) => /^\d+$/.test(k)), "digits must not leak into keywords");

    const en = extractSearchIntent("Show me laptops under 30000");
    assert.equal(en.maxPrice, 30000);
    assert.ok(en.keywords.includes("laptops"));

    const bengaliDigits = extractSearchIntent("ঢাকায় ২৫ হাজার টাকার মধ্যে বাইক");
    assert.equal(bengaliDigits.maxPrice, 25000);
    assert.equal(bengaliDigits.city, "dhaka");
    assert.ok(bengaliDigits.keywords.includes("bike"));
});

test("assistant separates marketplace questions from unrelated questions", () => {
    assert.equal(looksLikeMarketplaceQuery("ঢাকায় ৩০ হাজার টাকার মধ্যে ফোন আছে?"), true);
    assert.equal(looksLikeMarketplaceQuery("Show me laptops under 30000"), true);
    assert.equal(looksLikeMarketplaceQuery("dhakay phone ache?"), true);
    assert.equal(looksLikeMarketplaceQuery("What is the capital of France?"), false);
    assert.equal(looksLikeMarketplaceQuery("Who won the football match yesterday?"), false);
});

test("getPagination tolerates a missing query (wishlist 500 regression)", () => {
    assert.deepEqual(getPagination(undefined), { page: 1, limit: 10, skip: 0 });
    assert.deepEqual(getPagination({}), { page: 1, limit: 10, skip: 0 });
    assert.deepEqual(getPagination({ page: "2", limit: "5" }), { page: 2, limit: 5, skip: 5 });
});

test("wishlist list returns saved listings in order and drops missing ones", async () => {
    const userId = new ObjectId().toHexString();
    const keep = new ObjectId();
    const gone = new ObjectId();
    const restoreUser = stub(users, "findOne", async () => ({ wishlist: [String(keep), String(gone)] }));
    const restoreFind = stub(listings, "find", () => ({ toArray: async () => [{ _id: keep, title: "Kept", status: "approved" }] }));
    try {
        // No query argument at all (the old controller bug) must not throw.
        const r = await wishlistService.list({ id: userId });
        assert.equal(r.status, 200);
        assert.equal(r.body.total, 1);
        assert.equal(String(r.body.data[0]._id), String(keep));
    } finally {
        restoreUser();
        restoreFind();
    }
});

test("wishlist toggle adds once (addToSet) and removes on second call", async () => {
    const userId = new ObjectId().toHexString();
    const listingId = new ObjectId();
    let saved = [];
    const restoreListing = stub(listings, "findOne", async () => ({ _id: listingId, status: "approved" }));
    const restoreUser = stub(users, "findOne", async () => ({ wishlist: [...saved] }));
    const restoreUpdate = stub(users, "updateOne", async (_f, update) => {
        if (update.$addToSet) saved = [...new Set([...saved, String(listingId)])];
        if (update.$pull) saved = saved.filter((x) => x !== String(listingId));
        return { matchedCount: 1 };
    });
    try {
        const add = await wishlistService.toggle({ id: userId }, { listingId: String(listingId) });
        assert.equal(add.body.data.wishlisted, true);
        assert.deepEqual(saved, [String(listingId)]);
        const remove = await wishlistService.toggle({ id: userId }, { listingId: String(listingId) });
        assert.equal(remove.body.data.wishlisted, false);
        assert.deepEqual(saved, []);
        const badId = await wishlistService.toggle({ id: userId }, { listingId: "nope" });
        assert.equal(badId.status, 400);
    } finally {
        restoreListing();
        restoreUser();
        restoreUpdate();
    }
});

test("attachUserNames flags sellerPremium only for active approved premium", async () => {
    const active = new ObjectId();
    const expired = new ObjectId();
    const pastDue = new ObjectId();
    const free = new ObjectId();
    const docs = [
        { _id: active, name: "Active", subscriptionPlan: "premium", subscriptionStatus: "active" },
        { _id: expired, name: "Expired", subscriptionPlan: "premium", subscriptionStatus: "active", subscriptionExpiresAt: new Date(Date.now() - 1000) },
        // subscriptionStatus wins over dates: past_due is never premium.
        { _id: pastDue, name: "PastDue", subscriptionPlan: "premium", subscriptionStatus: "past_due", subscriptionExpiresAt: new Date(Date.now() + 864e5) },
        { _id: free, name: "Free", subscriptionPlan: "free" },
    ];
    const restoreFind = stub(users, "find", () => ({ toArray: async () => docs }));
    try {
        const items = [{ sellerId: String(active) }, { sellerId: String(expired) }, { sellerId: String(pastDue) }, { sellerId: String(free) }, { sellerId: "missing" }];
        const out = await attachUserNames(items, "sellerId");
        assert.deepEqual(out.map((i) => i.sellerPremium), [true, false, false, false, false]);
        assert.equal(out[0].sellerName, "Active");
        assert.equal(out[4].sellerName, null);
        // Raw subscription fields must not leak onto listing payloads.
        assert.ok(!("subscriptionPlan" in out[0]));
    } finally {
        restoreFind();
    }
});

test("audit log listing filters by targetId for per-user role history", async () => {
    let seenFilter = null;
    const chain = {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async toArray() { return [{ _id: new ObjectId(), action: "role_change" }]; },
    };
    const restoreFind = stub(auditLogs, "find", (filter) => { seenFilter = filter; return chain; });
    const restoreCount = stub(auditLogs, "countDocuments", async () => 1);
    try {
        const r = await adminService.listAuditLogs({ action: "role_change", targetId: "user-123" });
        assert.equal(r.status, 200);
        assert.equal(seenFilter.action, "role_change");
        assert.equal(seenFilter.targetId, "user-123");
        assert.equal(r.body.total, 1);
    } finally {
        restoreFind();
        restoreCount();
    }
});

test("assistant status reports language support and now-unavailable Gemini as local engine", async () => {
    const s = await assistantStatus();
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.data.languages, ["en", "bn", "bn-latn"]);
    assert.ok(Array.isArray(s.body.data.suggestedQuestions));
    assert.ok(s.body.data.suggestedQuestions.some((q) => q.lang === "bn"));
});
