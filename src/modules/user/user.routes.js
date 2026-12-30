// Profile endpoints: paths + middleware wiring only (identical to the old index.js).
import express from "express";
import { requireAuth } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as userController from "./user.controller.js";

const router = express.Router();

router.get("/getProfile", requireAuth, handle("Could not fetch profile", userController.getProfile));
router.patch("/updateProfile", requireAuth, handle("Could not update profile", userController.updateProfile));

export default router;
