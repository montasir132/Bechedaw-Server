// Password recovery endpoints. The public routes are rate-limited; the review
// routes are admin-only. An admin can never read or directly set a password —
// approval only issues a single-use reset code (see service).
import express from "express";
import { verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit } from "../../utils/rateLimit.js";
import * as passwordResetController from "./passwordReset.controller.js";

const router = express.Router();

router.post(
    "/requestPasswordReset",
    rateLimit({ windowMs: 10 * 60 * 1000, max: 3, ns: "requestPasswordReset", message: "Too many recovery requests - please wait a few minutes." }),
    handle("Could not submit recovery request", passwordResetController.requestReset)
);
router.post(
    "/resetPassword",
    rateLimit({ windowMs: 15 * 60 * 1000, max: 5, ns: "resetPassword", message: "Too many reset attempts - please wait a few minutes." }),
    handle("Could not reset password", passwordResetController.resetPassword)
);

router.get("/getPasswordResetRequests", verifyAdmin, handle("Could not fetch recovery requests", passwordResetController.listRequests));
router.patch("/reviewPasswordResetRequest/:id", verifyAdmin, handle("Could not review recovery request", passwordResetController.reviewRequest));

export default router;
