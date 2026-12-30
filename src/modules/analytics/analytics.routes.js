// Analytics endpoints: admin only.
import express from "express";
import { verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as analyticsController from "./analytics.controller.js";

const router = express.Router();

router.get("/getMarketplaceAnalytics", verifyAdmin, handle("Could not fetch analytics", analyticsController.overview));

export default router;
