import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";

import { requireRole, normalizeRole } from "../src/middlewares/authMiddleware.js";
import { categories, listings, orders, payments, reviews } from "../src/config/db.js";
import * as listingService from "../src/modules/listings/listings.service.js";
import * as orderService from "../src/modules/orders/orders.service.js";
import * as paymentService from "../src/modules/payments/payments.service.js";
import * as subscriptionService from "../src/modules/subscription/subscription.service.js";
import * as reviewService from "../src/modules/reviews/reviews.service.js";
import * as userService from "../src/modules/user/user.service.js";
import { stripe, stripeWebhookSecret } from "../src/config/stripe.js";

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
