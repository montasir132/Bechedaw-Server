// Listing business logic: public browse, seller CRUD, admin moderation.
// NEVER trusts the client for sellerId, status, isFeatured, or views — those
// come from the verified JWT / admin actions / server-side counters only.
import { ObjectId } from "mongodb";
import { categories, listings, orders, reviews, users } from "../../config/db.js";
import { asString, attachUserNames, contains, getPagination, isValidId, pageBody, readStatus, sum, countByStatus } from "../../utils/helpers.js";
import { bad, collect, isImageURL, numInRange, oneOfVal, strInRange, trimmed } from "../../utils/validate.js";
import { getFreeSlots, isPremium } from "../../utils/subscription.js";

export const LISTING_STATUSES = ["pending", "approved", "rejected", "inactive", "sold"];
export const CONDITIONS = ["new", "like-new", "used", "refurbished"];
const SORTS = {
    newest: { createdAt: -1 },
    price_asc: { price: 1 },
    price_desc: { price: -1 },
    popular: { views: -1 },
};
// Order statuses that lock the price: every state a PAID order can be in
// (preparing is paid too — it only exists after confirmation).
const CONFIRMED_ORDER_STATUSES = ["confirmed", "preparing", "shipped", "delivered"];

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const attachCategoryNames = async (items) => {
    const ids = [...new Set(items.map((i) => i.categoryId).filter(isValidId))];
    if (!ids.length) return items;
    const cats = await categories.find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection: { name: 1 } }).toArray();
    const names = new Map(cats.map((c) => [String(c._id), c.name]));
    return items.map((i) => ({ ...i, categoryName: names.get(i.categoryId) ?? null }));
};

/** Resolves ?sort= against SORTS. Returns {sort} or {error}. */
const readSort = (raw) => {
    const s = asString(raw);
    if (!s) return { sort: SORTS.newest };
    return SORTS[s] ? { sort: SORTS[s] } : { error: `sort must be ${Object.keys(SORTS).join(", ")}` };
};

/** Every field a brand-new listing must carry. */
const REQUIRED_LISTING_FIELDS = ["title", "description", "price", "categoryId", "condition", "location", "images"];

/**
 * Validates listing fields. Only fields present in `body` are checked (partial
 * updates); with `requireAll` every required key must be present AND non-null —
 * otherwise an absent field is silently dropped from `out` and the driver
 * stores `null`, putting corrupt rows into browse.
 */
const validateListing = (body, { requireAll } = {}) => {
    if (requireAll) {
        const missing = REQUIRED_LISTING_FIELDS.filter((k) => body?.[k] === undefined || body?.[k] === null);
        if (missing.length) return { error: `${missing.join(", ")} ${missing.length > 1 ? "are required" : " is required"}` };
    }
    const get = (k) => (requireAll || body?.[k] !== undefined ? body?.[k] : undefined);
    const errors = collect(
        get("title") !== undefined && !strInRange(get("title"), 3, 120) ? "title must be 3-120 characters" : null,
        get("description") !== undefined && !strInRange(get("description"), 10, 2000) ? "description must be 10-2000 characters" : null,
        get("price") !== undefined && !numInRange(get("price"), 0.01, 10_000_000) ? "price must be a number between 0.01 and 10000000" : null,
        get("categoryId") !== undefined && !isValidId(get("categoryId")) ? "categoryId must be a valid category id" : null,
        get("condition") !== undefined && !oneOfVal(get("condition"), CONDITIONS) ? `condition must be ${CONDITIONS.join(", ")}` : null,
        get("location") !== undefined && !strInRange(get("location"), 2, 120) ? "location must be 2-120 characters" : null,
        get("images") !== undefined &&
            (!Array.isArray(get("images")) || get("images").length < 1 || get("images").length > 6 || !get("images").every(isImageURL))
            ? "images must be an array of 1-6 valid image URLs"
            : null
    );
    if (errors) return { error: errors };

    const out = {};
    for (const k of ["title", "description", "condition", "location"]) {
        if (get(k) !== undefined) out[k] = trimmed(get(k));
    }
    if (get("price") !== undefined) out.price = Number(get("price"));
    if (get("categoryId") !== undefined) out.categoryId = trimmed(get("categoryId"));
    if (get("images") !== undefined) out.images = get("images");
    return { value: out };
};

const requireCategory = async (categoryId) => {
    const cat = await categories.findOne({ _id: new ObjectId(categoryId) });
    if (!cat) return { error: "Unknown category" };
    if (!cat.isActive) return { error: `"${cat.name}" is not accepting listings right now` };
    return { category: cat };
};

/**
 * Public visibility: approved listings plus sold ones (a sold item stays
 * browsable and viewable so buyers can revisit it — purchase is blocked in
 * payments.createCheckout, which requires status "approved"). Pending,
 * rejected and inactive never appear.
 */
const publicMatch = () => ({ status: { $in: ["approved", "sold"] } });

// ---------------------------------------------------------------------------
// Public browse
// ---------------------------------------------------------------------------

export const browse = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = publicMatch();

    const search = asString(query.search ?? query.q);
    if (search) match.$or = [{ title: contains(search) }, { description: contains(search) }];

    const category = asString(query.category);
    if (category) {
        if (isValidId(category)) {
            match.categoryId = category;
        } else {
            const doc = await categories.findOne({ name: { $regex: `^${category.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } });
            match.categoryId = doc ? String(doc._id) : "__no_such_category__"; // unknown name -> empty result
        }
    }

    const condition = asString(query.condition);
    if (condition) {
        if (!oneOfVal(condition, CONDITIONS)) return bad(`condition must be ${CONDITIONS.join(", ")}`);
        match.condition = condition;
    }

    const location = asString(query.location);
    if (location) match.location = contains(location);

    for (const key of ["minPrice", "maxPrice"]) {
        const raw = query[key];
        if (raw === undefined || raw === "") continue;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return bad(`${key} must be a non-negative number`);
        match.price = { ...(match.price ?? {}), [key === "minPrice" ? "$gte" : "$lte"]: n };
    }
    if (match.price?.$gte !== undefined && match.price?.$lte !== undefined && match.price.$gte > match.price.$lte) {
        return bad("minPrice cannot be greater than maxPrice");
    }

    const { sort, error } = readSort(query.sort);
    if (error) return bad(error);

    const total = await listings.countDocuments(match);
    let items = await listings.find(match).sort(sort).skip(skip).limit(limit).toArray();
    items = await attachCategoryNames(items);
    items = await attachUserNames(items, "sellerId");
    return { status: 200, body: pageBody("Listings fetched", items, total, { page, limit }) };
};

export const featured = async (query) => {
    const limit = Math.min(Math.max(parseInt(query.limit) || 12, 1), 24);
    // Featured stays approved-only: sold-out items shouldn't be promoted.
    const match = { status: "approved", isFeatured: true };
    const total = await listings.countDocuments(match);
    let items = await listings.find(match).sort({ createdAt: -1 }).limit(limit).toArray();
    items = await attachCategoryNames(items);
    items = await attachUserNames(items, "sellerId");
    return { status: 200, body: pageBody("Featured listings fetched", items, total, { page: 1, limit }) };
};

export const details = async (id, user) => {
    if (!isValidId(id)) return bad("Invalid listing id");
    const doc = await listings.findOne({ _id: new ObjectId(id) });
    if (!doc) return { status: 404, body: { message: "Listing not found" } };

    const privileged = user && (user.role === "admin" || doc.sellerId === user.id);
    if (doc.status !== "approved" && doc.status !== "sold" && !privileged) return { status: 404, body: { message: "Listing not found" } };

    if (doc.status === "approved" || doc.status === "sold") {
        await listings.updateOne({ _id: doc._id }, { $inc: { views: 1 } });
        doc.views = (doc.views ?? 0) + 1;
    }

    const [withCategory] = await attachCategoryNames([doc]);
    const [withSeller] = await attachUserNames([withCategory], "sellerId", { email: false });
    // Extra seller context for the details page (public-safe fields only).
    if (isValidId(doc.sellerId)) {
        const seller = await users.findOne(
            { _id: new ObjectId(doc.sellerId) },
            { projection: { name: 1, image: 1, businessName: 1, createdAt: 1, sellerStatus: 1, subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1 } }
        );
        withSeller.seller = seller
            ? { name: seller.name, image: seller.image ?? null, businessName: seller.businessName ?? null, memberSince: seller.createdAt ?? null, sellerStatus: seller.sellerStatus ?? null, isPremium: isPremium(seller) }
            : null;
    }
    // Review rollup for the details page (empty until the first delivery).
    const [ratingRow] = await reviews
        .aggregate([{ $match: { listingId: id } }, { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } }])
        .toArray();
    withSeller.rating = { average: ratingRow ? Math.round(ratingRow.average * 10) / 10 : 0, count: ratingRow?.count ?? 0 };
    withSeller.id = id;
    return { status: 200, body: { message: "Listing fetched", data: withSeller } };
};

// ---------------------------------------------------------------------------
// Seller CRUD (approved sellers only — enforced by verifyApprovedSeller)
// ---------------------------------------------------------------------------

/**
 * Edit/delete are owner-or-admin by route design (`requireAuth`, so admins
 * stay allowed), but the seller state must be re-checked here: a suspended or
 * not-yet-approved seller is locked out of `getMyListings` by
 * `verifyApprovedSeller` and must not keep write access to their listings.
 * Returns `{status, body}` to reject, or null to proceed.
 */
const assertCanWriteListing = (user) => {
    if (user.role === "admin") return null;
    if (user.sellerStatus !== "approved") {
        return { status: 403, body: { message: "Your seller account must be approved to manage listings" } };
    }
    if (user.sellerSuspended) return { status: 403, body: { message: "Your seller account is suspended" } };
    return null;
};

export const create = async (user, body) => {
    const v = validateListing(body, { requireAll: true });
    if (v.error) return bad(v.error);
    const cat = await requireCategory(v.value.categoryId);
    if (cat.error) return bad(cat.error);

    // Free plan: 3 listings max (rejected frees a slot, withdrawn/inactive
    // still counts — see FREE_SLOT_STATUSES). Premium is unlimited. Slot state
    // is read fresh from the `user` collection via the shared helper.
    const slots = await getFreeSlots(user);
    if (!slots.premium && slots.used >= slots.limit) {
        return {
            status: 403,
            body: {
                message: "Free listing limit reached (3). Subscribe to Premium to create more listings.",
                code: "LISTING_LIMIT_REACHED", // the client keys its Premium popup off this
                data: { used: slots.used, limit: 3, remaining: 0, premium: false },
            },
        };
    }

    const now = new Date();
    const doc = {
        sellerId: user.id, // from the verified JWT — never from the body
        title: v.value.title,
        description: v.value.description,
        price: v.value.price,
        categoryId: v.value.categoryId,
        condition: v.value.condition,
        location: v.value.location,
        images: v.value.images,
        status: "pending", // every new listing waits for admin approval
        isFeatured: false,
        views: 0,
        createdAt: now,
        updatedAt: now,
    };
    const result = await listings.insertOne(doc);
    return { status: 201, body: { message: "Listing submitted for review", data: { ...doc, id: String(result.insertedId) } } };
};

export const update = async (user, id, body) => {
    if (!isValidId(id)) return bad("Invalid listing id");
    const existing = await listings.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Listing not found" } };
    if (user.role !== "admin" && existing.sellerId !== user.id) {
        return { status: 403, body: { message: "You can only edit your own listings" } };
    }
    const denied = assertCanWriteListing(user);
    if (denied) return denied;

    const v = validateListing(body);
    if (v.error) return bad(v.error);
    const update = { ...v.value };
    if (Object.keys(update).length === 0) {
        return bad("Provide at least one field to update: title, description, price, categoryId, condition, location, images");
    }

    if (update.categoryId && update.categoryId !== existing.categoryId) {
        const cat = await requireCategory(update.categoryId);
        if (cat.error) return bad(cat.error);
    }

    // Price is locked once real orders are confirmed — historical amounts must
    // stay consistent with what buyers paid.
    if (update.price !== undefined && update.price !== existing.price) {
        const confirmed = await orders.countDocuments({ listingId: id, status: { $in: CONFIRMED_ORDER_STATUSES } });
        if (confirmed > 0) return bad("Price can't be changed: this listing already has confirmed orders");
    }

    // status / isFeatured / views / sellerId are NEVER editable here (status
    // and featured are admin actions; views are server-side; sellerId is JWT).
    update.updatedAt = new Date();
    await listings.updateOne({ _id: existing._id }, { $set: update });
    return { status: 200, body: { message: "Listing updated" } };
};

export const remove = async (user, id) => {
    if (!isValidId(id)) return bad("Invalid listing id");
    const existing = await listings.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Listing not found" } };
    if (user.role !== "admin" && existing.sellerId !== user.id) {
        return { status: 403, body: { message: "You can only delete your own listings" } };
    }
    const denied = assertCanWriteListing(user);
    if (denied) return denied;

    // SOFT delete: a withdrawn listing is kept (status "inactive") so its
    // history survives AND it keeps occupying its free slot — otherwise the
    // 3-listing limit could be bypassed by deleting. Listings that already
    // have orders can't be withdrawn at all: the order history must stay
    // attached to a real listing document. (Admin hard-delete lives in
    // adminRemove — moderation frees the slot on purpose.)
    const orderCount = await orders.countDocuments({ listingId: id });
    if (orderCount > 0) {
        return { status: 409, body: { message: "This listing has order history and can't be removed" } };
    }
    await listings.updateOne({ _id: existing._id }, { $set: { status: "inactive", updatedAt: new Date() } });
    return { status: 200, body: { message: "Listing withdrawn" } };
};

export const myListings = async (user, query) => {
    const { page, limit, skip } = getPagination(query);
    const match = { sellerId: user.id };

    const { value: status, error } = readStatus(query.status, LISTING_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;

    const search = asString(query.search);
    if (search) match.title = contains(search);

    const { sort, error: sortError } = readSort(query.sort);
    if (sortError) return bad(sortError);

    const [total, items, statusCounts, freeSlots] = await Promise.all([
        listings.countDocuments(match),
        listings.find(match).sort(sort).skip(skip).limit(limit).toArray(),
        countByStatus(listings, { sellerId: user.id }),
        getFreeSlots(user),
    ]);
    return {
        status: 200,
        body: {
            ...pageBody("Listings fetched", items, total, { page, limit }),
            statusCounts: { ...statusCounts, total: sum(statusCounts) },
            freeSlots,
        },
    };
};

// ---------------------------------------------------------------------------
// Admin moderation
// ---------------------------------------------------------------------------

export const adminList = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = {};

    const { value: status, error } = readStatus(query.status, LISTING_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;

    const search = asString(query.search);
    if (search) match.$or = [{ title: contains(search) }, { description: contains(search) }];

    const category = asString(query.category);
    if (category) {
        // Silently dropping an unparseable filter would return the UNFILTERED
        // list while the UI shows a category filter — reject instead.
        if (!isValidId(category)) return bad("category must be a valid category id");
        match.categoryId = category;
    }

    const { sort, error: sortError } = readSort(query.sort);
    if (sortError) return bad(sortError);

    const total = await listings.countDocuments(match);
    let items = await listings.find(match).sort(sort).skip(skip).limit(limit).toArray();
    items = await attachCategoryNames(items);
    items = await attachUserNames(items, "sellerId", { email: true });
    const statusCounts = await countByStatus(listings, {});
    return {
        status: 200,
        body: { ...pageBody("Listings fetched", items, total, { page, limit }), statusCounts: { ...statusCounts, total: sum(statusCounts) } },
    };
};

/** Admin decision: approve or reject a pending listing (optionally with a note). */
export const review = async (id, body) => {
    if (!isValidId(id)) return bad("Invalid listing id");
    const decision = asString(body?.decision);
    if (!oneOfVal(decision, ["approved", "rejected"])) return bad("decision must be approved or rejected");
    const note = body?.message !== undefined ? trimmed(body.message) : undefined;
    if (note !== undefined && note.length > 500) return bad("message must be at most 500 characters");

    const existing = await listings.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Listing not found" } };
    // A sold listing is bound to a paid order — flipping it back to approved
    // here would unsell a paid item without the refund bookkeeping that
    // /refundOrderPayment performs. Admins must refund instead.
    if (existing.status === "sold") {
        return { status: 409, body: { message: "A sold listing can't be re-reviewed — refund its order first" } };
    }

    const update = { status: decision, reviewMessage: note ?? null, updatedAt: new Date() };
    await listings.updateOne({ _id: existing._id, status: { $ne: decision } }, { $set: update });
    return { status: 200, body: { message: `Listing ${decision}`, data: { id, status: decision } } };
};

/** Admin status/feature toggles for listings in any state. */
export const updateStatus = async (id, body) => {
    if (!isValidId(id)) return bad("Invalid listing id");
    const existing = await listings.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Listing not found" } };

    const { value: status, error } = readStatus(body?.status, LISTING_STATUSES);
    if (error) return bad(error);
    const featuredFlag = body?.isFeatured;
    if (featuredFlag !== undefined && typeof featuredFlag !== "boolean") return bad("isFeatured must be a boolean");
    if (!status && featuredFlag === undefined) return bad("Provide status and/or isFeatured");

    const update = { updatedAt: new Date() };
    if (status) update.status = status;
    if (featuredFlag !== undefined) update.isFeatured = featuredFlag;
    await listings.updateOne({ _id: existing._id }, { $set: update });
    return { status: 200, body: { message: "Listing updated", data: { id, ...(status ? { status } : {}), ...(featuredFlag !== undefined ? { isFeatured: featuredFlag } : {}) } } };
};

export const adminRemove = async (id) => {
    if (!isValidId(id)) return bad("Invalid listing id");
    const existing = await listings.findOne({ _id: new ObjectId(id) });
    if (!existing) return { status: 404, body: { message: "Listing not found" } };
    await listings.deleteOne({ _id: existing._id });
    return { status: 200, body: { message: "Listing removed. Existing orders keep their records." } };
};
