// Seller application workflow: buyers apply with business info + an ID
// document, admins approve/reject, approval flips the user to the seller role.
// One active (pending) application per user; documents are admin-only data.
import { ObjectId } from "mongodb";
import { sellerApplications, users } from "../../config/db.js";
import { asString, attachUserNames, getPagination, isValidId, pageBody, readStatus } from "../../utils/helpers.js";
import { bad, collect, isDocumentDataURL, strInRange, trimmed } from "../../utils/validate.js";

export const APP_STATUSES = ["pending", "approved", "rejected"];

/** Public fields of an application (the NID document never leaves the server
 *  except through the dedicated admin view endpoint — and `reviewedBy` is an
 *  admin's user id, which the applicant has no business seeing). */
const safeApp = ({ nidOrDocument, reviewedBy, ...rest }) => rest;

export const apply = async (user, body) => {
    if (user.role === "admin") return { status: 403, body: { message: "Admin accounts cannot apply as sellers" } };
    if (user.role === "seller") return { status: 409, body: { message: "You already have a seller account" } };

    const businessName = trimmed(body?.businessName);
    const businessDescription = trimmed(body?.businessDescription);
    const document = body?.nidOrDocument;
    const errors = collect(
        !strInRange(businessName, 2, 120) ? "businessName must be 2-120 characters" : null,
        !strInRange(businessDescription, 10, 1000) ? "businessDescription must be 10-1000 characters" : null,
        !isDocumentDataURL(document) ? "nidOrDocument must be a base64 image data URL (png, jpeg or webp, max 4MB)" : null
    );
    if (errors) return bad(errors);

    const active = await sellerApplications.findOne({ userId: user.id, status: "pending" });
    if (active) return { status: 409, body: { message: "You already have a pending application — please wait for a decision" } };

    const now = new Date();
    const doc = {
        userId: user.id, // from the verified JWT, never the body
        businessName,
        businessDescription,
        nidOrDocument: document,
        status: "pending",
        reviewedBy: null,
        reviewedAt: null,
        reviewMessage: null,
        createdAt: now,
    };
    let result;
    try {
        result = await sellerApplications.insertOne(doc);
    } catch (err) {
        // Unique partial index on {userId} where status="pending" — a concurrent
        // submit lost the race, so report the same conflict the pre-check would.
        if (err.code === 11000) {
            return { status: 409, body: { message: "You already have a pending application — please wait for a decision" } };
        }
        throw err;
    }
    await users.updateOne({ _id: new ObjectId(user.id) }, { $set: { sellerStatus: "pending", updatedAt: now } });
    return { status: 201, body: { message: "Application submitted", data: { ...safeApp(doc), id: String(result.insertedId) } } };
};

export const myApplication = async (user) => {
    const app = await sellerApplications.findOne({ userId: user.id }, { sort: { createdAt: -1 } });
    const account = await users.findOne({ _id: new ObjectId(user.id) }, { projection: { sellerStatus: 1, businessName: 1, businessDescription: 1 } });
    return {
        status: 200,
        body: {
            message: "Application fetched",
            data: app ? { ...safeApp(app), id: String(app._id) } : null,
            sellerStatus: account?.sellerStatus ?? null,
            businessName: account?.businessName ?? null,
            businessDescription: account?.businessDescription ?? null,
        },
    };
};

export const adminList = async (query) => {
    const { page, limit, skip } = getPagination(query);
    const match = {};
    const { value: status, error } = readStatus(query.status, APP_STATUSES);
    if (error) return bad(error);
    if (status) match.status = status;

    const total = await sellerApplications.countDocuments(match);
    let items = await sellerApplications.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    items = items.map(safeApp);
    items = await attachUserNames(items, "userId", { email: true });
    return { status: 200, body: pageBody("Applications fetched", items, total, { page, limit }) };
};

/** Full application incl. the uploaded document — admins only. */
export const adminGet = async (id) => {
    if (!isValidId(id)) return bad("Invalid application id");
    const app = await sellerApplications.findOne({ _id: new ObjectId(id) });
    if (!app) return { status: 404, body: { message: "Application not found" } };
    const [withUser] = await attachUserNames([app], "userId", { email: true });
    withUser.id = id;
    return { status: 200, body: { message: "Application fetched", data: withUser } };
};

export const review = async (admin, id, body) => {
    if (!isValidId(id)) return bad("Invalid application id");
    const decision = asString(body?.decision);
    if (!APP_STATUSES.includes(decision) || decision === "pending") return bad("decision must be approved or rejected");
    const message = body?.message !== undefined ? trimmed(body.message) : null;
    if (message && message.length > 500) return bad("message must be at most 500 characters");

    const app = await sellerApplications.findOne({ _id: new ObjectId(id) });
    if (!app) return { status: 404, body: { message: "Application not found" } };
    if (app.status !== "pending") return { status: 409, body: { message: `This application was already ${app.status}` } };

    const now = new Date();
    // Compare-and-set on status="pending": two concurrent admin decisions can't
    // both land, so role/sellerStatus are never double-flipped with different
    // reviewedBy values.
    const res = await sellerApplications.updateOne(
        { _id: app._id, status: "pending" },
        { $set: { status: decision, reviewedBy: admin.id, reviewedAt: now, reviewMessage: message } }
    );
    if (res.matchedCount === 0) {
        return { status: 409, body: { message: "This application was already reviewed" } };
    }

    if (decision === "approved") {
        // Approval grants the seller role + active seller permissions.
        await users.updateOne(
            { _id: new ObjectId(app.userId) },
            { $set: { role: "seller", sellerStatus: "approved", businessName: app.businessName, businessDescription: app.businessDescription, updatedAt: now } }
        );
    } else {
        // Rejection keeps the buyer role; they can reapply later.
        await users.updateOne({ _id: new ObjectId(app.userId) }, { $set: { sellerStatus: "rejected", updatedAt: now } });
    }
    return { status: 200, body: { message: `Application ${decision}`, data: { id, status: decision } } };
};
