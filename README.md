<div align="center">

# 🛍️ Bechedaw Server — Marketplace API

**The engine behind Bechedaw.com — a community buy & sell marketplace for pre-owned goods.**

A RESTful backend for a role-based marketplace, built with Node.js, Express.js and MongoDB (native driver). It covers categories, listing moderation, seller applications, order & payment lifecycles, reviews, wishlist, analytics and an AI assistant — with server-side authentication and authorization.

[![Frontend](https://img.shields.io/badge/Frontend-Bechedaw%20Client-2E7D32?style=for-the-badge&logo=vercel&logoColor=white)](https://github.com/montasir132/PizzaHub)
[![Server Repo](https://img.shields.io/badge/Backend-GitHub-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/montasir132/PizzaHub-Server)

</div>

---

## 📌 Overview

Bechedaw Server provides the APIs used by the Bechedaw frontend:

- Public category, listing browse/search/detail retrieval with filters, sorting and pagination
- Seller application workflow (buyer → admin approval → seller)
- Seller listing management with mandatory admin moderation
- Marketplace orders with a **separate order status and payment status**
- Stripe Checkout order payments (idempotent webhook + redirect verification) and admin refunds
- Reviews (one per delivered order) and wishlist
- Aggregation-based analytics and role dashboards
- The **Bechedaw Assistant** — a Gemini-powered chatbot grounded only in real marketplace data
- Legacy premium subscription flows preserved (Stripe approval workflow, carried over from the original codebase)

The frontend uses **Better Auth** for authentication. This Express backend independently verifies incoming JWTs using **JOSE** and Better Auth's JWKS endpoint, then loads the account fresh from the DB for role and blocked-status checks.

---

## 🛠️ Tech Stack

| Layer | Technologies |
|---|---|
| Runtime | Node.js (ESM, no build step) |
| API Framework | Express 5 |
| Database | MongoDB Native Driver (no Mongoose) |
| Authentication | Better Auth JWT verification with JOSE/JWKS |
| Authorization | Role-based access control + ownership checks |
| Payments | Stripe (order Checkout + legacy premium subscriptions) |
| AI | Google Gemini (`GEMINI_API_KEY`, backend-only) |
| Deployment | Vercel (or any Node host) |

---

## ✨ Features

### 🏷️ Categories
Public list of active categories; admin CRUD with case-insensitive unique names. Deleting a category that still has listings is refused (reassign or deactivate instead).

### 📦 Listings
- Public browse: text search, category, price range, condition, location filters; sort by newest/price/popularity; pagination. Only `approved` listings are public.
- Seller (approved, non-suspended): create (always enters `pending` review), edit whitelisted fields (price locked once confirmed orders exist), delete (orders keep snapshots), my-listings with status counts.
- Admin: full list, approve/reject with a message, status & featured toggles, remove. `sellerId`, `status`, `isFeatured` and `views` are **never** taken from a request body.

### 🤝 Seller Applications
`POST /applySeller` with business name, description and a base64 ID document (6 MB route-scoped body limit, rate-limited). One pending application per user. Admin approval flips the account to `role=seller` + `sellerStatus=approved`; rejection keeps the buyer role and allows reapplying. ID documents are returned **only** through the admin detail endpoint.

### 🛒 Orders & Payments
- Checkout creates an **unpaid** order + Stripe payment-mode session (`metadata.type="order"`).
- Payment is confirmed by the signed webhook **or** `POST /verifyOrderPayment` — both funnel into one idempotent finalizer (atomic `pending → paid` claim), so races and retries can't double-confirm.
- `status` (fulfilment: pending → confirmed → shipped → delivered / cancelled / refunded) and `paymentStatus` (unpaid/paid/failed/refunded) are separate and only the server moves them.
- Paid orders flip the unique listing to `sold`; admin refunds (verified in Stripe) relist it.
- The legacy subscription webhook shares the same signed `/webhook` and dispatches by `metadata.type`.

### ⭐ Reviews & ❤️ Wishlist
Buyer review only after `delivered`, one per order (unique index), 1–5 stars + comment; public listing/seller review lists with average-rating aggregation. Wishlist is a toggled array of listing ids on the user document — only the wishlist endpoint writes it.

### 📊 Dashboards & Analytics
`/sellerDashboardStats`, `/buyerDashboardStats`, `/adminDashboardStats` plus `/getMarketplaceAnalytics` (admin): daily revenue, top categories, top sellers, orders/listings by status, users by role, review average, pending work — all MongoDB aggregation pipelines.

### 🤖 Bechedaw Assistant (`POST /chat`)
Builds a grounded context block (static platform facts + live categories + listing search + the caller's recent orders) and answers via Gemini under a strict "only from context" system instruction. With no `GEMINI_API_KEY` — or if Gemini fails — it answers from the same context with a local rule-based engine, so the endpoint never hard-fails. Rate-limited per user/IP; open to guests via `optionalAuth`.

---

## 🔐 Authentication & Authorization

1. The user signs in through the frontend using Better Auth.
2. The frontend obtains a JWT and sends `Authorization: Bearer <token>`.
3. The backend verifies the JWT against `${CLIENT_URL}/api/auth/jwks` (one shared cached `createRemoteJWKSet`), then loads the account fresh from the DB.
4. `req.user = { ...payload, id, role, sellerStatus, sellerSuspended, name, email, phone }`.

### Roles (canonical) and mapping

| Canonical | Legacy values still in the DB | Notes |
|---|---|---|
| `user` | `customer` | buyers |
| `seller` | `vendor`, `"vendor "` (trailing space) | `normalizeRole()` maps at **read** time |
| `admin` | `admin` | never publicly registrable |

Migration is read-safe: migrated and unmigrated documents behave identically, and admin filters match both spellings (`roleQuery()`). Role guards: `verifyAdmin`, `verifySeller`, `verifyApprovedSeller` (approved + not suspended), plus `isOwner`/`scopeId` ownership helpers.

### Security principles

- Missing/invalid token → `401 {message}`; blocked/banned account → `403 {message}`; wrong role/ownership → `403 {message}`.
- Never trust IDs, roles, prices, statuses or payment state from the request body.
- Server-side validation on every write (`src/utils/validate.js`), rate limits on chat/checkout/reviews/applications.
- Secrets (`MONGODB_URI`, `GEMINI_API_KEY`, Stripe keys, Better Auth secret, NID documents) never leave the server.

---

## 🧭 API Reference

**Local base URL:** `http://localhost:8000` — routes are **flat** (no `/api` prefix) except `/api/health` and Better Auth's `/api/auth/*` on the frontend.

Legend: 🌐 public · 👤 any signed-in user · 🛒 buyer · 🏪 seller · ✅ approved seller · 🔒 admin

### General
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/` | 🌐 | API welcome |
| `GET` | `/api/health` | 🌐 | Health check |

### Categories
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/getCategories` | 🌐 | Active categories |
| `GET` | `/getAllCategories` | 🔒 | All categories |
| `POST` | `/addCategory` | 🔒 | Create category |
| `PATCH` | `/updateCategory/:id` | 🔒 | Update category |
| `DELETE` | `/deleteCategory/:id` | 🔒 | Delete (blocked while listings reference it) |

### Listings
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/getListings` | 🌐 | Browse: search/category/price/condition/location, sort, page |
| `GET` | `/getFeaturedListings` | 🌐 | Featured approved listings |
| `GET` | `/getListingDetails/:id` | 🌐/optional | Details + view counter + rating (owner/admin see pending) |
| `POST` | `/addListing` | ✅ | Create (enters `pending` review) |
| `GET` | `/getMyListings` | ✅ | Own listings + status counts |
| `PATCH` | `/updateListing/:id` | 👤 owner/🔒 | Edit whitelisted fields |
| `DELETE` | `/deleteListing/:id` | 👤 owner/🔒 | Delete (orders keep snapshots) |
| `GET` | `/getAllListings` | 🔒 | Moderation list + filters |
| `PATCH` | `/reviewListing/:id` | 🔒 | Approve / reject (+ message) |
| `PATCH` | `/updateListingStatus/:id` | 🔒 | Status / featured toggles |
| `DELETE` | `/adminDeleteListing/:id` | 🔒 | Remove listing |

### Seller applications
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `POST` | `/applySeller` | 🛒 | Apply with business info + ID document (rate-limited) |
| `GET` | `/getMyApplication` | 👤 | Own application status |
| `GET` | `/getSellerApplications` | 🔒 | Queue (status filter, paginated) |
| `GET` | `/getSellerApplication/:id` | 🔒 | Full application incl. document |
| `PATCH` | `/reviewSellerApplication/:id` | 🔒 | Approve (grants seller) / reject |

### Orders
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/getMyOrders` | 🛒 | Buyer's orders (status/payment filters) |
| `GET` | `/getOrderDetails/:id` | 🛒/🏪/🔒 | Order + payment + listing snapshot |
| `PATCH` | `/cancelOrder/:id` | 🛒 | Cancel own **unpaid** order |
| `PATCH` | `/markDelivered/:id` | 🛒 | Confirm receipt (shipped → delivered) |
| `GET` | `/getSellerOrders` | 🏪 | Orders for own listings |
| `PATCH` | `/updateOrderStatus/:id` | 🏪/🔒 | Validated fulfilment transitions |
| `GET` | `/getAllOrders` | 🔒 | All orders: search, filters, date range |

### Payments
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `POST` | `/createCheckout` | 🛒 | Unpaid order + Stripe Checkout session |
| `POST` | `/verifyOrderPayment` | 🛒 | Redirect-back confirmation (reads Stripe) |
| `GET` | `/getMyPayments` | 🛒 | Own payment history |
| `GET` | `/getPayments` | 🔒 | All payments |
| `POST` | `/refundOrderPayment/:id` | 🔒 | Refund a paid order via Stripe |

### Reviews
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/getListingReviews/:id` | 🌐 | Listing reviews + average rating |
| `GET` | `/getSellerReviews/:id` | 🌐 | Seller reviews + average rating |
| `POST` | `/addReview` | 🛒 | Review a delivered order (rate-limited) |
| `GET` | `/getMyReviews` | 🛒 | Own reviews |
| `PATCH` | `/updateReview/:id` | 👤 owner/🔒 | Edit own review |
| `DELETE` | `/deleteReview/:id` | 👤 owner/🔒 | Delete own review |
| `GET` | `/getReviews` | 🔒 | All reviews |
| `DELETE` | `/adminDeleteReview/:id` | 🔒 | Admin removal |

### Wishlist
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `POST` | `/toggleWishlist` | 👤 | Save/unsave a listing |
| `GET` | `/getWishlist` | 👤 | Saved listings |

### Users & Profiles
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/getProfile` | 👤 | Own profile (admins may scope `?id=`) |
| `PATCH` | `/updateProfile` | 👤 | Name/image/phone/address (+ business profile for sellers); role, status, wishlist, subscription fields rejected |
| `GET` | `/getUsers` | 🔒 | User list: search + role filter |
| `PATCH` | `/blockUser/:id` | 🔒 | Ban / unban (keeps legacy `isBlocked` in sync) |
| `PATCH` | `/promoteToSeller/:id` | 🔒 | Grant approved seller status (never grants admin) |
| `PATCH` | `/suspendSeller/:id` | 🔒 | Suspend / reinstate a seller |

### Dashboards & Analytics
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/sellerDashboardStats` | 🏪 | Listings, orders, revenue, plan |
| `GET` | `/buyerDashboardStats` | 🛒 | Own orders, spend, reviews |
| `GET` | `/adminDashboardStats` | 🔒 | Platform-wide counts |
| `GET` | `/getMarketplaceAnalytics?days=30` | 🔒 | Aggregation analytics (7–90 days) |

### Assistant
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/assistantStatus` | 🌐 | `configured` / `engine` (gemini or local) |
| `POST` | `/chat` | 🌐 optional | Grounded chatbot reply `{ reply, source, contextUsed }` |

### Subscription (legacy premium - preserved)
| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| `GET` | `/getSubscription` | 🏪 | Plan + approval status |
| `POST` | `/verifyCheckout` | 🏪 | Verify premium Checkout session |
| `POST` | `/webhook` | Stripe-signed | Raw-body webhook: dispatches order events to payments, rest is subscription billing |
| `GET` | `/getTransactions` | 🔒/🏪 | Transaction list |
| `GET` | `/getSubscriptionPayments` | 🔒 | Payment approval queue |
| `POST` | `/approveSubscriptionPayment` | 🔒 | Grant premium (re-verifies in Stripe) |
| `POST` | `/rejectSubscriptionPayment` | 🔒 | Reject + cancel subscription |
| `POST` | `/refundSubscriptionPayment` | 🔒 | Refund without changing the decision |

**Response shape:** `{ message, data?, total?, page?, limit?, totalPages? }` (lists are paginated). Auth errors are `{ message }`.

---

## 🗄️ Database Design

**Database:** `Bechedaw` (from `MONGODB_DB_NAME` in `.env`, default `Bechedaw`). The client's Better Auth adapter reads the same name, so accounts and API data live in one database. The old `PizzaHub` database on the same cluster is never opened by this app.

| Collection | Purpose |
|---|---|
| `user` | Better Auth accounts + profile, `role`, `sellerStatus`, `sellerSuspended`, `isBanned`/`isBlocked`, `wishlist`, subscription fields |
| `categories` | Marketplace categories (unique name) |
| `listings` | Pre-owned listings: seller, price, condition, images, `status`, `isFeatured`, `views` |
| `orders` | Orders (`listingId` present) — queries still filter on `listingId`, so non-marketplace docs can never leak in |
| `payments` | Order payments (unique `stripeSessionId` / `transactionId` for idempotency) |
| `reviews` | One review per `orderId` (unique) |
| `sellerApplications` | Application workflow incl. ID document (admin-only reads) |
| `transactions` | Subscription payments (legacy premium flow) |
| Better Auth collections | `session`, `account`, `verification` (+ `jwks` when rotated) |

All indexes are created in `src/config/db.js` (`ensureIndexes()`): `user.email`, listings by `sellerId`/`categoryId`/`status` (+ price/views/featured sorts), orders by `buyerId`/`sellerId`/`listingId`, payments by `transactionId`/`stripeSessionId`/`orderId`, reviews by `orderId`/`listingId`/`sellerId`, applications by `userId`+`status`.

---

## ⚙️ Run Locally

### Prerequisites
- Node.js 18+ (project uses Node 24 locally)
- npm
- MongoDB Atlas or local MongoDB
- The Bechedaw frontend running (for Better Auth JWT verification and account creation during seed)
- Stripe test keys for payments; a Gemini key is optional (the assistant falls back to its local engine)

### 1. Install & configure

```bash
npm install
cp .env.example .env    # then fill in real values — never commit .env
```

### 2. Start

```bash
npm run dev     # nodemon
# or
npm start       # node index.js
```

API: `http://localhost:8000` — check `GET /api/health`.

### 3. Seed (idempotent, additive)

```bash
npm run seed
```

Creates/uses the seller from `SEED_SELLER_EMAIL`, inserts 8 categories and 14 listings (12 approved, 2 pending, 5 featured) if missing. It never modifies other accounts, never creates admins, and never touches legacy collections.

### Testing

`npm test` is a stub (exits 1) — verify manually with curl/Postman against a running server. Getting a JWT: sign in on the frontend (must send `Origin: http://localhost:3000`), take the `better-auth.session_token` cookie, call `GET /api/auth/token` with it, and use the returned `token` as the Bearer value. Better Auth rate-limits sign-ins — space them out.

---

## 🔑 Environment Variables

| Variable | Required | Description |
|---|---|---|
| `MONGODB_URI` | Yes | MongoDB connection string (server exits without it) |
| `CLIENT_URL` | Yes | Frontend origin(s), comma-separated; first entry signs/verifies JWKS and builds Checkout return URLs |
| `PORT` | No (8000) | Express port |
| `STRIPE_SECRET_KEY` | For payments | Server-side Stripe key (endpoints answer 503 when missing) |
| `STRIPE_WEBHOOK_SECRET` | For webhooks | Webhook signing secret |
| `STRIPE_PREMIUM_PRICE_ID` | Legacy premium | Recurring price ID |
| `GEMINI_API_KEY` | No | Enables Gemini for `/chat`; without it the local engine answers |
| `GEMINI_MODEL` | No | Model override (default `gemini-2.5-flash`) |
| `SEED_SELLER_NAME/EMAIL/PASSWORD` | For seed | Seller account credentials (legacy `SEED_VENDOR_*` still read) |

Never publish actual values in this README, GitHub, screenshots or logs.

---

## 💳 Stripe Notes

Two flows share one guarded Stripe client and one signed `/webhook` (raw body mounted **before** `express.json()` — Stripe signs the exact bytes):

1. **Order payments** (new): `metadata.type="order"` sessions are dispatched to `payments.service.handleOrderWebhook` — `checkout.session.completed` finalizes (idempotent), `expired`/`async_payment_failed` mark the payment failed, `charge.refunded` reflects admin refunds.
2. **Premium subscriptions** (legacy): mode `subscription` sessions and the subscription/invoice events keep the original approval workflow untouched.

Local webhook development:

```bash
stripe listen --forward-to localhost:8000/webhook
```

Stripe has **no API to complete a Checkout Session** — the success path can only be exercised by paying with test card `4242 4242 4242 4242`.

---

## 🚀 Deployment

Deployed separately from the Next.js frontend. Before deploying: set `MONGODB_URI`, `CLIENT_URL` (the deployed frontend origin), Stripe secrets (if used), optional `GEMINI_API_KEY`; configure the production webhook URL for `checkout.session.*`, `charge.refunded` and the subscription events; confirm Atlas network access. **No deploy happens without the owner's permission.**

---

## 📁 Project Structure

```text
bechedaw-server/
├── index.js                # Thin entry: re-exports src/server.js
├── seed.js                 # Idempotent marketplace seed (npm run seed)
├── package.json / package-lock.json
├── .env.example            # Placeholders only
├── README.md / AGENTS.md
└── src/
    ├── app.js              # CORS -> raw /webhook -> /applySeller 6mb json ->
    │                       # 1mb json -> routers -> 404 -> error handler
    ├── server.js           # env -> connectDb() + ensureIndexes() -> listen
    ├── config/
    │   ├── env.js          # dotenv, MONGODB_URI check, CLIENT_URL origins
    │   ├── db.js           # shared MongoClient + collections + indexes
    │   ├── stripe.js       # guarded Stripe client (null without a key)
    │   └── gemini.js       # GEMINI_API_KEY + generateContent() helper
    ├── middlewares/
    │   ├── authMiddleware.js  # requireAuth, optionalAuth, requireRole,
    │   │                      # verifyAdmin/Seller/ApprovedSeller, normalizeRole
    │   └── errorMiddleware.js # handle() wrapper, 404, JSON/500 handler
    ├── utils/
    │   ├── helpers.js      # ids, strings, pagination, roleQuery, attachUserNames
    │   ├── validate.js     # dependency-free field validators
    │   ├── rateLimit.js    # in-memory fixed-window limiter
    │   └── subscription.js # legacy premium helpers
    └── modules/<feature>/  # categories, listings, sellerApplications, orders,
        ├── *.routes.js     #   payments, reviews, wishlist, user, admin,
        ├── *.controller.js #   dashboard, analytics, assistant, subscription
        └── *.service.js    # business logic; returns { status, body }
```

**To add an API:** service function (returns `{ status, body }`) → thin controller → route with middleware + `handle("Could not …", …)` → register the router in `src/app.js` → test public/auth/role/ownership/validation paths.

---

## 👨‍💻 Author

**Montasir Alam**

- GitHub: [@montasir132](https://github.com/montasir132)
- Frontend Repository: [Bechedaw Client](https://github.com/montasir132/PizzaHub)
- Backend Repository: [Bechedaw Server](https://github.com/montasir132/PizzaHub-Server)

<div align="center">

Made with ❤️ for the community

</div>
