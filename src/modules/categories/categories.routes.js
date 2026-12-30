// Category endpoints: paths + middleware wiring only.
import express from "express";
import { verifyAdmin } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as categoriesController from "./categories.controller.js";

const router = express.Router();

// Public
router.get("/getCategories", handle("Could not fetch categories", categoriesController.listActive));

// Admin
router.get("/getAllCategories", verifyAdmin, handle("Could not fetch categories", categoriesController.listAll));
router.post("/addCategory", verifyAdmin, handle("Could not create category", categoriesController.create));
router.patch("/updateCategory/:id", verifyAdmin, handle("Could not update category", categoriesController.update));
router.delete("/deleteCategory/:id", verifyAdmin, handle("Could not delete category", categoriesController.remove));

export default router;
