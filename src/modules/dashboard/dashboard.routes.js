// Dashboard endpoints: paths + middleware wiring only.
import express from "express";
import { requireAuth, requireRole, verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as dashboardController from "./dashboard.controller.js";

const router = express.Router();

router.get("/sellerDashboardStats", requireAuth, requireRole("seller"), handle("Could not fetch seller stats", dashboardController.sellerDashboardStats));
router.get("/buyerDashboardStats", requireAuth, handle("Could not fetch buyer stats", dashboardController.buyerDashboardStats));
router.get("/adminDashboardStats", verifyAdmin, handle("Could not fetch admin stats", dashboardController.adminDashboardStats));

export default router;
