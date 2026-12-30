// Wishlist: saved listings stored as an array of listing ids on the user
// document (`user.wishlist`). Only this module ever writes that field —
// /updateProfile rejects it outright.
import { ObjectId } from "mongodb";
import { listings, users } from "../../config/db.js";
import { isValidId, getPagination } from "../../utils/helpers.js";
import { bad } from "../../utils/validate.js";

const WISHLIST_MAX = 200;

/** Adds or removes a listing id; returns the new state. */
export const toggle = async (user, body) => {
    const listingId = body?.listingId;
    if (!isValidId(listingId)) return bad("listingId must be a valid id");

    const listing = await listings.findOne({ _id: new ObjectId(listingId) }, { projection: { _id: 1, status: 1 } });
    if (!listing || (listing.status !== "approved" && listing.status !== "sold")) {
        return { status: 404, body: { message: "Listing not found" } };
    }

    const account = await users.findOne({ _id: new ObjectId(user.id) }, { projection: { wishlist: 1 } });
    const current = Array.isArray(account?.wishlist) ? account.wishlist : [];
    const has = current.includes(listingId);

    if (has) {
        // Atomic pull.
        await users.updateOne({ _id: new ObjectId(user.id) }, { $pull: { wishlist: listingId }, $set: { updatedAt: new Date() } });
        return { status: 200, body: { message: "Removed from wishlist", data: { listingId, wishlisted: false, count: current.length - 1 } } };
    } else {
        // Check limit before adding.
        if (current.length >= WISHLIST_MAX) {
            return { status: 400, body: { message: `Wishlist is full (${WISHLIST_MAX} items). Remove something first.` } };
        }
        // Atomic addToSet.
        await users.updateOne({ _id: new ObjectId(user.id) }, { $addToSet: { wishlist: listingId }, $set: { updatedAt: new Date() } });
        return { status: 200, body: { message: "Added to wishlist", data: { listingId, wishlisted: true, count: current.length + 1 } } };
    }
};

/** The signed-in user's saved listings (missing/deleted ones are dropped). */
export const list = async (user, query) => {
    const { page, limit, skip } = getPagination(query);
    const account = await users.findOne({ _id: new ObjectId(user.id) }, { projection: { wishlist: 1 } });
    const ids = Array.isArray(account?.wishlist) ? account.wishlist.filter(isValidId) : [];
    if (!ids.length) return { status: 200, body: { message: "Wishlist fetched", data: [], total: 0, page, limit, totalPages: 0 } };

    // Only return approved or sold listings (publicly visible).
    const items = await listings.find({
        _id: { $in: ids.map((i) => new ObjectId(i)) },
        status: { $in: ["approved", "sold"] },
    }).toArray();

    // Preserve the saved order.
    const byId = new Map(items.map((i) => [String(i._id), i]));
    const data = ids.map((id) => byId.get(id)).filter(Boolean);

    // Apply pagination to the filtered results.
    const total = data.length;
    const paged = data.slice(skip, skip + limit);
    return { status: 200, body: { message: "Wishlist fetched", data: paged, total, page, limit, totalPages: Math.ceil(total / limit) } };
};
