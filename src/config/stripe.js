import "./env.js"; // makes sure dotenv ran before we read the keys
import Stripe from "stripe";

const stripeKey = process.env.STRIPE_SECRET_KEY;

export const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
export const premiumPriceId = process.env.STRIPE_PREMIUM_PRICE_ID;

if (!stripeKey) {
    console.warn("STRIPE_SECRET_KEY is not set: /verifyCheckout and /webhook will be unavailable.");
}

// The Stripe SDK throws when constructed with no key, so stay null instead and
// let each Stripe endpoint answer 503 "not configured" (payments.service.js).
export const stripe = stripeKey ? new Stripe(stripeKey) : null;
