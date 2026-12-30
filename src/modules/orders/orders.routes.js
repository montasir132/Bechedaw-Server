// Order endpoints: paths + middleware wiring only.
// Checkout session creation lives in the payments module (/createCheckout).
import express from "express";
import { requireAuth, requireRole, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as ordersController from "./orders.controller.js";

const router = express.Router();

// Buyer
router.get("/getMyOrders", requireAuth, handle("Could not fetch orders", ordersController.myOrders));
router.get("/getOrderDetails/:id", requireAuth, handle("Could not fetch order", ordersController.details));
router.patch("/cancelOrder/:id", requireAuth, handle("Could not cancel order", ordersController.cancel));
router.patch("/markDelivered/:id", requireAuth, handle("Could not update order", ordersController.markDelivered));

// Seller (any seller role — ownership still checked per order in the service)
router.get("/getSellerOrders", requireAuth, requireRole("seller"), handle("Could not fetch orders", ordersController.sellerOrders));
router.patch("/updateOrderStatus/:id", requireAuth, requireRole("seller", "admin"), handle("Could not update order", ordersController.updateStatus));

// Admin
router.get("/getAllOrders", verifyAdmin, handle("Could not fetch orders", ordersController.adminList));

export default router;
