// Admin-reviewed password recovery (no email/OTP provider is configured, so
// nothing is sent by email — this is deliberate and honest).
//
// Flow:
//   1. POST /requestPasswordReset  (public)  -> a `pending` request is filed.
//   2. Admin verifies the requester's identity out-of-band (phone / in person)
//      and calls PATCH /reviewPasswordResetRequest/:id with approved/rejected.
//   3. Approval issues a single-use, 60-minute reset code. Only its SHA-256
//      hash is stored; the plaintext code is returned ONCE to the admin, who
//      hands it to the verified user. No password is ever visible or settable
//      directly by an admin.
//   4. POST /resetPassword (public, code required) validates the code, hashes
//      the new password with the exact scrypt scheme Better Auth uses, updates
//      the credential account and revokes all sessions.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import { auditLogs, db, passwordResetRequests, users } from "../../config/db.js";
import { asString, pageBody, getPagination, isValidId } from "../../utils/helpers.js";
import { bad } from "../../utils/validate.js";

const REQUEST_STATUSES = ["pending", "approved", "rejected"];
const TOKEN_TTL_MS = 60 * 60 * 1000; // 60 minutes
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;

// ---------------------------------------------------------------------------
// Password hashing — MUST stay byte-compatible with Better Auth's default
// (`@better-auth/utils/password`, node implementation): scrypt N=16384,r=16,p=1,
// dkLen=64, NFKC-normalised password, stored as `<saltHex>:<keyHex>`.
// Verified in the client's installed better-auth package (v1.7.x).
// ---------------------------------------------------------------------------
const SCRYPT = { N: 16384, r: 16, p: 1, dkLen: 64 };

const scryptKey = (password, salt) =>
    new Promise((resolve, reject) => {
        scrypt(
            password.normalize("NFKC"),
            salt,
            SCRYPT.dkLen,
            { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.N * SCRYPT.r * 2 },
            (err, key) => (err ? reject(err) : resolve(key))
        );
    });

export const hashPassword = async (password) => {
    const salt = randomBytes(16).toString("hex");
    return `${salt}:${(await scryptKey(password, salt)).toString("hex")}`;
};

/** Constant-time verification, same format as Better Auth. Used by tests. */
export const verifyPassword = async (hash, password) => {
    const [salt, key] = String(hash ?? "").split(":");
    if (!salt || !key) return false;
    const actual = Buffer.from((await scryptKey(password, salt)).toString("hex"));
    const expected = Buffer.from(key);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
};

const hashToken = (token) => createHash("sha256").update(token).digest("hex");

/** Password policy — mirrors the registration form (UPPER + lower + 8-128). */
export const validatePassword = (password) => {
    if (typeof password !== "string") return "newPassword is required";
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
        return `Password must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters long`;
    }
    if (!/[a-z]/.test(password) || !/[A-Z]/.test(password)) {
        return "Password must include uppercase and lowercase letters";
    }
    return null;
};

const writeAudit = async (doc) => {
    try {
        await auditLogs.insertOne({ ...doc, createdAt: new Date() });
    } catch (err) {
        console.error(`Could not write audit log (${doc.action}):`, err.message);
    }
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// Public: request a recovery
// ---------------------------------------------------------------------------

export const requestReset = async (body) => {
    const email = asString(body?.email).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return bad("A valid email is required");
    }

    // Same generic answer whether or not the account exists (no enumeration).
    const generic = {
        status: 200,
        body: {
            message:
                "If an account exists for that email, a recovery request has been submitted for admin review. An admin will verify your identity before sharing a reset code.",
        },
    };

    const user = await users.findOne({ email: { $regex: `^${escapeRegex(email)}$`, $options: "i" } }, { projection: { _id: 1, email: 1, name: 1 } });
    if (!user) return generic;

    const pending = await passwordResetRequests.findOne({ userId: String(user._id), status: "pending" }, { projection: { _id: 1 } });
    if (pending) return generic; // one pending request at a time — idempotent

    await passwordResetRequests.insertOne({
        userId: String(user._id),
        email: user.email ?? email,
        name: user.name ?? null,
        status: "pending",
        createdAt: new Date(),
    });
    return generic;
};

// ---------------------------------------------------------------------------
// Admin: list + review
// ---------------------------------------------------------------------------

export const listRequests = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const filter = {};
    const status = asString(query.status);
    if (status) {
        if (!REQUEST_STATUSES.includes(status)) return bad(`status must be ${REQUEST_STATUSES.join(", ")}`);
        filter.status = status;
    }
    const [total, items] = await Promise.all([
        passwordResetRequests.countDocuments(filter),
        passwordResetRequests
            // Never expose the token hash to anyone.
            .find(filter, { projection: { tokenHash: 0 } })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .toArray(),
    ]);
    const data = items.map((r) => ({
        ...r,
        id: String(r._id),
        expired: r.status === "approved" && r.tokenExpiresAt ? new Date(r.tokenExpiresAt).getTime() <= Date.now() && !r.usedAt : false,
    }));
    return { status: 200, body: pageBody("Password reset requests fetched", data, total, { page, limit }) };
};

export const reviewRequest = async (admin, id, body) => {
    if (!isValidId(id)) return bad("Invalid request id");
    const raw = asString(body?.decision).toLowerCase();
    const decision = raw === "approve" ? "approved" : raw === "reject" ? "rejected" : raw;
    if (decision !== "approved" && decision !== "rejected") return bad("decision must be approved or rejected");

    const request = await passwordResetRequests.findOne({ _id: new ObjectId(id) });
    if (!request) return { status: 404, body: { message: "Request not found" } };
    if (request.status !== "pending") return { status: 409, body: { message: "This request has already been reviewed" } };

    const now = new Date();
    const message = asString(body?.message).slice(0, 500) || null;

    if (decision === "rejected") {
        const res = await passwordResetRequests.updateOne(
            { _id: request._id, status: "pending" },
            { $set: { status: "rejected", reviewedBy: admin.id, reviewedAt: now, reviewMessage: message, updatedAt: now } }
        );
        if (res.matchedCount === 0) return { status: 409, body: { message: "This request has already been reviewed" } };
        await writeAudit({
            action: "password_reset_rejected",
            actorId: admin.id ?? null,
            actorEmail: admin.email ?? null,
            targetId: request.userId,
            targetEmail: request.email ?? null,
            message: message ?? "password recovery rejected",
        });
        return { status: 200, body: { message: "Password recovery request rejected" } };
    }

    // Approved: single-use code, only its hash is stored. Plaintext is
    // returned ONCE here for the admin to pass on through a verified channel.
    const token = randomBytes(32).toString("base64url");
    const tokenExpiresAt = new Date(now.getTime() + TOKEN_TTL_MS);
    const res = await passwordResetRequests.updateOne(
        { _id: request._id, status: "pending" },
        {
            $set: {
                status: "approved",
                tokenHash: hashToken(token),
                tokenExpiresAt,
                reviewedBy: admin.id,
                reviewedAt: now,
                reviewMessage: message,
                updatedAt: now,
            },
        }
    );
    if (res.matchedCount === 0) return { status: 409, body: { message: "This request has already been reviewed" } };

    await writeAudit({
        action: "password_reset_approved",
        actorId: admin.id ?? null,
        actorEmail: admin.email ?? null,
        targetId: request.userId,
        targetEmail: request.email ?? null,
        message: `one-time reset code issued (expires ${tokenExpiresAt.toISOString()})`,
    });

    return {
        status: 200,
        body: {
            message:
                "Request approved. Share this one-time reset code with the verified user — it expires in 60 minutes, works once, and is shown only now.",
            data: { id, status: "approved", resetToken: token, tokenExpiresAt },
        },
    };
};

// ---------------------------------------------------------------------------
// Public: complete the reset with the one-time code
// ---------------------------------------------------------------------------

export const resetPassword = async (body) => {
    const token = asString(body?.token);
    if (!token || token.length < 20 || token.length > 200) return bad("A valid reset code is required");

    const newPassword = body?.newPassword;
    if (body?.confirmPassword !== undefined && body.confirmPassword !== newPassword) {
        return bad("Passwords do not match");
    }
    const policyError = validatePassword(newPassword);
    if (policyError) return bad(policyError);

    const now = new Date();
    const request = await passwordResetRequests.findOne({ tokenHash: hashToken(token), status: "approved" });
    if (!request) return { status: 400, body: { message: "Invalid or expired reset code" } };
    if (request.usedAt) return { status: 409, body: { message: "This reset code has already been used" } };
    if (!request.tokenExpiresAt || new Date(request.tokenExpiresAt).getTime() <= now.getTime()) {
        return { status: 400, body: { message: "This reset code has expired. Ask an admin to approve a new request." } };
    }

    // Claim the code first (compare-and-set) so two concurrent requests can
    // never both consume it.
    const claimed = await passwordResetRequests.updateOne(
        { _id: request._id, status: "approved", usedAt: { $exists: false } },
        { $set: { usedAt: now, updatedAt: now } }
    );
    if (claimed.matchedCount === 0) return { status: 409, body: { message: "This reset code has already been used" } };

    const hashed = await hashPassword(newPassword);
    // Better Auth's Mongo adapter stores account/session `userId` as an
    // ObjectId, while older/legacy docs may hold the string form. Query the
    // ObjectId form FIRST (that is the doc sign-in actually reads) and fall
    // back to the string form - querying only the string form misses the real
    // credential account and would insert a duplicate that sign-in ignores.
    const oid = ObjectId.isValid(request.userId) ? new ObjectId(request.userId) : null;
    const userIdForms = oid ? [oid, request.userId] : [request.userId];
    let account = null;
    for (const form of userIdForms) {
        account = await db.collection("account").findOne({ userId: form, providerId: "credential" });
        if (account) break;
    }
    if (account) {
        await db.collection("account").updateOne(
            { _id: account._id },
            { $set: { password: hashed, updatedAt: now } }
        );
    } else {
        // Social-only account: add a credential login so the user can sign in
        // with email + the new password from now on. Store userId in the
        // ObjectId form Better Auth's adapter reads.
        await db.collection("account").insertOne({
            accountId: request.userId,
            providerId: "credential",
            userId: oid ?? request.userId,
            password: hashed,
            createdAt: now,
            updatedAt: now,
        });
    }

    // Revoke every existing session for that account (both userId forms).
    await db.collection("session").deleteMany({ userId: { $in: userIdForms } });

    await writeAudit({
        action: "password_reset_completed",
        actorId: request.userId,
        actorEmail: request.email ?? null,
        targetId: request.userId,
        targetEmail: request.email ?? null,
        message: "password reset via admin-approved one-time code",
    });

    return { status: 200, body: { message: "Password updated. Sign in with your new password." } };
};
