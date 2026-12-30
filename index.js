// Thin entry point kept so `node index.js`, the package.json scripts and
// Vercel's default entry all keep working. All real code lives in src/.
export { default } from "./src/server.js";
