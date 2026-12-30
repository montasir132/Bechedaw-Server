// Category business logic. Categories drive browse filters and the
// marketplace home page; admins own the CRUD, the public only sees active ones.
import { ObjectId } from "mongodb";
import { categories, listings } from "../../config/db.js";
import { asString, isValidId } from "../../utils/helpers.js";
import { bad, collect, isBool, isImageURL, strInRange, trimmed } from "../../utils/validate.js";

const NAME = { min: 2, max: 80 };
const DESC_MAX = 500;

/** Public list: active categories only, stable alphabetical order. */
export const listActive = async () => {
    const data = await categories.find({ isActive: true }).sort({ name: 1 }).toArray();
    return { status: 200, body: { message: "Categories fetched", data: await withListingCounts(data) } };
};

/** Admin list: everything (incl. inactive) for the management table. */
export const listAll = async () => {
    const data = await categories.find({}).sort({ name: 1 }).toArray();
    return { status: 200, body: { message: "Categories fetched", data: await withListingCounts(data) } };
};

/**
 * One aggregation over approved listings gives every category its public
 * listing count (homepage strip + browse filters). Categories with no
 * approved listings report 0 rather than being omitted.
 */
const withListingCounts = async (items) => {
    const rows = await listings
        .aggregate([
            { $match: { status: "approved" } },
            { $group: { _id: "$categoryId", count: { $sum: 1 } } },
        ])
        .toArray();
    const counts = new Map(rows.map((r) => [String(r._id), r.count]));
    return items.map((c) => ({ ...c, listingCount: counts.get(String(c._id)) ?? 0 }));
};

const validateFields = (body, { requireName = true } = {}) => {
    const name = trimmed(body?.name);
    const description = body?.description;
    const image = body?.image;
    const isActive = body?.isActive;

    const errors = collect(
        (requireName || body?.name !== undefined) && !strInRange(name, NAME.min, NAME.max)
            ? `name must be ${NAME.min}-${NAME.max} characters`
            : null,
        description !== undefined && description !== null && typeof description !== "string"
            ? "description must be a string"
            : null,
        description !== undefined && typeof description === "string" && !strInRange(description, 0, DESC_MAX)
            ? `description must be at most ${DESC_MAX} characters`
            : null,
        image !== undefined && image !== null && image !== "" && !isImageURL(image)
            ? "image must be a valid image URL"
            : null,
        isActive !== undefined && !isBool(isActive) ? "isActive must be a boolean" : null
    );
    if (errors) return { error: errors };
    return { name, description: description === undefined ? undefined : trimmed(description), image, isActive };
};

const duplicateName = async (name, excludeId = null) => {
    // Collation on the unique index makes this case-insensitive.
    const q = { name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } };
    if (excludeId) q._id = { $ne: excludeId };
    return Boolean(await categories.findOne(q));
};

export const create = async (body) => {
    const v = validateFields(body);
    if (v.error) return bad(v.error);
    if (await duplicateName(v.name)) return { status: 409, body: { message: "A category with this name already exists" } };

    const doc = {
        name: v.name,
        description: v.description ?? "",
        image: v.image ?? null,
        isActive: v.isActive ?? true,
        createdAt: new Date(),
    };
    let result;
    try {
        result = await categories.insertOne(doc);
    } catch (err) {
        // Two concurrent creates both pass `duplicateName`; the case-insensitive
        // unique index is the real guarantee.
        if (err.code === 11000) return { status: 409, body: { message: "A category with this name already exists" } };
        throw err;
    }
    return { status: 201, body: { message: "Category created", data: { ...doc, id: String(result.insertedId) } } };
};

export const update = async (id, body) => {
    if (!isValidId(id)) return bad("Invalid category id");
    const existing = await categories.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Category not found" } };

    const v = validateFields(body, { requireName: false });
    if (v.error) return bad(v.error);

    const update = {};
    if (v.name !== undefined && v.name !== existing.name) {
        if (await duplicateName(v.name, existing._id)) return { status: 409, body: { message: "A category with this name already exists" } };
        update.name = v.name;
    }
    if (v.description !== undefined) update.description = v.description;
    if (v.image !== undefined) update.image = v.image || null;
    if (v.isActive !== undefined) update.isActive = v.isActive;
    if (Object.keys(update).length === 0) return bad("Provide at least one field to update: name, description, image, isActive");

    try {
        await categories.updateOne({ _id: existing._id }, { $set: update });
    } catch (err) {
        if (err.code === 11000) return { status: 409, body: { message: "A category with this name already exists" } };
        throw err;
    }
    return { status: 200, body: { message: "Category updated" } };
};

/**
 * Delete only when nothing references the category. Categories with listings
 * must be reassigned or deactivated instead — historical orders keep their
 * own denormalized listing snapshots, so this never touches order data.
 */
export const remove = async (id) => {
    if (!isValidId(id)) return bad("Invalid category id");
    const existing = await categories.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Category not found" } };

    const attached = await listings.countDocuments({ categoryId: id });
    if (attached > 0) {
        return {
            status: 409,
            body: { message: `"${existing.name}" still has ${attached} listing(s). Reassign them first, or deactivate the category instead of deleting it.` },
        };
    }
    await categories.deleteOne({ _id: existing._id });
    return { status: 200, body: { message: "Category deleted" } };
};

/** Name -> category resolver shared by listings/orders. Returns null when unknown. */
export const findByName = async (name) => {
    const s = asString(name);
    if (!s) return null;
    const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return categories.findOne({ name: { $regex: `^${escaped}$`, $options: "i" } });
};
