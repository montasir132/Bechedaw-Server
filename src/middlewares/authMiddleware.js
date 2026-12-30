// Authentication + authorization. One verifier for everything:
// requireAuth checks the Better Auth JWT and loads the FRESH account (role and
// blocked status always come from the DB, never from the token), requireRole
// gates by role, and the small helpers below implement ownership rules.
import { ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { authOrigin } from "../config/env.js";
import { users } from "../config/db.js";
import { isValidId } from "../utils/helpers.js";

// A single shared JWKS instance: it caches keys. (The old code rebuilt it on every request.)
const authJwks = createRemoteJWKSet(new URL("/api/auth/jwks", authOrigin));

// Canonical marketplace roles. Legacy PizzaHub values still living in the DB
// ("customer", "vendor ", "vendor") are mapped at READ time so migrated and
// unmigrated documents behave identically — never compare raw role strings.
const ROLE_ALIASES = { customer: "user", vendor: "seller" };
export const normalizeRole = (raw) => {
    const role = String(raw ?? "").trim().toLowerCase();
    return ROLE_ALIASES[role] ?? role;
};

/** Verifies the Bearer token, then loads the fresh account so role/blocked status come from the DB. */
export const requireAuth = async (req, res, next) => {
    const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.split(" ")[1] : null;
    if (!token) return res.status(401).send({ message: "Unauthorized" });

    let payload;
    try {
        ({ payload } = await jwtVerify(token, authJwks));
        // Defense in depth: when the token carries issuer/audience claims they
        // must point at THIS client (Better Auth defaults both to its baseURL).
        // Tokens without the claims still verify — only a mismatched realm is
        // rejected, so a working setup can never be locked out by this check.
        const sameOrigin = (v) => {
            try {
                return new URL(v).origin === new URL(authOrigin).origin;
            } catch {
                return v === authOrigin;
            }
        };
        const auds = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
        if ((payload.iss && !sameOrigin(payload.iss)) || (auds.length > 0 && !auds.some(sameOrigin))) {
            console.error("JWT realm mismatch:", { iss: payload.iss, aud: payload.aud });
            return res.status(401).send({ message: "Invalid or expired token" });
        }
    } catch (err) {
        console.error("JWT verification error:", err.message);
        return res.status(401).send({ message: "Invalid or expired token" });
    }

    try {
        const id = payload.sub;
        if (!isValidId(id)) return res.status(401).send({ message: "Unauthorized" });

        const account = await users.findOne({ _id: new ObjectId(id) });
        if (!account) return res.status(401).send({ message: "Unauthorized" });
        // isBanned is canonical; isBlocked is the legacy flag (both kept in sync).
        // `??` would only fall through on null/undefined, so an explicit
        // `isBanned: false` used to mask a legacy `isBlocked: true`.
        if (account.isBanned === true || account.isBlocked === true) return res.status(403).send({ message: "Your account has been blocked" });

        req.user = {
            ...payload,
            id,
            role: normalizeRole(account.role),
            sellerStatus: account.sellerStatus ?? null,
            sellerSuspended: account.sellerSuspended === true,
            name: account.name,
            email: account.email,
            phone: account.phone,
        };
        next();
    } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Could not verify account" });
    }
};

export const requireRole = (...roles) => (req, res, next) =>
    roles.includes(req.user?.role) ? next() : res.status(403).send({ message: "You don't have permission to perform this action" });

/**
 * Attaches req.user when a valid Bearer token is sent, req.user = null
 * otherwise. Used by endpoints that are public but give owners/admins extra
 * visibility (e.g. listing details for a pending listing). An EXPIRED/invalid
 * token still fails 401 — only a missing token is treated as a guest.
 */
export const optionalAuth = async (req, res, next) => {
    if (!req.headers.authorization?.startsWith("Bearer ")) {
        req.user = null;
        return next();
    }
    return requireAuth(req, res, next);
};

// Admin routes = any signed-in admin.
export const verifyAdmin = [requireAuth, requireRole("admin")];

// Listing management requires an ADMIN-APPROVED, non-suspended seller.
export const verifyApprovedSeller = [
    requireAuth,
    requireRole("seller"),
    (req, res, next) => {
        if (req.user.sellerStatus === "approved" && !req.user.sellerSuspended) return next();
        if (req.user.sellerSuspended) return res.status(403).send({ message: "Your seller account is suspended" });
        return res.status(403).send({ message: "Your seller application must be approved before you can manage listings" });
    },
];

/** Whose data to load. Admins may ask for another user's via the given id; everyone else gets their own. */
export const scopeId = (user, asked) => (user.role === "admin" && isValidId(asked) ? asked : user.id);
