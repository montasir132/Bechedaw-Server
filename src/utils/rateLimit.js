// In-memory fixed-window rate limiter (no new dependency). Good enough for a
// single serverless/long-running instance; keys are per-IP by default.

const buckets = new Map(); // key -> { count, resetAt }

// Opportunistic cleanup so the map cannot grow without bound.
function sweep(now) {
    if (buckets.size < 5000) return;
    for (const [key, b] of buckets) if (b.resetAt <= now) buckets.delete(key);
}

/**
 * @param {{ windowMs?: number, max?: number, key?: (req) => string, ns?: string, message?: string }} opts
 *   `ns` namespaces the bucket per endpoint — without it every limiter that
 *   uses the same key function would share ONE bucket (and one window), so a
 *   fast /addReview could spend /applySeller's 10-minute quota.
 * @returns Express middleware answering 429 once `max` requests per window pass.
 */
export const rateLimit = ({ windowMs = 60_000, max = 10, key, ns, message = "Too many requests. Please slow down." } = {}) => {
    const keyFn = key ?? ((req) => req.ip || req.socket?.remoteAddress || "unknown");
    return (req, res, next) => {
        const now = Date.now();
        const k = ns ? `${ns}:${keyFn(req)}` : keyFn(req);
        let b = buckets.get(k);
        if (!b || b.resetAt <= now) {
            b = { count: 0, resetAt: now + windowMs };
            buckets.set(k, b);
            sweep(now);
        }
        b.count += 1;
        if (b.count > max) {
            res.set("Retry-After", String(Math.ceil((b.resetAt - now) / 1000)));
            return res.status(429).send({ message });
        }
        next();
    };
};

/** Per-user key for authenticated endpoints (falls back to IP). */
export const byUser = (req) => req.user?.id ?? req.ip ?? "unknown";
