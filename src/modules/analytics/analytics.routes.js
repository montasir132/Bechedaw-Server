// Analytics endpoints: marketplace overview + tracking are wired here.
// /getMarketplaceAnalytics is admin-only; /getSellerAnalytics and
// /getBuyerAnalytics are scoped to the signed-in JWT user; /trackPageView is
// public (optionalAuth so logged-in visitors still get their userId attached).
import express from "express";
import { optionalAuth, requireAuth, requireRole, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit } from "../../utils/rateLimit.js";
import * as analyticsController from "./analytics.controller.js";

const router = express.Router();

router.get("/getMarketplaceAnalytics", verifyAdmin, handle("Could not fetch analytics", analyticsController.overview));

// 120 requests/minute per IP (default key) — one row per page load at most.
router.post(
    "/trackPageView",
    optionalAuth,
    rateLimit({ windowMs: 60_000, max: 120, ns: "trackPageView" }),
    handle("Could not record page view", analyticsController.track)
);

router.get(
    "/getSellerAnalytics",
    requireAuth,
    requireRole("seller"),
    handle("Could not fetch analytics", analyticsController.seller)
);
router.get("/getBuyerAnalytics", requireAuth, handle("Could not fetch analytics", analyticsController.buyer));

export default router;
