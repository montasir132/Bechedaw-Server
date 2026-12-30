// Server entry point: load env → connect MongoDB → listen on PORT.
// Serverless hosts (Vercel) import this file for the app but skip the listen.
import { PORT } from "./config/env.js"; // env.js also loads dotenv and validates config
import { connectDb, ensureIndexes } from "./config/db.js";
import app from "./app.js";

// Connect BEFORE anything serves a request.
await connectDb();
await ensureIndexes();

if (!process.env.VERCEL) {
    app.listen(PORT, () => console.log(`Bechedaw API Server is running on port ${PORT}`));
}

export default app;
