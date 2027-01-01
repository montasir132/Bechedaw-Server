// Shared string/id/query helpers used across every module.
import { ObjectId } from "mongodb";
import { users } from "../config/db.js";
import { isPremium } from "./subscription.js";

export const isValidId = (id) => typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id);
export const asString = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null); // blocks ?x[$ne]=1
export const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const contains = (s) => ({ $regex: escapeRegExp(s), $options: "i" });
/**
 * Matches a CANONICAL role plus its legacy aliases (including the historical
 * "vendor " trailing-space value), so admin filters work before and after the
 * role migration: roleQuery("user") -> { $in: ["user", "customer"] }.
 */
const ROLE_VALUES = { user: ["user", "customer"], seller: ["seller", "vendor", "vendor "], admin: ["admin"] };
export const roleQuery = (role) => {
    const r = String(role ?? "").trim().toLowerCase();
    const legacy = { customer: "user", vendor: "seller" }[r];
    const canonical = legacy ?? r;
    return { $in: ROLE_VALUES[canonical] ?? [r] };
};
export const oneOf = (list) => list.slice(0, -1).join(", ") + " or " + list.at(-1);

export const getPagination = (query) => {
    // `page` is capped: an unbounded value pushes skip past int64 and the
    // driver throws, turning a harmless filter into a 500.
    const q = query ?? {};
    const rawPage = parseInt(q.page, 10);
    const page = Number.isFinite(rawPage) ? Math.min(Math.max(rawPage, 1), 1_000_000) : 1;
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 10, 1), 100);
    return { page, limit, skip: (page - 1) * limit };
};

/** Reads an optional ?status= value. Returns {} if absent, {value} if valid, {error} if not. */
export const readStatus = (raw, allowed) => {
    const s = asString(raw);
    if (!s) return {};
    return allowed.includes(s) ? { value: s } : { error: `status must be ${oneOf(allowed)}` };
};

/** The standard paginated 200 body: { message, data, total, page, limit, totalPages }.
 *  Every doc also gets a string `id` so the client never touches _id directly. */
export const pageBody = (message, data, total, { page, limit }) =>
    ({
        message,
        data: (data ?? []).map((d) => (d && d._id ? { ...d, id: String(d._id) } : d)),
        total,
        page,
        limit,
        totalPages: Math.max(Math.ceil(total / limit), 1),
    });

/** { pending: 3, approved: 5 } for any collection + filter, in a single query. */
export const countByStatus = async (collection, match) => {
    const rows = await collection.aggregate([{ $match: match }, { $group: { _id: "$status", n: { $sum: 1 } } }]).toArray();
    return Object.fromEntries(rows.map((r) => [r._id, r.n]));
};
export const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

/** Adds vendorName to pizzas with ONE extra query (the menu and admin tables show it). */
export const attachVendorNames = async (items) => {
    const ids = [...new Set(items.map((p) => p.vendorId))].filter(isValidId);
    if (!ids.length) return items;
    const vendors = await users.find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection: { name: 1 } }).toArray();
    const names = new Map(vendors.map((v) => [String(v._id), v.name]));
    return items.map((p) => ({ ...p, vendorName: names.get(p.vendorId) ?? null }));
};

/**
 * Adds `<field>Name` (+ optional `<field>Email`) to items with one extra query —
 * the marketplace equivalent of attachVendorNames for sellerId/buyerId fields.
 * The label drops a trailing "Id": sellerId -> sellerName, buyerId -> buyerName.
 */
export const attachUserNames = async (items, field, { email = false } = {}) => {
    const label = field.replace(/Id$/, "");
    const ids = [...new Set(items.map((i) => i[field]))].filter(isValidId);
    // Subscription fields ride along so every payload built on this helper
    // carries a backend-computed `${label}Premium` flag (active+approved
    // premium ONLY - see isPremium in utils/subscription.js). The raw
    // subscription fields themselves are never copied onto the item.
    const projection = email
        ? { name: 1, email: 1, subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1 }
        : { name: 1, subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1 };
    if (!ids.length) return items.map((i) => ({ ...i, [`${label}Name`]: null, [`${label}Premium`]: false }));
    const docs = await users
        .find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }, { projection })
        .toArray();
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    return items.map((item) => {
        const doc = byId.get(item[field]);
        const out = { ...item, [`${label}Name`]: doc?.name ?? null, [`${label}Premium`]: isPremium(doc) };
        if (email) out[`${label}Email`] = doc?.email ?? null;
        return out;
    });
};
