// Review endpoints: paths + middleware wiring only.
import express from "express";
import { requireAuth, requireRole, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit, byUser } from "../../utils/rateLimit.js";
import * as reviewsController from "./reviews.controller.js";

const router = express.Router();

// Public
router.get("/getListingReviews/:id", handle("Could not fetch reviews", reviewsController.forListing));
router.get("/getSellerReviews/:id", handle("Could not fetch reviews", reviewsController.forSeller));

// Buyer (the order must be delivered — checked in the service)
router.post(
    "/addReview",
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 10, key: byUser, ns: "addReview" }),
    handle("Could not submit review", reviewsController.create)
);
router.get("/getMyReviews", requireAuth, handle("Could not fetch reviews", reviewsController.myReviews));
router.patch("/updateReview/:id", requireAuth, handle("Could not update review", reviewsController.update));
router.delete("/deleteReview/:id", requireAuth, handle("Could not delete review", reviewsController.remove));

// Seller reply (only on seller-type reviews — ownership checked in the service)
router.patch(
    "/replyReview/:id",
    requireAuth,
    requireRole("seller"),
    handle("Could not reply to review", reviewsController.reply)
);

// Admin
router.get("/getReviews", verifyAdmin, handle("Could not fetch reviews", reviewsController.adminList));
router.delete("/adminDeleteReview/:id", verifyAdmin, handle("Could not delete review", reviewsController.remove));

export default router;
