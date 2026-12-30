// Profile business logic (the `user` collection, non-admin fields).
import { ObjectId } from "mongodb";
import { users } from "../../config/db.js";
import { asString } from "../../utils/helpers.js";
import { scopeId } from "../../middlewares/authMiddleware.js";
import { isImageURL, strInRange } from "../../utils/validate.js";

export const getProfile = async (user, query) => {
    const id = scopeId(user, asString(query.id));
    const profile = await users.findOne({ _id: new ObjectId(id) });
    if (!profile) return { status: 404, body: { message: "User not found" } };
    return { status: 200, body: { message: "Profile fetched successfully", data: { ...profile, id: String(profile._id) } } };
};

// Update Profile: basic fields only; identity/authorization fields are
// rejected outright. Sellers may additionally maintain their public business
// profile (name + description shown on their listings).
export const updateProfile = async (user, body) => {
    const forbidden = [
        "role", "isBlocked", "isBanned", "email", "sellerStatus", "sellerSuspended", "wishlist", "legacyRole",
        // Premium is only ever granted by the verified Stripe flow, never by a profile update.
        "subscriptionPlan", "subscriptionStatus", "subscriptionExpiresAt", "subscriptionStartedAt",
        "stripeCustomerId", "stripeSubscriptionId", "subscriptionPriceId",
    ].filter((f) => body[f] !== undefined);
    if (forbidden.length) {
        return { status: 403, body: { message: `You are not allowed to update: ${forbidden.join(", ")}` } };
    }

    const id = scopeId(user, asString(body.id));
    const update = {};
    // name: 2-80 chars
    const name = asString(body.name);
    if (name) {
        if (!strInRange(name, 2, 80)) return { status: 400, body: { message: "name must be 2-80 characters" } };
        update.name = name;
    }
    // image: must be a valid image URL if provided
    const image = asString(body.image);
    if (image) {
        if (!isImageURL(image)) return { status: 400, body: { message: "image must be a valid image URL" } };
        update.image = image;
    }
    // phone: basic format check
    const phone = asString(body.phone);
    if (phone) {
        if (!/^[+0-9][0-9 +\-()]{5,19}$/.test(phone)) return { status: 400, body: { message: "phone must be a valid phone number" } };
        update.phone = phone;
    }
    // address: max 500 chars
    const address = asString(body.address);
    if (address) {
        if (!strInRange(address, 5, 500)) return { status: 400, body: { message: "address must be 5-500 characters" } };
        update.address = address;
    }
    // Business profile: sellers only (admins editing someone else don't get it
    // through this endpoint — it's the seller's own public storefront data).
    if (user.role === "seller") {
        for (const [field, max] of [["businessName", 120], ["businessDescription", 1000]]) {
            if (body[field] !== undefined) {
                const v = asString(body[field]);
                if (v && v.length <= max) update[field] = v;
                else if (body[field] === null || v === "") update[field] = "";
                else return { status: 400, body: { message: `${field} must be at most ${max} characters` } };
            }
        }
    }
    if (Object.keys(update).length === 0) {
        return {
            status: 400,
            body: { message: user.role === "seller"
                ? "Provide at least one of: name, image, phone, address, businessName, businessDescription"
                : "Provide at least one of: name, image, phone, address" },
        };
    }

    update.updatedAt = new Date();
    const result = await users.updateOne({ _id: new ObjectId(id) }, { $set: update });
    if (result.matchedCount === 0) return { status: 404, body: { message: "User not found" } };
    return { status: 200, body: { message: "Profile updated successfully" } };
};
