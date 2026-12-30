// Payment endpoints: paths + middleware wiring only.
// NOTE: /webhook lives in the subscription module (raw-body mount) and
// dispatches order events to payments.service.handleOrderWebhook.
import express from "express";
import { requireAuth, requireRole, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit, byUser } from "../../utils/rateLimit.js";
import * as paymentsController from "./payments.controller.js";

const router = express.Router();

// Buyer
router.post(
    "/createCheckout",
    requireAuth,
    requireRole("user", "seller"), // sellers may buy too; admins may not
    rateLimit({ windowMs: 60_000, max: 10, key: byUser, ns: "createCheckout", message: "Too many checkout attempts. Please wait a moment." }),
    handle("Could not start checkout", paymentsController.createCheckout)
);
router.post(
    "/verifyOrderPayment",
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 30, key: byUser, ns: "verifyOrderPayment" }),
    handle("Could not verify payment", paymentsController.verifyOrderPayment)
);
router.get("/getMyPayments", requireAuth, handle("Could not fetch payments", paymentsController.myPayments));

// Admin
router.get("/getPayments", verifyAdmin, handle("Could not fetch payments", paymentsController.adminList));
router.post("/refundOrderPayment/:id", verifyAdmin, handle("Could not refund payment", paymentsController.refundOrder));

export default router;
