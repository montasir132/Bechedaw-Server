// Express app assembly — middleware ORDER matters:
//   1. CORS
//   2. express.raw for /webhook  ← MUST stay BEFORE express.json(): Stripe
//      verifies its signature against the exact bytes it sent
//   3. express.json for everything else
//   4. basic routes, then the feature routers, then the fallbacks (last)
// No DB connection and no listen() here — that's server.js.
import { allowedOrigins, DB_NAME } from "./config/env.js";
import express from "express";
import cors from "cors";
import { notFound, errorHandler } from "./middlewares/errorMiddleware.js";
import orderRouter from "./modules/orders/orders.routes.js";
import paymentsRouter from "./modules/payments/payments.routes.js";
import userRouter from "./modules/user/user.routes.js";
import dashboardRouter from "./modules/dashboard/dashboard.routes.js";
import adminRouter from "./modules/admin/admin.routes.js";
import subscriptionRouter from "./modules/subscription/subscription.routes.js";
import categoriesRouter from "./modules/categories/categories.routes.js";
import listingsRouter from "./modules/listings/listings.routes.js";
import sellerApplicationsRouter from "./modules/sellerApplications/sellerApplications.routes.js";
import reviewsRouter from "./modules/reviews/reviews.routes.js";
import wishlistRouter from "./modules/wishlist/wishlist.routes.js";
import analyticsRouter from "./modules/analytics/analytics.routes.js";
import assistantRouter from "./modules/assistant/assistant.routes.js";
import feedbackRouter from "./modules/feedback/feedback.routes.js";
import passwordResetRouter from "./modules/passwordReset/passwordReset.routes.js";

const app = express();

// Behind a reverse proxy (nginx, Vercel) req.ip would otherwise be the proxy
// for EVERY caller, collapsing per-IP rate limits into one shared bucket.
// Opt-in so a directly-exposed dev server can't be IP-spoofed via XFF.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);

app.use(cors({
    origin(origin, callback) {
        // No Origin header = curl / server-to-server / same-origin: allow.
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        console.warn(`CORS blocked origin: ${origin} (allowed: ${allowedOrigins.join(", ")})`);
        callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
    maxAge: 86400, // browsers cache the preflight for a day
}));

// Stripe verifies its webhook signature against the exact bytes it sent, so
// /webhook must read the body BEFORE express.json() consumes the stream.
// Path-scoped: every other route still goes through express.json() as before.
app.use("/webhook", express.raw({ type: "application/json" }));

// Seller applications carry a base64 ID document — this route needs a bigger
// body than the global 1mb limit. Mounted BEFORE express.json() so this parser
// handles it; every other route still goes through the 1mb parser below.
app.use("/applySeller", express.json({ limit: "6mb" }));

app.use(express.json({ limit: "1mb" }));

// ---------------------------------------------------------------------------
// Basic routes
// ---------------------------------------------------------------------------
app.get("/", (req, res) => res.send("Welcome to Bechedaw.com — Community Buy & Sell Marketplace API"));
// The health check reports WHICH database is bound (never the connection
// string) so it is obvious writes land in Bechedaw and not an old database.
app.get("/api/health", (req, res) =>
    res.status(200).send({ message: "Server is healthy", service: "Bechedaw.com API", database: DB_NAME })
);

// ---------------------------------------------------------------------------
// Route registration (each module owns its paths — see src/modules/*/)
// ---------------------------------------------------------------------------
app.use(categoriesRouter);
app.use(listingsRouter);
app.use(sellerApplicationsRouter);
app.use(reviewsRouter);
app.use(wishlistRouter);
app.use(orderRouter);
app.use(paymentsRouter);
app.use(userRouter);
app.use(dashboardRouter);
app.use(adminRouter);
app.use(analyticsRouter);
app.use(assistantRouter);
app.use(subscriptionRouter);
app.use(feedbackRouter);
app.use(passwordResetRouter);

// ---------------------------------------------------------------------------
// Fallbacks (keep these last)
// ---------------------------------------------------------------------------
app.use(notFound);
app.use(errorHandler);

export default app;
