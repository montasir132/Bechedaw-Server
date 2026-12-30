// Listing endpoints: paths + middleware wiring only.
// Public browse sees approved listings only (enforced in the service);
// management requires an approved seller or an admin.
import express from "express";
import { optionalAuth, requireAuth, verifyAdmin, verifyApprovedSeller } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import * as listingsController from "./listings.controller.js";

const router = express.Router();

// Public
router.get("/getListings", handle("Could not fetch listings", listingsController.browse));
router.get("/getFeaturedListings", handle("Could not fetch featured listings", listingsController.featured));
router.get("/getListingDetails/:id", optionalAuth, handle("Could not fetch listing", listingsController.details));

// Seller (approved)
router.post("/addListing", verifyApprovedSeller, handle("Could not create listing", listingsController.create));
router.get("/getMyListings", verifyApprovedSeller, handle("Could not fetch listings", listingsController.myListings));
// Ownership (owner or admin) is checked in the service against the JWT user.
router.patch("/updateListing/:id", requireAuth, handle("Could not update listing", listingsController.update));
router.delete("/deleteListing/:id", requireAuth, handle("Could not delete listing", listingsController.remove));

// Admin moderation
router.get("/getAllListings", verifyAdmin, handle("Could not fetch listings", listingsController.adminList));
router.patch("/reviewListing/:id", verifyAdmin, handle("Could not review listing", listingsController.review));
router.patch("/updateListingStatus/:id", verifyAdmin, handle("Could not update listing", listingsController.updateStatus));
router.delete("/adminDeleteListing/:id", verifyAdmin, handle("Could not delete listing", listingsController.adminRemove));

export default router;
