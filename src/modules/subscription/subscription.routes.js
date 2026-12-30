// Subscription/Stripe endpoints: paths + middleware wiring only (identical to
// the old index.js). NOTE: /webhook must keep the express.raw mount in app
// setup registered BEFORE express.json() — Stripe signs the exact bytes.
import express from "express";
import { requireAuth, requireRole, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as subscriptionController from "./subscription.controller.js";

const router = express.Router();

router.get("/getSubscription", requireAuth, requireRole("seller"), handle("Could not fetch subscription", subscriptionController.getSubscription));
router.post("/verifyCheckout", requireAuth, requireRole("seller"), handle("Could not verify checkout", subscriptionController.verifyCheckout));
router.post("/webhook", handle("Could not process webhook", subscriptionController.webhook));
router.get("/getTransactions", requireAuth, requireRole("admin", "seller"), handle("Could not fetch transactions", subscriptionController.getTransactions));
router.get("/getSubscriptionPayments", verifyAdmin, handle("Could not fetch subscription payments", subscriptionController.getSubscriptionPayments));
router.post("/approveSubscriptionPayment", verifyAdmin, handle("Could not approve payment", subscriptionController.approveSubscriptionPayment));
router.post("/rejectSubscriptionPayment", verifyAdmin, handle("Could not reject payment", subscriptionController.rejectSubscriptionPayment));
router.post("/refundSubscriptionPayment", verifyAdmin, handle("Could not refund payment", subscriptionController.refundSubscriptionPayment));

export default router;
