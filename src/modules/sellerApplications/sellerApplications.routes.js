// Seller-application endpoints: paths + middleware wiring only.
import express from "express";
import { requireAuth, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit, byUser } from "../../utils/rateLimit.js";
import * as sellerApplicationsController from "./sellerApplications.controller.js";

const router = express.Router();

// Applicants (any signed-in non-seller). The body carries a base64 ID
// document, so this route gets its own JSON limit (mounted in app.js before
// the global 1mb parser) and a generous-but-finite rate limit.
router.post(
    "/applySeller",
    requireAuth,
    rateLimit({ windowMs: 10 * 60_000, max: 5, key: byUser, ns: "applySeller", message: "Too many applications. Please try again later." }),
    handle("Could not submit application", sellerApplicationsController.apply)
);
router.get("/getMyApplication", requireAuth, handle("Could not fetch application", sellerApplicationsController.myApplication));

// Admin
router.get("/getSellerApplications", verifyAdmin, handle("Could not fetch applications", sellerApplicationsController.adminList));
router.get("/getSellerApplication/:id", verifyAdmin, handle("Could not fetch application", sellerApplicationsController.adminGet));
router.patch("/reviewSellerApplication/:id", verifyAdmin, handle("Could not review application", sellerApplicationsController.review));

export default router;
