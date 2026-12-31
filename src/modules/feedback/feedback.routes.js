// Website feedback endpoints: paths + middleware wiring only.
import express from "express";
import { requireAuth, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit, byUser } from "../../utils/rateLimit.js";
import * as feedbackController from "./feedback.controller.js";

const router = express.Router();

// Signed-in users only; 5 submissions per hour per user (the 7-day cooldown
// lives in the service and is the real guard).
router.post(
    "/submitWebsiteFeedback",
    requireAuth,
    rateLimit({ windowMs: 60 * 60 * 1000, max: 5, key: byUser, ns: "submitWebsiteFeedback" }),
    handle("Could not submit feedback", feedbackController.create)
);

// Admin
router.get("/getWebsiteFeedback", verifyAdmin, handle("Could not fetch feedback", feedbackController.list));

export default router;
