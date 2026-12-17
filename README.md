# ZYRAVA auth API

Express + MongoDB backend for the music app. MVC layout, stateless JWT access
tokens, rotating refresh sessions, double-submit CSRF and strict validation.

```
src/
├── config/        env parsing, pooled Mongo connection
├── models/        User, Session (Mongoose, unique indexes, TTL)
├── validators/    Zod schemas (strict objects)
├── services/      auth business logic
├── controllers/   HTTP request/response mapping
├── routes/        URL wiring + middleware order
├── middleware/    auth, csrf, validate, rate limits, errors
└── utils/         tokens, cookies, http helpers
```

## Run locally

```bash
cd backend
cp .env.example .env     # then fill in MONGO_URI + JWT secrets
npm install
npm run dev              # http://localhost:5000
```

The frontend reads `NEXT_PUBLIC_API_URL` (default `http://localhost:5000`).
MongoDB can be local (`mongodb://127.0.0.1:27017/zyrava`) or Atlas.

## Endpoints

| Method | Path                | Notes                                        |
| ------ | ------------------- | -------------------------------------------- |
| GET    | `/health`           | uptime + DB status, no rate limit            |
| GET    | `/api/auth/csrf`    | sets the CSRF cookie, returns the token      |
| POST   | `/api/auth/register`| name?, email **or** phone, password, remember|
| POST   | `/api/auth/login`   | identifier (email/phone), password, remember |
| POST   | `/api/auth/forgot-password/request` | email |
| POST   | `/api/auth/forgot-password/verify` | requestId, six-digit code as a string |
| POST   | `/api/auth/forgot-password/complete` | requestId, resetToken, password |
| GET    | `/api/admin/otp-requests` | Admin only. Supports page, limit, status and q |
| POST   | `/api/auth/refresh` | rotates the refresh cookie, new access token |
| POST   | `/api/auth/logout`  | revokes the session, clears the cookie       |
| GET    | `/api/auth/me`      | requires `Authorization: Bearer <jwt>`       |

Every POST requires `X-CSRF-Token` matching the `zyrava_csrf` cookie. The
access token is returned in JSON and kept in memory by the SPA; the refresh
token lives in an httpOnly cookie (`/api/auth`, 7 days, or 30 with "remember
me") and is rotated and hashed on every refresh.

## Password recovery

Only accounts with an email address and an existing Zyrava password receive a reset email. The request endpoint accepts a valid address with the same acknowledgement for missing and Google-only accounts. Registration and ordinary sign-in do not send codes.

The web client keeps the request ID and verification grant in the open dialog. Codes expire in 10 minutes, allow five guesses and are replaced on resend. A correct code is consumed in exchange for a five-minute, single-use grant. Saving a password increments the account session version, then the client signs in through the existing login endpoint with its original **Remember me** choice. See `src/config/passwordReset.js` for the limits.

The existing Nodemailer settings also deliver reset emails. For Render with the signed relay, deploy the updated admin Vercel function first, then the API and web client. Keep the current matching `ADMIN_WELCOME_RELAY_SECRET` and SMTP settings. No additional variables are required. Welcome-back opt-outs and automatic scheduling do not apply to user-requested password resets.

MongoDB stores keyed digests and a 30-day delivery and outcome history in `password_reset_requests`. The admin API only returns the short email reference and audit fields. If `MONGO_INDEXES=off`, create the indexes declared in `src/models/PasswordReset.js`, including the unique pending-request index and the TTL index.

Run `TEST_MONGO_PORT=27017 node --test tests/password-reset.test.js tests/password-auth.test.js tests/admin-welcome-email.test.js` with a local MongoDB instance to test the API using disposable databases and fake inboxes.

## Security decisions

- **Passwords**: bcrypt (cost 10), 8–72 chars, letter + number required.
- **Validation**: Zod `.strict()` on body/query/params; unknown keys rejected.
- **Mongo**: `sanitizeFilter`, schema-validated writes, unique sparse indexes on
  email and phone, no raw query objects from clients.
- **Sessions**: only SHA-256 hashes stored; `findOneAndDelete` on refresh makes
  replay of a rotated token fail; TTL index cleans expired rows.
- **CSRF**: 256-bit double-submit token, constant-time compare.
- **Rate limits**: 240 req/min/IP global, 25 auth attempts/15 min/IP, 120
  refreshes/15 min/IP.
- **Headers**: Helmet, CORS allowlist with credentials, `x-powered-by` off,
  16 kB JSON cap, compression.
- **Cookies**: httpOnly + Secure + SameSite=None in production (cross-site
  Vercel → Render), Lax on localhost.

## Free-tier capacity notes (Vercel + Render)

The API is stateless except Mongo, so it survives restarts and scales
vertically without sticky sessions. For a single Render free instance:

- one 10-connection Mongo pool, `lean()` reads, indexed lookups only
- auth is the only hot path; no per-request DB call for `me` beyond one find
- 25 login attempts per IP per 15 min means a credential-stuffing burst is
  rejected in memory before it reaches bcrypt or Atlas
- 16 kB body cap and JSON-only responses keep memory flat
- TTL cleanup happens in Mongo, not in a background job
- Render free services sleep; point a 5-minute uptime pinger at `/health`

For 500 truly simultaneous users, put the rate-limit store in Redis (single
line change in `middleware/rateLimit.js`), raise `maxPoolSize` only as far as
your Atlas tier allows, and keep the API on a paid instance so it does not
cold-start. The frontend itself is static/ISR on Vercel and does not touch
this API except for auth.

## Deploy

**Render**
- Use the API repository root containing `package.json` and `moderation/`.
- build: `npm ci` (Render runs the scanner setup and verification during postinstall)
- start: `npm start`
- env: `NODE_ENV=production`, `MONGO_URI`, both JWT secrets (32+ chars),
  `CLIENT_ORIGINS=https://your-app.vercel.app`

**Vercel**
- set `NEXT_PUBLIC_API_URL=https://your-api.onrender.com`
- allow that origin in `CLIENT_ORIGINS`

**Atlas**
- create a database user with read/write on the app database
- allow Render's egress (or `0.0.0.0/0` while testing)
- indexes are created by `User.init()` / `Session.init()` on boot
# zyrava-server

### Account-specific listening experience

`src/services/accountExperience.js` selects `brown-burgundy` only for the normalized
email `vimitharadottukaya@gmail.com` (verified against the existing account; the
original `gmil.com` spelling did not match an account).
All other accounts receive `standard`. Login, refresh and account responses include
this `experience` value; the web client uses it for the scoped palette and simplified
navigation. No account data or existing messages are deleted.

The personal account is excluded from community discovery, requests, conversation
lists, profiles and unread counts. Existing conversation IDs cannot be used to read,
write, mark read or send typing events involving this account. REST community access
and socket handshakes are denied for the account, so it cannot appear in online
presence. Authentication, music, playlists and the library remain available.

Deploy the API and web client together, then refresh the session to load the new
experience flag. The account email is kept on the server, not in the public client
bundle. Run `npm test` for policy and community regression checks; these use mocked
database records and do not change live accounts.

### Account customization console (web/PWA)

Authenticated standard accounts can create a look for themselves or search by name/email/phone
and propose one to another standard account. The reserved `brown-burgundy` account cannot
use the console, appear in this search, or receive changes through these endpoints.

The dedicated `/customize` page opens from the app dock and supports direct links, reloads, and browser Back.

The client provides 144 palettes, editable hex colors, four bundled dotLottie assets with
inline previews, per-screen animation selections (loading/header/fullscreen lyrics), a
loading message, and a preview isolated from the currently applied theme. Creator names
and masked contacts come from the authenticated account, never from the request body. Both the
recipient's home header and the console show this attribution.

- `GET /api/customization`: active look, pending proposals, received designs (including accepted), and designs created by this user.
- `GET /api/customization/users?q=...`: authenticated, bounded search (3–254 characters).
- `POST /api/customization/save`: retired; returns HTTP 402. Use the paid checkout endpoints below.
- `POST /api/customization/respond`: `{ id, accept, updatedAt }`. The recipient owns this
  action, and stale previews are rejected instead of applying a silently edited design.
- `POST /api/customization/reset`: `{}`. Restores the caller's default look.

Writes require CSRF and bearer authentication. Colors are six-digit hex values; animation
IDs are allowlisted, not arbitrary URLs. `Customization` has a unique creator/recipient
index; each recipient keeps a separate accepted snapshot on `User`, so editing a proposal
does not overwrite an already accepted look. A validated, cosmetic local-storage hint
allows returning devices to show the selected loading animation before session restoration;
it grants no account access and is cleared when a different/default account is restored.

Deploy server and web client together. `npm test` includes authorization, reserved-account,
validation, recipient acceptance, revision, attribution, reset, and HTTP/CSRF regression tests;
these tests use mock records and never write to production accounts.

Customization duration is optional: 1–525,600 minutes (up to 365 days), or until removed. The timer starts when a recipient applies a design; existing designs remain indefinite. Expired snapshots are excluded from authentication and customization responses, and the web app restores the original theme locally at expiry, including after returning from a background tab. Received includes accepted designs. Authenticated, CSRF-protected `POST /customization/remove` with `{ "id": "design-id" }` lets only the recipient remove a gift and clears the applied snapshot only when it matches that gift.

Customization writes are persisted in MongoDB (`customizations` proposals and `users.customization` accepted snapshots), not just in browser storage. The browser welcome hint is a disposable cache; the API reloads saved designs and the active snapshot on each authenticated session. Scrollbars throughout the web/PWA use the active theme’s thumb, hover, and track tokens.

Directory results show full usernames, mask email local-part middle characters (for example `re***t@example.com`), and expose only the last three phone digits (`•••• 210`). Phone searches accept the punctuation used during registration. The same server-side contact serializer covers sent/received designs and accepted snapshots, including legacy snapshots returned through authentication. No raw directory contacts are included in these responses, HTML attributes, or hidden controls; changing DOM text cannot reveal them. A listener's own authenticated profile still includes their own contact information. The old cosmetic welcome cache is discarded on upgrade.


### Customization checkout and admin payments (Razorpay)

Each save/apply to yourself or save/send to another account starts at **₹5 (500 paise, INR)**. Administrators can change this under **Payments → Checkout settings** (whole rupees, ₹1–₹10,000). Saving an edit is a new purchase. Recipients can accept already-paid gifts without another payment; removing a look is free. Existing designs remain usable. The server owns the price and freezes the design/recipient when creating the order.

Set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` only in the backend's environment (or its ignored `.env` locally). Never put the secret in `NEXT_PUBLIC_*`, the frontend, or source control. Rotate any credentials shared in chat before production. The frontend receives only the public key ID and order data. Test mode and live mode use the same code; set matching key pairs. Local configuration is not automatically copied to hosted deployments.

- `GET /api/customization/payments`: the signed-in user's pending checkouts, without payment details or raw directory contacts.
- `POST /api/customization/payments/order`: `{ requestId, expectedAmount, recipientId, config }`; `requestId` is a UUID reused for retries of the same checkout. Returns the server-created Razorpay order with its frozen price and credential version. A stale expectedAmount is rejected with HTTP 409 before an order is created.
- `POST /api/customization/payments/verify`: `{ purchaseId, razorpay_order_id, razorpay_payment_id, razorpay_signature }`; verifies HMAC-SHA256 against the stored order, checks ownership, payment amount/currency, captured status, refund amount, and paid order status before fulfillment.
- `POST /api/customization/payments/check`: `{ purchaseId }`; queries Razorpay server-to-server for recovery when the browser callback is lost. If authorization is awaiting manual capture, the backend captures the amount saved on that order, then verifies it.
- `POST /api/customization/payments/webhook`: raw-body HMAC authentication using a **separate** `RAZORPAY_WEBHOOK_SECRET`. This endpoint intentionally does not use browser bearer auth or CSRF.

On the Razorpay Dashboard, configure `https://YOUR-API-HOST/api/customization/payments/webhook` with `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, and `refund.processed`, using the same separate webhook secret as the backend. Use the deployed HTTPS API URL; localhost cannot receive Razorpay webhooks. Without Dashboard webhook configuration, normal checkout verification and the **Check payment** recovery button work, but a closed browser's payment is not fulfilled automatically until checked. Configure the webhook when deploying both applications.

`CustomizationPurchase` retains the immutable design, owner, order/payment IDs, amount, currency, and fulfillment timestamp in MongoDB. Fulfillment commits the purchase, design, and accepted self-snapshot in one MongoDB transaction (replica set/Atlas required). Duplicate callbacks, concurrent verification, and webhook retries do not reapply a previously fulfilled design or undo a recipient's later removal. Do not delete purchase records as a cleanup job.

The Customize page fetches the current price for **Pay ₹… and apply** and **Pay ₹… and send**, alongside **Check payment** and **Resume checkout**. Checkout uses Razorpay's hosted payment fields; ZYRAVA does not store card, UPI, or bank credentials. Cancellation or failed/unconfirmed payment leaves the design unapplied. If money was debited, check the existing payment before starting another checkout.

Validation: `npm test` includes fixed-price/ownership checks, forged-signature and underpayment rejection, capture validation, rollback/retry, duplicate/concurrent fulfillment, free recipient acceptance, and signed-webhook replay. Browser tests use a mocked checkout; no live charge is part of automated testing.


The admin `/payments` page lists persisted Razorpay statuses (awaiting payment, authorized, captured, failed, checkout error, partly refunded, refunded), separately from design fulfillment. It includes payer/recipient names with masked contacts, amount, order/payment IDs, creation/fulfillment/check times, filtered totals and search. Gross captured and net-after-refunds totals are not bank settlements and do not subtract gateway fees. **Sync status** refreshes a single record from Razorpay and can fulfill an already-captured payment; it never captures an authorization or issues a refund. Refund status does not automatically revoke a recipient's theme.

- Admin-only `GET /api/admin/payments`: paginated/searchable/filterable stored records and totals.
- Admin-only `GET /api/admin/payments/settings`: price, public key ID, configuration flags and last editor/time; never secret values or encrypted credential blobs.
- Admin-only `POST /api/admin/payments/settings`: `{ amountRupees, keyId?, keySecret?, webhookSecret? }`. Send both key fields to replace credentials; omit them to retain the existing pair. New pairs pass a read-only Razorpay authentication check before anything is saved. The optional webhook secret must also be updated in Razorpay Dashboard.
- Admin-only `POST /api/admin/payments/:id/sync`: refresh one order's observed payment state.
- Authenticated `GET /api/customization/payments/config`: current price/currency and availability only.

`PaymentSettings` is the source of truth after initialization. The ignored local `.env` key pair bootstraps it once; subsequent changes are made through Admin. Secrets use AES-256-GCM encryption with a stable **PAYMENT_SETTINGS_ENCRYPTION_KEY** (32 random bytes, base64) held only in the server environment. Deploy the same key to every backend instance and keep a secure backup; do not regenerate it on restart or deployment. The admin API never sends stored secrets back to the browser. Historical encrypted key versions are retained for pending purchases; do not revoke old Razorpay keys until pending orders have been reconciled. Each purchase freezes its amount and key version, so changes apply only to new orders. Price/key changes record the admin email and update time.

Deploy the backend, music client, and admin client together. Configure the backend's encryption key before serving payment settings. Configure the Razorpay Dashboard webhook with the deployed HTTPS URL for unattended status/refund updates; without that external setup, callback verification and manual status checks still work. No real charge is performed by the test suite.

### Per-user payment history

The web/PWA sidebar includes **Payments** (`/payments`), also linked from Customize. **Admin → Users → select a user → Payments** shows the same payer-scoped history for the selected account. Each entry explains whether the charge was to save/apply a personal customization or save/send a gift, with recipient name and masked contact details, the original amount, payment and fulfillment statuses, refund amount, timestamps and Razorpay references. Incoming gifts are not charges to the recipient. Pending/failed attempts are explicitly distinguished from confirmed payments. The reserved personal account's interface remains unchanged.

- Authenticated `GET /api/customization/payments/history?page=1&limit=10`: only the signed-in user's records; no caller-supplied user ID is accepted.
- Admin-only `GET /api/admin/users/:id/payments?page=1&limit=10`: selected user's payment history.

Both endpoints return `{ items, total, page, pages, limit }`, use a maximum page size of 50, stable newest-first ordering, and `Cache-Control: no-store`. They read stored payment states without creating/capturing payments or applying designs. Purpose is stored on new purchases and derived for older records. History survives theme removal or expiry; the saved/sent label describes fulfillment at payment time, not whether the theme is currently active. Credential versions, keys, and private design configuration are never included in history responses.

### Partner and birthday templates

Customize → Create a design now includes **For partner** and **Birthday** occasion tabs. Switching tabs keeps each draft's edits for the current session. Both use the same recipient search, payment, preview, acceptance, removal and expiry flow. Birthday starts with a gold/plum palette, birthday animations, a birthday loading message, and a one-day duration measured from acceptance (editable; this is not a scheduled delivery).

The optional config fields `template` (`partner` or `birthday`) and `wishMessage` (up to 280 plain-text characters) are stored in purchases, design proposals and accepted user snapshots. The wish appears in the recipient's home header and preview; `loadingMessage` still controls the loading screen. Older designs without these fields remain valid. Paid edits still replace the existing creator/recipient proposal and never modify an accepted gift without another acceptance.

Seven new local assets (`moments-1` through `moments-7`) join the original four couples animations. All eleven can be selected independently for loading, header and lyrics, in either occasion. Together, Birthday wishes, Dance party and Under the stars presets fill all three animation slots. Files and source URLs are documented in the web client's `public/animations/README.md`. Deploy both backend and web client so the API animation allowlist and bundled files remain in sync. The reserved personal experience is unchanged.

### Admin Vimitha appearance switch

The admin header's **Vimitha** toggle saves `AppearanceSettings.vimithaThemeEnabled` in MongoDB (enabled by default to preserve the existing experience). Off restores the standard web/PWA appearance for the reserved account, including the home header, colours, player shape, fullscreen lyrics decorations and remembered login/loading visuals. On restores the personal appearance. Other users' themes are unaffected.

This is strictly a presentation setting: `accountExperience()` and community exclusions remain unchanged. Audio Desk, Mixer, Community, EQ, Customize and Payments remain hidden/blocked for the reserved account in both states. The frontend keeps `personalExperience` for account restrictions and uses `personalThemeEnabled` only for visuals.

- Public `GET /api/appearance`: the single boolean only, needed before sign-in. No account or administrator metadata is exposed.
- Admin-only `GET /api/admin/appearance` and `POST /api/admin/appearance` with `{ "vimithaThemeEnabled": true | false }`: saved state plus the administrator email and update time.

Responses use `Cache-Control: no-store`. Relevant visible clients check every five seconds and on focus; initial loading/login personalization waits for server confirmation rather than trusting a stale local hint. A temporary failure keeps the last confirmed state; network recovery is required to receive newer settings. Deploy the backend, admin client and web client together (the web client adds the same-origin appearance rewrite).

## Chat media and profile photos

Set `CLOUDINARY_URL` in the backend environment (use `.env` locally and the
Render service's Environment settings in production). The frontend needs no
Cloudinary secret or unsigned upload preset. Deploy both the backend and web
client for the new `/api/media/*` and `/api/profile/*` routes.

- Accepted chat participants can send one image, video, or audio attachment,
  with an optional caption. Chat assets use authenticated Cloudinary delivery.
- Uploads go directly to Cloudinary with an owner-scoped, signed upload grant;
  the backend verifies actual Cloudinary metadata before publishing the media.
  This keeps large files out of Vercel and Render request buffers.
- Previews stay local until **Confirm & send**. Voice messages support hold,
  slide left to cancel, slide up to lock, and tap for hands-free recording.
  Releasing or stopping opens the preview; nothing uploads automatically.
- Chat audio, video and image uploads support up to 1.5 GB (1,500,000,000 bytes)
  per file at the application layer. Cloudinary must allow that size for both
  image and video resources (audio uses video storage). The client sends larger
  files in 16 MiB chunks. Profile images have a separate 5 MiB limit.
- Each account has separate per-minute limits for issuing or renewing upload
  grants (30), checking completion (90) and discarding files (30). The global
  request limit still applies. A pending scan returns HTTP 202 with a delay
  in `retryAfterMs`. The client waits before checking the same upload again.
  On HTTP 429 it respects `Retry-After`. A manual retry after a temporary
  check failure reuses the transferred file while the draft remains open.
- Images use signed `f_auto,q_auto` delivery URLs. Chat images are limited to
  1200px; profile photos use a 320px automatic square crop. These URLs must not
  be transformed again by a client image helper, which would invalidate the
  signature. Videos use native controls; audio uses the custom HeroUI player.
  Remote media does not autoplay or preload.
- Profile photos persist on the account and appear in chat and the sidebar.
- Unsent, canceled and replaced assets are cleaned up after the upload signature
  has expired plus a one-day grace period. Cleanup runs hourly while the backend
  is awake and on startup. Run `npm run media:cleanup` to trigger it manually.

`node --test tests/media-sharing.test.js tests/media-rate-limit.test.js` covers
upload validation, ownership, message persistence, rate limits, retry behavior,
optimized URLs and cancellation cleanup.

## Chat controls

- The chat header menu offers Block/Unblock and Clear chat, with confirmation.
  Blocking prevents sends, media grants and typing in either direction; each
  participant can remove only their own block. History remains readable.
- Clear chat and Delete for me persist `hiddenFor` on messages. They change
  only that account's history, previews and unread count; newer arrivals remain.
- Long press, right click, or the message options button opens Reply, four
  reactions (❤️ 😂 😮 👍), Delete for me, and sender-only Delete for everyone.
  Own text/captions can be edited for 20 minutes, enforced atomically by the API.
- Replies reference a message in the same authorized conversation. Deleted or
  hidden targets cannot leak through reply excerpts. Deleted-for-everyone media
  is released to the normal Cloudinary cleanup job.
- Mutations broadcast to the authorized participants/account tabs; revisions
  protect edited messages from older HTTP/socket responses. Refresh reads the
  visible message page again so offline clears/deletes are reflected.

`node --test tests/chat-actions.test.js` exercises permissions, edit deadlines,
reactions, replies, private deletion/clearing, blocks, and 1.5 GB chat media limits.

### Web Push

The API keeps a stable VAPID signing key pair in MongoDB and returns only the public key to browsers. Keep the push identity collection in database backups. Set `VAPID_SUBJECT` to a public HTTPS contact URL or a mailto address to override the default ZYRAVA website. Push requires HTTPS (or localhost) and user permission on each device. On iOS, enable it inside the installed Home Screen app.

The server sends encrypted notifications for chat activity and listening reminders. Guest subscriptions receive only listening reminders. A running API worker checks due reminders and pending broadcasts every 30 seconds. A sleeping host resumes them when it wakes. The admin header's **Send test push** targets registered accounts' subscribed devices. Its result counts push-service acceptances, expired endpoints and failures.

### Sign-in IP behind Vercel and Render

Set the same server-only `SIGNIN_IP_SECRET` in the Vercel music app and the Render API, then redeploy both. Generate a value with `openssl rand -hex 32`. The app signs the visitor IP supplied by Vercel on login, registration and session refresh. The API verifies it before recording the session. Other deployments continue to use Express's configured client IP. Existing private-IP records have no geographic estimate. The admin uses the bundled GeoIP database and loads the OpenStreetMap preview only when coordinates are available.

## Image and voice search

Recognition and appearance polling have separate request counters. Authenticated
library and profile operations share a per-listener limit across tabs. The
recognition endpoint still accepts at most 30 requests per minute per network
and runs one model job at a time.

**Optional separate image service.** To isolate memory and hosting limits,
deploy this same repository as a second Render web service with `npm ci`,
`npm run start:images`, and health check `/health`. Keep the existing account
service on `npm start`. The separate service exposes only the image and artwork
POST endpoints and health check. It needs no MongoDB connection or account
credentials. Set `IMAGE_SEARCH_API_URL` in the Next.js deployment to the new
service's HTTPS origin and redeploy the web app. Verify that an image upload
appears in the new service's access logs while the original API still serves
account requests.

The music app posts an image or short microphone sample to its own `/api/music/identify` route. That route sends the sample to this server at `/api/music/recognize/:mode`. Set `NEXT_PUBLIC_API_URL` on the music app to the account API origin.

The on-demand worker in `music-search/recognize.py` uses the managed Python environment described below. The installer verifies the [Tesseract fast models](https://github.com/tesseract-ocr/tessdata_fast/tree/87416418657359cb625c412a48b6e1d6d41c29bd) against pinned checksums. Image search detects the writing system locally and loads the corresponding OCR models alongside English. RapidOCR handles Latin and Chinese text and serves as a fallback when detection is inconclusive. The language selector can override detection for a short or mixed-language image. Spoken search uses the local Whisper Tiny model. Nearby music uses PyAV to decode browser recordings, then the music app server sends an audio fingerprint to Shazam.

Small screenshots are enlarged and sharpened before reading. On desktop playlists the reader checks the title and artist column separately from album names and dates. The app shows detected rows in order and queues only verified recordings. For a grid of up to nine square covers the reader checks each tile separately. The music app looks up the titles, fetches public catalogue thumbnails and sends them with the corresponding cropped thumbnails to `/api/music/recognize/artwork`. The worker checks for matching visual features using OpenCV, including a direct comparison of visible artwork when the final row is clipped. The catalogue only receives text queries and requests for its own artwork.

For movie cards, the worker separates prominent titles from credits and reports any language and release year it can read. The app checks for a film album and groups its playable tracks under the movie title. It uses composer credits only to find candidate albums for visual verification. An unreadable poster or conflicting movie matches may yield no soundtrack.

For music video thumbnails, the worker reads the original colors, ignores view counters and joins adjacent title words in reading order. The app checks the title and nearby singer credits against catalogue recordings. If the credits are unclear, it compares the thumbnail with the artwork for matching titles.

For stylized covers and custom song posters, the worker straightens prominent text, checks high-contrast readings across color channels and keeps stacked words together. It also reads small, angled artist credits. When a damaged letter suggests a different spelling, the app can use the printed artist to find candidates. A spelling correction alone cannot confirm a single without a matching cover.

Nearby music recognition normalizes quiet recordings, reduces steady background noise and preserves beats, instruments and vocals. It operates independently of speech transcription. If the full clip has no match, the music app checks fingerprints of overlapping excerpts from the beginning and end of sufficiently long clips. Conflicting identifications are discarded.

The worker reads media from standard input, writes its result to standard output and exits. It accepts one request at a time. Images are limited to 4 MiB and 16 megapixels. Audio is limited to 1 MiB and 16 seconds. The browser records up to 12 seconds of music or 8 seconds of speech. Microphone capture requires HTTPS or localhost.

## YouTube link search

The music app sends an 11-character public video ID as `application/octet-stream`
to `POST /api/music/recognize/youtube`. The worker uses yt-dlp without cookies
and reads at most 1.5 MiB per audio stream attempt from YouTube's media CDN.
It analyzes up to the first 96 seconds. Private videos, live streams and
recordings with long spoken introductions may have no usable sample.

The managed setup installs the pinned [YAMNet ONNX model](https://huggingface.co/zeropointnine/yamnet-onnx/tree/ac2ca3bd45d12ec1f19f1144205ea529b4e9dedf)
and verifies its SHA-256 digest. YAMNet scores music, singing and speech on
the CPU. Two separate 12-second excerpts are fingerprinted in memory when
available. If the top results disagree but a candidate follows the same
timeline, a third section must confirm the recording.
Shazam receives fingerprints. The API returns recording metadata, HTTP 204
for no match or HTTP 409 for conflicting recordings. It never serves or
saves the audio. Run `npm ci` and `npm run moderation:setup` to update an
existing local installation. The deployed server needs outbound HTTPS to
YouTube, its media CDN and Shazam.

## Chat safety

For Render, use the backend repository root, `npm ci` with install scripts enabled, and `npm start`. Include `.python-version` in the deployment. It selects the latest Python 3.12 patch. Render's built-in `RENDER` flag triggers installation and an offline test of Node, Python, OCR, images, audio, and video. To see the test output in the build log, use `npm ci --foreground-scripts`. No new environment variables are required.

The installer prefers Python 3.12. If the host has a different Python version, it uses Python 3 and pip to install a private copy of uv on Render. This avoids the platform's uv wrapper, which can exist even when the underlying tool is missing. Keep `.moderation-venv/` and `.moderation-cache/` with the deployed app. They are generated during the build and should stay out of Git.

For a fresh local checkout, `npm run dev` and `npm start` prepare the managed scanner if it is missing. The first setup needs network access for the packages and speech model. Later starts verify the cached files offline. You can also run `npm run moderation:setup` and `npm run moderation:check` explicitly. On other hosts, run those commands after `npm ci` during the build.

The worker uses CPU and temporary disk for one attachment at a time. `npm start` runs Node with memory-saving garbage collection settings to leave room for the scanner. Provision memory for the API and one Python inference pass together. Large videos, audio and peak traffic may require a larger instance.

Device and visit location lookups read the bundled `geoip-lite` 2.0.3 tables in small pages. The database page cache is limited to 5 MiB. Other package versions or custom datasets use the package's standard reader, which can use more memory. Run `node --test tests/sign-in-location.test.js` when updating this dependency.

### Busy chats

- Signed-in clients load conversations, requests and unread counts together from `GET /api/community/inbox`. The individual read routes still work. Chat and media budgets follow the signed-in account. The API still validates the live session and conversation membership separately.
- Socket.IO groups simultaneous joins into one visibility check. Large batches use a presence snapshot so clients can update all online indicators together. Private listeners are excluded. Only typing events can be sent from a socket.
- An upload waits in a per-process queue for a safety check. Up to 2,048 jobs can be outstanding, with four per sender. Two metadata jobs share a single media decoder. At capacity the API returns HTTP 202 and the client polls the same upload ID after the suggested delay. Cancellation removes waiting work. Unapproved attachments cannot be sent.
- The queue buffers bursts. A backlog of videos will take longer than the same number of small photos. Actual throughput depends on the host and the files being scanned. Run `node --test tests/chat-capacity.test.js tests/chat-queue.test.js` for the 1,100-listener simulations. Use `npm run moderation:check` for the separate offline scanner test.

### What the checks cover

- The [HaGeZi medium threat list](https://github.com/hagezi/dns-blocklists#tif) refreshes in the background every six hours. The app compares domain names and subdomains locally. It never visits a submitted link, expands redirects or sends the URL for analysis. A match is a risk signal. An unlisted URL has no safety guarantee. After 36 hours without an update, messages containing links wait for a user retry.
- The server checks submitted text, captions, filenames and edits. It does not receive drafts for moderation. Keyword and code-pattern rules are limited, especially across languages. Messages remain plain text.
- The profanity filter checks all 60 language lists locally for every message, including mixed-language chat. It also checks text extracted from uploads. Coverage varies by language, dialect and transcription quality. The filter can miss slang or flag words with innocent meanings. To adjust it, edit `src/moderation/profanity-terms.js` and add both blocked and allowed examples to `tests/profanity.test.js`. Use hyphens between words of a phrase. Run `node --test tests/profanity.test.js tests/chat-moderation.test.js tests/chat-language-paths.test.js`. In the adjacent `zyrava` web checkout, run `node scripts/sync-chat-moderation.mjs` and `node --test tests/chat-moderation.test.mjs`. Ship the generated preview files with the web app. The API checks each submission independently, including retries. Deploy the API first. Socket.IO accepts only typing indicators from clients. See `docs/chat-moderation.md` in the web checkout for coverage and maintenance.
- For chat uploads, including view-once media, the worker reads the authenticated delivery file. [NudeNet](https://pypi.org/project/nudenet/) checks images and sampled frames. RapidOCR and OpenCV read text and QR codes. [Whisper tiny](https://huggingface.co/Systran/faster-whisper-tiny) transcribes speech locally. Check model and dependency licenses before deployment. No transcripts are saved. For clips with sound the visual worker exits before the speech worker starts, so the two model sets do not share memory. Both checks must succeed before approval. Long scans poll the same completion route. Incomplete or unavailable checks prevent delivery and return a retry prompt.
- Chat blocks exposed chests (including shirtless men), genitals, buttocks and anus. The scanner checks the same exposure categories regardless of gender. A face, exposed midriff or bare arms alone do not trigger this rule. Small, obscured or compressed details can be missed. Run `npm run moderation:check` to check the policy and the Node/Python media pipeline using generated fixtures.
- Video frames are sampled about once a second and visible text every three seconds. Brief content, quiet speech and unfamiliar languages can be missed. Automatic detections can be wrong. The admin queue is for human review and does not suspend accounts.
- Only the sender reference, conversation reference, category, signal, source, review status and timestamps go into reports. The admin view resolves the current sender name and email. The 30-day expiry uses a MongoDB TTL index. If automatic index management is disabled, create the indexes defined in `src/models/ChatReport.js` during deployment.
- The completion queue and feed cache are process-local. For multiple API instances use sticky routing for upload completion or a shared queue. Size the temporary disk for the allowed upload limit. The service must reach the protected media CDN and the fixed threat feed.

### Public Spotify playlists and albums

When a public playlist or album preview is incomplete, the music app can request
`GET /api/music/spotify/playlist/:id` or `GET /api/music/spotify/album/:id`. Run `npm run spotify:setup`
after installing the server locally. Render runs the same setup on install.
It creates an isolated Python environment, uses a system Chromium if available,
or installs Playwright's headless Chromium. Set `SPOTIFY_CHROMIUM` to choose
another local Chromium executable. The host must support Chromium's sandbox.

The worker opens only public playlists and albums without a user session, reads the
numbered rows and returns a complete list in order. It never requests a user's
Spotify credentials. Successful results are reused for two minutes. If the
worker is busy or cannot confirm every row, the endpoint returns HTTP 204 so
the music app can use its other public sources.
