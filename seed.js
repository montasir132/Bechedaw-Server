import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
// Single source for the database name (same default as the app). Importing
// env.js also validates MONGODB_URI and normalizes CLIENT_URL, so the seed
// can never write into a different database than the server.
import { DB_NAME } from "./src/config/env.js";

const { MONGODB_URI, CLIENT_URL = "http://localhost:3000" } = process.env;

// Seller credentials: the marketplace naming (SEED_SELLER_*) with fallback to
// the legacy SEED_VENDOR_* keys so an existing .env keeps working unchanged.
const SELLER_NAME = (process.env.SEED_SELLER_NAME ?? process.env.SEED_VENDOR_NAME ?? "").trim();
const SELLER_EMAIL = (process.env.SEED_SELLER_EMAIL ?? process.env.SEED_VENDOR_EMAIL ?? "").trim().toLowerCase();
const SELLER_PASSWORD = process.env.SEED_SELLER_PASSWORD ?? process.env.SEED_VENDOR_PASSWORD ?? "";

// ---------------------------------------------------------------------------
// Idempotent marketplace seed: categories + pre-owned listings (approved and
// a couple pending to demo moderation). ADDITIVE ONLY - it never deletes
// existing documents, never re-roles an account, and never creates admins.
// It writes only to the configured Bechedaw database (MONGODB_DB_NAME).
// ---------------------------------------------------------------------------

const img = (id) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=800&q=80`;

const CATEGORIES = [
    { name: "Electronics", description: "Phones, laptops, audio, TVs and gadgets", image: img("photo-1498049794561-7780e7231661") },
    { name: "Furniture", description: "Sofas, desks, chairs and home pieces", image: img("photo-1555041469-a586c61ea9bc") },
    { name: "Fashion & Clothing", description: "Wearables, jackets, shoes and accessories", image: img("photo-1441986300917-64674bd600d8") },
    { name: "Books & Stationery", description: "Books, novels, notebooks and art supplies", image: img("photo-1512820790803-83ca734da794") },
    { name: "Sports & Outdoors", description: "Bikes, fitness gear and camping equipment", image: img("photo-1461896836934-ffe607ba8211") },
    { name: "Home Appliances", description: "Kitchen and household appliances", image: img("photo-1585659722983-3a675dabf23d") },
    { name: "Musical Instruments", description: "Guitars, keyboards and audio equipment", image: img("photo-1511379938547-c1f69419868d") },
    { name: "Toys & Games", description: "Kids toys, board games and collectibles", image: img("photo-1558060370-d644479cb6f7") },
];

// status: "approved" is public; "pending" demonstrates the moderation queue.
const LISTINGS = [
    { title: "iPhone 13 Pro 128GB — Graphite", category: "Electronics", condition: "used", price: 420, location: "Gulshan 2, Dhaka", featured: true,
        description: "Well-kept iPhone 13 Pro, 128GB graphite. Battery health 89%, no scratches on the screen, comes with a case and original cable. Face ID and all cameras work perfectly.",
        image: img("photo-1632661674596-df8be070a5c5") },
    { title: "MacBook Air M1 (2020) 8/256GB", category: "Electronics", condition: "like-new", price: 560, location: "Banani, Dhaka", featured: true,
        description: "Barely used MacBook Air with the M1 chip, 8GB RAM and 256GB SSD. 94 battery cycles, always used with a sleeve. Ideal for students and developers.",
        image: img("photo-1517336714731-3877f66e6f77") },
    { title: "Sony WH-1000XM4 Headphones", category: "Electronics", condition: "used", price: 180, location: "Dhanmondi 27, Dhaka", featured: false,
        description: "Industry-leading noise cancelling headphones in black. Includes hard case, 3.5mm cable and USB-C charger. Earpads in great condition, no cracks.",
        image: img("photo-1505740420928-5e560c06d30e") },
    { title: "Samsung 55-inch 4K Smart TV", category: "Electronics", condition: "used", price: 320, location: "Uttara Sector 7, Dhaka", featured: false,
        description: "Samsung 55\" 4K UHD smart TV, 2 years old, screen flawless with no dead pixels. Wall mount included, remote and original box available.",
        image: img("photo-1593359677879-a4bb92f829d1") },
    { title: "Mid-Century Walnut 3-Seater Sofa", category: "Furniture", condition: "used", price: 240, location: "Mohammadpur, Dhaka", featured: true,
        description: "Solid walnut frame sofa with mustard fabric cushions. Very sturdy, minor wear on one armrest. A statement piece for any living room.",
        image: img("photo-1555041469-a586c61ea9bc") },
    { title: "IKEA Wooden Study Desk", category: "Furniture", condition: "like-new", price: 95, location: "Bashundhara R/A, Dhaka", featured: false,
        description: "Compact oak-effect desk, 120x60cm with a cable hole. Used for one year in a bedroom, no marks or wobbles. Pickup or delivery within Dhaka.",
        image: img("photo-1518455027359-f3f8164ba6bd") },
    { title: "Ergonomic Office Chair (Refurbished)", category: "Furniture", condition: "refurbished", price: 150, location: "Mirpur 10, Dhaka", featured: false,
        description: "Fully refurbished high-back ergonomic chair: new mesh, adjustable lumbar, headrest, height and armrest controls. Feels brand new.",
        image: img("photo-1580480055273-228ff5388ef8") },
    { title: "Levi's Denim Jacket — Type II", category: "Fashion & Clothing", condition: "used", price: 45, location: "Gulshan 1, Dhaka", featured: false,
        description: "Classic Levi's denim jacket, size M, medium wash with natural fading. No tears or stains, buttons all intact. Timeless layering piece.",
        image: img("photo-1516257984-b1b4d707412e") },
    { title: "Nike Air Max 90 — US 9", category: "Fashion & Clothing", condition: "like-new", price: 70, location: "Banani, Dhaka", featured: false,
        description: "Nike Air Max 90 in white/grey, US men's size 9. Worn only twice indoors, soles clean, box included. Slightly snug, so selling.",
        image: img("photo-1542291026-7eec264c27ff") },
    { title: "Harry Potter Complete Box Set (7 Books)", category: "Books & Stationery", condition: "used", price: 35, location: "Dhanmondi, Dhaka", featured: true,
        description: "Complete seven-book paperback box set in English. All pages intact, no writing, only gentle shelf wear. A must for any fan.",
        image: img("photo-1621351183012-e2f9972dd9bf") },
    { title: "Trek Marlin 5 Mountain Bike", category: "Sports & Outdoors", condition: "used", price: 380, location: "Uttara, Dhaka", featured: true,
        description: "Trek Marlin 5, 17\" frame, 27.5\" wheels, hydraulic disc brakes. Recently serviced with new chain and brake pads. Great trail starter bike.",
        image: img("photo-1485965120184-e220f721d03e") },
    { title: "Yamaha FG800 Acoustic Guitar", category: "Musical Instruments", condition: "used", price: 140, location: "Old Dhaka, Lalbagh", featured: false,
        description: "Yamaha FG800 dreadnought acoustic, solid spruce top. Warm tone, low action, new strings fitted. Includes padded gig bag and strap.",
        image: img("photo-1510915361894-db8b60106cb1") },
    { title: "GoPro Hero 10 Black", category: "Electronics", condition: "used", price: 260, location: "Gulshan 2, Dhaka", featured: false, status: "pending",
        description: "GoPro Hero 10 with 2 batteries, mount kit and 128GB card. Screen and lens in perfect shape, records in 5.3K. Submitted for review.",
        image: img("photo-1522163182402-834f871fd851") },
    { title: "PS5 DualSense Controllers (2 Pack)", category: "Toys & Games", condition: "used", price: 90, location: "Badda Link Road, Dhaka", featured: false, status: "pending",
        description: "Two white DualSense controllers, both with full battery life and no stick drift. Sold as a pair, includes original USB-C cables.",
        image: img("photo-1606144042614-b2417e99c4e3") },
];

function fail(msg) {
    console.error(`\nSEED FAILED: ${msg}`);
    process.exit(1);
}

if (!MONGODB_URI) fail("MONGODB_URI is missing. Check your .env file.");
if (!SELLER_EMAIL) {
    fail(
        "SEED_SELLER_EMAIL is not set.\n" +
            "  Open bechedaw-server/.env (gitignored) and fill in:\n" +
            "    SEED_SELLER_EMAIL=...   (the seller's sign-in email)\n" +
            "  If that account does not exist yet, also set SEED_SELLER_NAME and\n" +
            "  SEED_SELLER_PASSWORD (at least 8 characters) so the seed can create\n" +
            "  it through Better Auth. Then run: npm run seed\n" +
            "  (legacy SEED_VENDOR_* names still work)"
    );
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Create (or reuse) the seller through the app's own Better Auth sign-up. */
async function ensureSeller() {
    const users = db.collection("user");
    const existing = await users.findOne({ email: SELLER_EMAIL });
    if (existing) {
        const role = String(existing.role ?? "").trim().toLowerCase();
        if (role !== "seller" && role !== "vendor") {
            fail(
                `A user with ${SELLER_EMAIL} already exists but has role "${existing.role}", not "seller".\n` +
                    "  The seed never modifies existing accounts — use a different SEED_SELLER_EMAIL\n" +
                    "  or change the account's role manually, then re-run."
            );
        }
        // Legacy vendor account: keep `role` untouched (read-time normalizeRole
        // already maps vendor -> seller) - only add the marketplace sellerStatus
        // fields, which are additive and never rewrite the role itself.
        if (existing.sellerStatus !== "approved") {
            await users.updateOne(
                { _id: existing._id },
                { $set: { sellerStatus: "approved", sellerSuspended: false, businessName: existing.businessName ?? existing.name ?? "Seeded Seller" } }
            );
            console.log(`Seller: added sellerStatus "approved" to existing account ${SELLER_EMAIL}`);
        } else {
            console.log(`Seller: reusing existing account ${SELLER_EMAIL} (${existing._id})`);
        }
        return String(existing._id);
    }

    // The app must be running so Better Auth can hash/store the password.
    if (!SELLER_NAME || !SELLER_PASSWORD) {
        fail(
            `No account exists for ${SELLER_EMAIL}, and creation needs more credentials.\n` +
                "  Set in bechedaw-server/.env:\n" +
                "    SEED_SELLER_NAME=...\n" +
                "    SEED_SELLER_PASSWORD=...   (at least 8 characters)\n" +
                "  then re-run npm run seed."
        );
    }
    if (SELLER_PASSWORD.length < 8) fail("SEED_SELLER_PASSWORD must be at least 8 characters (Better Auth's minimum).");
    const url = `${CLIENT_URL.replace(/\/$/, "")}/api/auth/sign-up/email`;
    console.log(`Seller: creating account via Better Auth (${url}) ...`);
    let res;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: CLIENT_URL },
            body: JSON.stringify({ name: SELLER_NAME, email: SELLER_EMAIL, password: SELLER_PASSWORD, role: "seller" }),
        });
    } catch (err) {
        fail(
            `Could not reach the app at ${CLIENT_URL} (${err.message}).\n` +
                "  Start it first: cd bechedaw-client && npm run dev   (then re-run npm run seed)"
        );
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
        // Never echo the request body/password — only the server's own message.
        const msg = body?.message ?? body?.error ?? `HTTP ${res.status}`;
        fail(`Better Auth sign-up rejected the seller account: ${msg}`);
    }

    const created = await users.findOne({ email: SELLER_EMAIL });
    if (!created) fail("Sign-up appeared to succeed but no user document was found — check the app logs.");
    const role = String(created.role ?? "").trim().toLowerCase();
    if (role !== "seller") {
        fail(`Seller was created with role "${created.role}" instead of "seller" — check src/lib/auth.ts additionalFields and re-run.`);
    }
    // Approval is required before the account can own ACTIVE listings.
    await users.updateOne({ _id: created._id }, { $set: { sellerStatus: "approved", sellerSuspended: false, businessName: created.name ?? SELLER_NAME } });
    console.log(`Seller: created ${SELLER_EMAIL} (${created._id}) with role "seller" and sellerStatus "approved"`);
    return String(created._id);
}

/** Insert any missing categories (identified by name, case-insensitive). */
async function seedCategories() {
    const categories = db.collection("categories");
    let inserted = 0;
    const ids = new Map();
    for (const c of CATEGORIES) {
        const existing = await categories.findOne({ name: { $regex: `^${escapeRegExp(c.name)}$`, $options: "i" } });
        if (existing) {
            ids.set(c.name, String(existing._id));
            continue;
        }
        const now = new Date();
        const result = await categories.insertOne({ name: c.name, description: c.description, image: c.image, isActive: true, createdAt: now });
        ids.set(c.name, String(result.insertedId));
        inserted++;
    }
    console.log(`Categories: ${inserted} inserted, ${CATEGORIES.length - inserted} already present (of ${CATEGORIES.length})`);
    return ids;
}

/** Insert any missing listings (identified by title + seller). */
async function seedListings(sellerId, categoryIds) {
    const listings = db.collection("listings");
    let inserted = 0;
    let skipped = 0;
    for (const l of LISTINGS) {
        const exists = await listings.findOne({ title: l.title, sellerId }, { projection: { _id: 1 } });
        if (exists) {
            skipped++;
            continue;
        }
        const categoryId = categoryIds.get(l.category);
        if (!categoryId) fail(`Category "${l.category}" is missing — seedCategories must run first.`);
        const now = new Date(Date.now() - Math.floor(Math.random() * 20) * 86_400_000);
        await listings.insertOne({
            sellerId, // from the verified seed account, never user input
            title: l.title,
            description: l.description,
            price: l.price,
            categoryId,
            condition: l.condition,
            location: l.location,
            images: [l.image],
            status: l.status ?? "approved",
            isFeatured: l.featured ?? false,
            views: Math.floor(Math.random() * 60),
            createdAt: now,
            updatedAt: now,
        });
        inserted++;
    }
    console.log(`Listings: ${inserted} inserted, ${skipped} already present (of ${LISTINGS.length} seed items)`);
}

let db;
const client = new MongoClient(MONGODB_URI);
try {
    await client.connect();
} catch (err) {
    fail(`MongoDB connection failed: ${err.message}`);
}
try {
    db = client.db(DB_NAME); // same database the app and server use
    const sellerId = await ensureSeller();
    const categoryIds = await seedCategories();
    await seedListings(sellerId, categoryIds);

    const listings = db.collection("listings");
    const categories = db.collection("categories");
    const [listingTotal, approved, pending, featured, categoryTotal] = await Promise.all([
        listings.countDocuments(),
        listings.countDocuments({ status: "approved" }),
        listings.countDocuments({ status: "pending" }),
        listings.countDocuments({ status: "approved", isFeatured: true }),
        categories.countDocuments(),
    ]);
    console.log(`Done. listings: ${listingTotal} total (${approved} approved, ${pending} pending, ${featured} featured), categories: ${categoryTotal}.`);
    console.log(`Seller sign-in email: ${SELLER_EMAIL} (password is in bechedaw-server/.env, not shown).`);
} finally {
    await client.close();
}
