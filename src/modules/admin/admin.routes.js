// Admin endpoints: paths + middleware wiring only.
// Listing moderation -> listings module; seller applications ->
// sellerApplications module; this module owns user management.
import express from "express";
import { verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as adminController from "./admin.controller.js";

const router = express.Router();

router.get("/getUsers", verifyAdmin, handle("Could not fetch users", adminController.getUsers));
router.patch("/blockUser/:id", verifyAdmin, handle("Could not update user", adminController.blockUser));
router.patch("/updateUserRole/:id", verifyAdmin, handle("Could not update user role", adminController.updateUserRole));
router.patch("/promoteToSeller/:id", verifyAdmin, handle("Could not promote user", adminController.promoteToSeller));
router.patch("/suspendSeller/:id", verifyAdmin, handle("Could not update seller", adminController.suspendSeller));
router.get("/getAuditLogs", verifyAdmin, handle("Could not fetch audit logs", adminController.getAuditLogs));

export default router;
