import "dotenv/config";

// Every environment-variable read for app config lives here, so the names stay
// in one place. (seed.js reads its own env directly — it runs standalone.)

const { MONGODB_URI, PORT = 8000 } = process.env;

// The one database the whole backend uses. Both repos read MONGODB_DB_NAME
// (bechedaw-server/.env and bechedaw-client/.env must match) and fall back to
// "Bechedaw". The old PizzaHub database is a different database on the same
// cluster — this app never opens it.
const DB_NAME = process.env.MONGODB_DB_NAME || "Bechedaw";

if (!MONGODB_URI) {
    console.error("MONGODB_URI is missing. Check your .env file.");
    process.exit(1);
}

if (!process.env.CLIENT_URL) {
    console.warn("CLIENT_URL is not set, falling back to http://localhost:3000. Set it on your host or CORS and login checks will fail in production.");
}

// CLIENT_URL can hold several frontend URLs separated by commas, e.g.
//   CLIENT_URL=https://pizzahub.vercel.app,https://www.pizzahub.com
// Each one is reduced to its origin (no path, no trailing slash).
const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
        try {
            return new URL(s).origin;
        } catch {
            console.error(`CLIENT_URL has an invalid entry: "${s}". Use full URLs like https://your-app.vercel.app`);
            process.exit(1);
        }
    });

// The Next.js app (Better Auth) is the first entry; its /api/auth/jwks endpoint signs the tokens.
const authOrigin = allowedOrigins[0];
// Same origin, named for its other use: Stripe Checkout return URLs.
const clientOrigin = allowedOrigins[0];
console.log("CORS allowed origins:", allowedOrigins.join(", "));

export { MONGODB_URI, DB_NAME, PORT, allowedOrigins, authOrigin, clientOrigin };
