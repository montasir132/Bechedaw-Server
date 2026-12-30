// Error handling shared by every route.

/** Wraps a handler so every route shares one try/catch + 500 response. */
export const handle = (failMessage, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        console.error(err);
        res.status(500).send({ message: failMessage });
    }
};

/** 404 for anything unmatched — registered AFTER all routes (keep it last). */
export const notFound = (req, res) => res.status(404).send({ message: "Route not found" });

/** Final error handler: malformed JSON bodies come here instead of leaking a stack trace. */
export const errorHandler = (err, req, res, next) => {
    if (err.type === "entity.parse.failed") return res.status(400).send({ message: "Invalid JSON body" });
    // Body-parser size limit (1mb global / 6mb on /applySeller) — a 413, not a 500.
    if (err.type === "entity.too.large") return res.status(413).send({ message: "Request body is too large" });
    console.error(err);
    res.status(500).send({ message: "Something went wrong" });
};
