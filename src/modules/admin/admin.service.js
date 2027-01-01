// Admin business logic: marketplace user management (list, role changes, ban,
// promote to seller, suspend seller), plus the audit trail of those actions.
// Listing moderation lives in the listings module and seller applications in
// sellerApplications — this module only owns `user` and `auditLogs`.
// Returns { status, body } — never touches req/res.
import { ObjectId } from "mongodb";
import { auditLogs, users } from "../../config/db.js";
import { isValidId, asString, contains, roleQuery, getPagination, pageBody } from "../../utils/helpers.js";
import { normalizeRole } from "../../middlewares/authMiddleware.js";
import { isPremium } from "../../utils/subscription.js";

const USER_LIST_FIELDS = {
    name: 1, email: 1, image: 1, role: 1, isBlocked: 1, isBanned: 1,
    sellerStatus: 1, sellerSuspended: 1, businessName: 1,
    subscriptionPlan: 1, subscriptionStatus: 1, subscriptionExpiresAt: 1,
    phone: 1, address: 1, createdAt: 1, updatedAt: 1,
};

const CANONICAL_ROLES = ["user", "seller", "admin"];

/**
 * Appends one document to the `auditLogs` collection. Auditing is
 * observational: a failed write is logged but never turns a successful admin
 * action into a 500. createdAt is stamped here so every audit row is uniform.
 */
const writeAudit = async (doc) => {
    try {
        await auditLogs.insertOne({ ...doc, createdAt: new Date() });
    } catch (err) {
        console.error(`Could not write audit log (${doc.action}):`, err.message);
    }
};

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
    const data = items.map((u) => ({
        ...u,
        id: String(u._id),
        role: normalizeRole(u.role),
        isBanned: Boolean(u.isBanned ?? u.isBlocked),
        // Backend-computed premium flag for the admin badge (active +
        // approved only; expired/cancelled subscriptions read false).
        isPremium: isPremium(u),
    }));
    return { status: 200, body: pageBody("Users fetched", data, total, pg) };
};

// Ban / Unban (admin). isBanned is canonical; isBlocked is kept in sync so
// legacy readers and the old deployment behave consistently.
export const blockUser = async (user, id, body) => {
    const isBlocked = body?.isBlocked ?? body?.isBanned;
    if (!isValidId(id)) return { status: 400, body: { message: "Invalid user id" } };
    if (typeof isBlocked !== "boolean") return { status: 400, body: { message: "isBlocked must be true or false" } };
    if (id === user.id) return { status: 400, body: { message: "You can't block your own account" } };

    const target = await users.findOne({ _id: new ObjectId(id) }, { projection: { role: 1, email: 1, isBlocked: 1, isBanned: 1 } });
    if (!target) return { status: 404, body: { message: "User not found" } };
    // One admin must never be able to lock out every other admin.
    if (isBlocked && normalizeRole(target.role) === "admin") {
        return { status: 400, body: { message: "Admin accounts can't be blocked" } };
    }
    const wasBlocked = target.isBanned === true || target.isBlocked === true;

    const result = await users.updateOne(
        { _id: new ObjectId(id) },
        { $set: { isBlocked, isBanned: isBlocked, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) return { status: 404, body: { message: "User not found" } };
    await writeAudit({
        action: isBlocked ? "user_block" : "user_unblock",
        actorId: user.id ?? null,
        actorEmail: user.email ?? null,
        targetId: id,
        targetEmail: target.email ?? null,
        message: `isBlocked: ${wasBlocked} -> ${isBlocked}`,
    });
    return { status: 200, body: { message: isBlocked ? "User banned successfully" : "User unbanned successfully" } };
};

// Admin promotes an existing account to an approved seller. Never touches
// admin accounts and never grants admin to anyone. `actor` (optional, the
// calling admin) is only used for the audit trail.
export const promoteToSeller = async (id, actor = null) => {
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
    await writeAudit({
        action: "role_change",
        actorId: actor?.id ?? null,
        actorEmail: actor?.email ?? null,
        targetId: id,
        targetEmail: target.email ?? null,
        previousRole: role,
        newRole: "seller",
        message: `role: ${role} -> seller`,
    });
    return { status: 200, body: { message: "User promoted to seller" } };
};

// Suspend / reinstate a seller. A suspended seller keeps the role (and buyer
// abilities) but cannot create or manage listings (verifyApprovedSeller).
// `actor` (optional, the calling admin) is only used for the audit trail.
export const suspendSeller = async (id, body, actor = null) => {
    const suspended = body?.suspended;
    if (!isValidId(id)) return { status: 400, body: { message: "Invalid user id" } };
    if (typeof suspended !== "boolean") return { status: 400, body: { message: "suspended must be true or false" } };

    const target = await users.findOne({ _id: new ObjectId(id) });
    if (!target) return { status: 404, body: { message: "User not found" } };
    if (normalizeRole(target.role) !== "seller") return { status: 400, body: { message: "This user is not a seller" } };

    const wasSuspended = target.sellerSuspended === true;
    await users.updateOne({ _id: target._id }, { $set: { sellerSuspended: suspended, updatedAt: new Date() } });
    await writeAudit({
        action: suspended ? "seller_suspend" : "seller_unsuspend",
        actorId: actor?.id ?? null,
        actorEmail: actor?.email ?? null,
        targetId: id,
        targetEmail: target.email ?? null,
        message: `sellerSuspended: ${wasSuspended} -> ${suspended}`,
    });
    return { status: 200, body: { message: suspended ? "Seller suspended" : "Seller reinstated" } };
};

// PATCH /updateUserRole/:id — admin changes a user's role. Input accepts the
// legacy aliases (customer/vendor) via normalizeRole; the stored value and the
// audit row are always canonical. Rules, in order:
//   * invalid/missing role           -> 400
//   * unknown target                 -> 404
//   * changing your own role         -> 400 (blocks self-promotion AND self-demotion)
//   * demoting the last active admin -> 400
//   * promoting a blocked account    -> 400
// Promotion to seller doubles as approval (same $set as promoteToSeller);
// demotion to user clears sellerStatus so role and seller state stay consistent
// (their listing documents are untouched).
export const updateUserRole = async (actor, id, body) => {
    if (!isValidId(id)) return { status: 400, body: { message: "Invalid user id" } };

    const rawRole = asString(body?.role);
    if (!rawRole) return { status: 400, body: { message: `role must be ${CANONICAL_ROLES.join(", ")}` } };
    const newRole = normalizeRole(rawRole);
    if (!CANONICAL_ROLES.includes(newRole)) {
        return { status: 400, body: { message: `role must be ${CANONICAL_ROLES.join(", ")}` } };
    }

    const target = await users.findOne({ _id: new ObjectId(id) });
    if (!target) return { status: 404, body: { message: "User not found" } };
    if (id === actor.id) return { status: 400, body: { message: "You can't change your own role" } };

    const previousRole = normalizeRole(target.role);
    const blocked = target.isBanned === true || target.isBlocked === true;

    // Never leave the platform without an active administrator. (Self-demotion
    // is already refused above; this covers demoting any OTHER active admin.)
    if (previousRole === "admin" && newRole !== "admin" && !blocked) {
        const activeAdmins = await users.countDocuments({
            role: roleQuery("admin"),
            isBlocked: { $ne: true },
            isBanned: { $ne: true },
        });
        if (activeAdmins <= 1) {
            return { status: 400, body: { message: "At least one active administrator must remain" } };
        }
    }
    if (newRole === "admin" && blocked) {
        return { status: 400, body: { message: "Blocked accounts can't be promoted to admin" } };
    }

    const now = new Date();
    const set =
        newRole === "seller"
            ? {
                  role: "seller",
                  sellerStatus: "approved",
                  sellerSuspended: false,
                  businessName: target.businessName || target.name || "Seller",
                  updatedAt: now,
              }
            : newRole === "admin"
              ? { role: "admin", sellerStatus: null, sellerSuspended: false, updatedAt: now }
              : { role: "user", sellerStatus: null, sellerSuspended: false, updatedAt: now };

    const result = await users.updateOne({ _id: target._id }, { $set: set });
    if (result.matchedCount === 0) return { status: 404, body: { message: "User not found" } };

    await writeAudit({
        action: "role_change",
        actorId: actor.id ?? null,
        actorEmail: actor.email ?? null,
        targetId: id,
        targetEmail: target.email ?? null,
        previousRole,
        newRole,
    });
    return { status: 200, body: { message: `Role updated to ${newRole}` } };
};

// GET /getAuditLogs — newest-first, optional ?action= and ?search= (search
// matches the actor/target emails). pageBody() injects a string `id` per doc.
export const listAuditLogs = async (query) => {
    const pg = getPagination(query);
    const filter = {};
    const action = asString(query.action);
    if (action) filter.action = action;
    const targetId = asString(query.targetId);
    if (targetId) filter.targetId = targetId;
    const search = asString(query.search);
    if (search) filter.$or = [{ actorEmail: contains(search) }, { targetEmail: contains(search) }];

    const [items, total] = await Promise.all([
        auditLogs.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).toArray(),
        auditLogs.countDocuments(filter),
    ]);
    return { status: 200, body: pageBody("Audit logs fetched", items, total, pg) };
};
