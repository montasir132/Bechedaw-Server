// Wishlist endpoints: paths + middleware wiring only.
import express from "express";
import { requireAuth } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as wishlistController from "./wishlist.controller.js";

const router = express.Router();

router.post("/toggleWishlist", requireAuth, handle("Could not update wishlist", wishlistController.toggle));
router.get("/getWishlist", requireAuth, handle("Could not fetch wishlist", wishlistController.list));

export default router;
