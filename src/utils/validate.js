// Tiny dependency-free request validators. Every function returns an error
// MESSAGE string, or null when the value is valid — services collect the
// first message and answer 400 with it.

/** Trimmed string ("" for anything non-string). */
export const trimmed = (v) => (typeof v === "string" ? v.trim() : "");

/** Non-empty string within [min, max] chars after trim. */
export const strInRange = (v, min, max) => {
    const s = trimmed(v);
    return s.length >= min && s.length <= max;
};

/** Finite number (accepts numeric strings from JSON forms) within [min, max]. */
export const numInRange = (v, min, max) => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
};

/** Integer within [min, max]. */
export const intInRange = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

export const oneOfVal = (v, list) => list.includes(v);

export const isBool = (v) => typeof v === "boolean";

/**
 * Listing/category image: http(s) URL or an inline data:image/* URL
 * (both used by the frontend upload flows). Length-capped.
 */
export const isImageURL = (v) => {
    if (typeof v !== "string" || v.length > 2_000_000) return false;
    return /^https?:\/\/\S+$/i.test(v) || /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(v);
};

/** Base64 data-URL of a small ID document (NID upload), decoded ≤ maxBytes. */
export const isDocumentDataURL = (v, maxBytes = 4 * 1024 * 1024) => {
    if (typeof v !== "string") return false;
    const m = v.match(/^data:(image\/(?:png|jpe?g|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) return false;
    return Math.floor((m[2].replace(/\s/g, "").length * 3) / 4) <= maxBytes;
};

/** First non-null message, or null — lets services write `collect(err1, err2)`. */
export const collect = (...errors) => errors.find(Boolean) ?? null;

/** Standard 400 body for a validation message. */
export const bad = (message) => ({ status: 400, body: { message } });
