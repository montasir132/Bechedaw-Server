// Admin business logic: marketplace user management (list, ban, promote to
// seller, suspend seller). Listing moderation lives in the listings module and
// seller applications in sellerApplications — this module only owns `user`.
// Returns { status, body } — never touches req/res.
import { ObjectId } from "mongodb";
import { users } from "../../config/db.js";
import { isValidId, asString, contains, roleQuery, getPagination, pageBody } from "../../utils/helpers.js";
import { normalizeRole } from "../../middlewares/authMiddleware.js";

const USER_LIST_FIELDS = {
    name: 1, email: 1, image: 1, role: 1, isBlocked: 1, isBanned: 1,
    sellerStatus: 1, sellerSuspended: 1, businessName: 1,
    phone: 1, address: 1, createdAt: 1, updatedAt: 1,
};

const CANONICAL_ROLES = ["user", "seller", "admin"];

// User list: search by name/email, optional role filter (accepts canonical and
// legacy role spellings), pagination. Roles in the response are normalized so
// the UI always sees admin/user/seller.
export const listUsers = async (query) => {
    const filter = {};
    const search = asString(query.search);
    if (search) filter.$or = [{ name: contains(search) }, { email: contains(search) }];

    const role = asString(query.role);
    if (role) {
        const accepted = [...CANONICAL_ROLES, "customer", "vendor"];
        if (!accepted.includes(role.toLowerCase())) {
            return { status: 400, body: { message: `role must be ${CANONICAL_ROLES.join(", ")}` } };
        }
        filter.role = roleQuery(role);
    }

    const pg = getPagination(query);
    const [items, total] = await Promise.all([
        users.find(filter, { projection: USER_LIST_FIELDS }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).toArray(),
        users.countDocuments(filter),
    ]);
    const data = items.map((u) => ({ ...u, id: String(u._id), role: normalizeRole(u.role), isBanned: Boolean(u.isBanned ?? u.isBlocked) }));
    return { status: 200, body: pageBody("Users fetched", data, total, pg) };
};

// Ban / Unban (admin). isBanned is canonical; isBlocked is kept in sync so
// legacy readers and the old deployment behave consistently.
export const blockUser = async (user, id, body) => {
    const isBlocked = body?.isBlocked ?? body?.isBanned;
    if (!isValidId(id)) return { status: 400, body: { message: "Invalid user id" } };
    if (typeof isBlocked !== "boolean") return { status: 400, body: { message: "isBlocked must be true or false" } };
    if (id === user.id) return { status: 400, body: { message: "You can't block your own account" } };

    const target = await users.findOne({ _id: new ObjectId(id) }, { projection: { role: 1 } });
    if (!target) return { status: 404, body: { message: "User not found" } };
    // One admin must never be able to lock out every other admin.
    if (isBlocked && normalizeRole(target.role) === "admin") {
        return { status: 400, body: { message: "Admin accounts can't be blocked" } };
    }

    const result = await users.updateOne(
        { _id: new ObjectId(id) },
        { $set: { isBlocked, isBanned: isBlocked, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) return { status: 404, body: { message: "User not found" } };
    return { status: 200, body: { message: isBlocked ? "User banned successfully" : "User unbanned successfully" } };
};

// Admin promotes an existing account to an approved seller. Never touches
// admin accounts and never grants admin to anyone.
export const promoteToSeller = async (id) => {
    if (!isValidId(id)) return { status: 400, body: { message: "Invalid user id" } };
    const target = await users.findOne({ _id: new ObjectId(id) });
    if (!target) return { status: 404, body: { message: "User not found" } };

    const role = normalizeRole(target.role);
    if (role === "admin") return { status: 400, body: { message: "Admin accounts can't be converted to sellers" } };
    if (role === "seller" && target.sellerStatus === "approved" && !target.sellerSuspended) {
        return { status: 409, body: { message: "This user is already an approved seller" } };
    }

    await users.updateOne(
        { _id: target._id },
        {
            $set: {
                role: "seller",
                sellerStatus: "approved",
                sellerSuspended: false,
                businessName: target.businessName || target.name || "Seller",
                updatedAt: new Date(),
            },
        }
    );
    return { status: 200, body: { message: "User promoted to seller" } };
};

// Suspend / reinstate a seller. A suspended seller keeps the role (and buyer
// abilities) but cannot create or manage listings (verifyApprovedSeller).
export const suspendSeller = async (id, body) => {
    const suspended = body?.suspended;
    if (!isValidId(id)) return { status: 400, body: { message: "Invalid user id" } };
    if (typeof suspended !== "boolean") return { status: 400, body: { message: "suspended must be true or false" } };

    const target = await users.findOne({ _id: new ObjectId(id) });
    if (!target) return { status: 404, body: { message: "User not found" } };
    if (normalizeRole(target.role) !== "seller") return { status: 400, body: { message: "This user is not a seller" } };

    await users.updateOne({ _id: target._id }, { $set: { sellerSuspended: suspended, updatedAt: new Date() } });
    return { status: 200, body: { message: suspended ? "Seller suspended" : "Seller reinstated" } };
};
