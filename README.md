# Ntlo API

The backend for Ntlo, an accommodation marketplace in which guests request a stay and verified providers accept or decline. The frontend lives in the separate **ntlo-web** repo.

Built with Fastify, GraphQL Yoga, Socket.IO, BullMQ and Drizzle ORM. It uses PostgreSQL 17 for data and Redis 8 for sessions, rate limits, offer-expiry jobs and Socket.IO fan-out.

## First-time setup

Requires Node.js 22.12+.

1. Start Postgres and Redis. Use **either** your local installs **or** `npm run services:up`, which needs Docker Desktop.
   With a local Postgres, create the dev role and database once:
   ```sh
   psql -U postgres -c "CREATE ROLE ntlo LOGIN PASSWORD 'ntlo';" -c "CREATE DATABASE ntlo OWNER ntlo;"
   ```
2. Install dependencies, then create the schema and load the sample data:
   ```sh
   npm ci
   cp .env.example .env
   npm run db:migrate
   npm run db:seed
   ```
3. Start the API with `npm run dev`. It runs at http://localhost:4000: GraphQL at `/graphql` (GraphiQL opens in the browser) and health checks at `/health`.

Then start ntlo-web (`npm run dev` in that repo, http://localhost:5173), whose dev server forwards `/auth`, `/bookings`, `/properties`, `/graphql` and `/socket.io` to this API.

Run the integration tests with `npm test`. They need Postgres and Redis running and the migrations applied. They use the database in `.env`, create their own accounts and properties around Upington, and delete them afterwards.

## Accounts

- `POST /auth/signup`, `POST /auth/login`, `POST /auth/logout` and `GET /auth/me` are in `src/auth/`. `PUT /auth/me` saves the person's `phone`; a property sees a guest's number only while their booking is confirmed, until check-out. People sign up as a guest or a property provider; admin accounts can't be created through sign-up.
- Passwords are hashed with scrypt from Node's built-in crypto, and must pass the rules in `src/shared/password.ts`.
- Sessions live in Redis for 30 days. The browser holds them in an httpOnly, SameSite=Lax cookie named `ntlo_session`.
- Login and sign-up attempts are rate-limited per IP address and per email.
- Provider accounts include the names of the properties they own.
- Seeded sample accounts (`admin@example.test`, `olive@example.test`, `lerato@example.test`) use the development password `ntlo-demo-2026`.

## Stay search

`stays(latitude, longitude, radiusKm)` returns verified properties nearest first, with their distance from the point. Without a point it returns every verified property. Property locations are the `latitude` and `longitude` columns.

## Bookings

Guests request a stay, the server offers it to one eligible provider at a time, and the guest confirms once a provider accepts. The code is in `src/bookings/`.

- `GET /bookings?view=guest|property|admin` lists requests. The view must match the account's role. Guests see their own requests. Providers see requests while one of their properties has the offer or the accepted booking. Admins see all of them.
- `POST /bookings` with `{type: "submit", key, details}` creates a request (201). Repeating it with the same key returns the same request (200). Reusing the key for different details returns 409.
- `POST /bookings/:ref/actions` takes `accept`, `decline`, `cancel` or `swap` with the expected property name, or `confirm` with the guest's name. A confirmed booking can be cancelled until the day before check-in, by the guest or by the property, which must give a `reason`. Its rooms are free again straight away.
- Who is acting comes from the session. The server works out the shortlist, nightly rates, deadlines and totals (rate × nights × rooms, in cents), and ignores any the browser sends.
- A request is matched to one room type in the chosen category, and all its rooms come from that type. That room sets the price and the availability.
- Every room has a number, unique at its property. Accepting gives the request real rooms in the same transaction that rechecks availability. A guest keeps one room for the whole stay, so a stay is only accepted when enough rooms are free on every night of it. A room is free again on check-out day.
- `room_holds` has one row per room and night, and that pair is its primary key, so the database can't give a room to two people.
- Providers see the room numbers once they accept. Guests see them once they confirm.
- Each offer has a BullMQ job (`offer-<id>`) that expires it after `OFFER_RESPONSE_SECONDS` (default 300). A sweep every 30 seconds catches any timer that was lost. A late or repeated job does nothing.
- After a property accepts, the guest has `CONFIRM_WINDOW_SECONDS` (default a day) to confirm, or until the check-in day ends if that is sooner. Then the request becomes Expired and the rooms are released.
- Status codes: 401 not signed in, 403 wrong role or view, 404 not yours to see, 409 the request has moved on, 400 or 422 invalid input.

## Properties

Providers run their own properties and admins review them. The code is in `src/properties/`.

- `GET /properties` lists a provider's own properties, or all of them for an admin, with room types and their rooms: each room's number, closed nights and guests.
- `POST /properties` registers a property as Pending. Its location is the centre of the chosen town or suburb. `PUT /properties/:id` changes one that isn't verified yet and sends it back for review.
- `POST /properties/:id/rooms` and `PUT /properties/:id/rooms/:roomId` save a room type and its list of rooms. A room keeps its `id` when its number changes, and one left out of the list is removed, unless a guest is booked in it. New prices apply to new requests only.
- `PUT /properties/:id/rooms/:roomId/blocks` closes or reopens some of its rooms from one night to another. Nights a guest has are skipped.
- `PUT /properties/:id/stays/:ref/room` moves a guest to another free room of the same type for the nights still to come. A confirmed guest sees the change in the request history.
- `POST /properties/:id/photos` adds one photo, sent as the raw file in the request body (JPG, PNG or WebP, up to 10 MB). Add `?room=<room type id>` for a photo of a room type. `PUT /properties/:id/photos/order` sets the order, main photo first. `DELETE /properties/:id/photos/:photoId` removes one; admins can also do this, and it is recorded.
- `POST /properties/:id/decision` (admin) verifies, rejects or asks for more information. A property needs a photo before it can be verified. Decisions are recorded, and `GET /properties/audit` lists them.

Only verified properties with at least one room are offered to guests.

## Notifications

Providers and admins are told about things as they happen: new, missed, confirmed and cancelled requests, review decisions, new properties and requests nobody could take. They are saved in the `notifications` table in the same transaction as the change, one per person. `GET /notifications` lists the signed-in person's latest 50 and how many are unread; `POST /notifications/read` marks one as read (`{ id }`), or all up to an id (`{ upTo }`). The code is in `src/notifications/`. Guests' notifications are built by the web app from their requests.

## Photos

The code is in `src/photos/`. Uploads are checked, turned upright and saved as WebP in two sizes, which drops hidden details such as the GPS location. `GET /media/<id>.webp` and `/media/<id>-small.webp` serve them.

Files are kept in the folder set by `PHOTO_DIR` (default `./uploads`, not in git), so back it up along with the database. Many hosts wipe local files on each deploy: before going live, change `src/photos/storage.ts` to use cloud storage.

## Places

Guests search and properties register with a place from `src/shared/places.ts` (the best known, written by hand) or `src/shared/place-list.ts` (about 12,650 cities, towns, townships and suburbs). The second file is made from the free [GeoNames](https://www.geonames.org) list, which must be credited (CC BY 4.0); the web app does so on its Help page. To add a missing place, put it in `places.ts`. To rebuild the list, follow the steps at the top of `scripts/build-places.ts`.

## Shared code

`src/shared` holds the password rules, dispatch (matching) rules, the list of searchable places and the shared types. ntlo-web has an identical copy. **When you change a file there, make the same change in the other repo**, or the form and the API will disagree.

## Changing the database

Edit `src/db/schema.ts`, run `npm run db:generate` to create a migration in `drizzle/`, then run `npm run db:migrate`.

## Behind a proxy

Most hosts put a proxy in front of the API. Set `TRUST_PROXY` to how many there are (usually `1`). Left at `0` behind a proxy, every visitor seems to share one address, so one person's failed logins could lock everyone out. Set too high, visitors could fake their address and dodge the limits.

## Deploying apart from the web app

Set `WEB_ORIGIN` to the web app's address; CORS allows it with credentials. Keep both on the same site (for example `ntlo.co.za` and `api.ntlo.co.za`) so the SameSite=Lax session cookie is sent, and set `VITE_API_URL` and `VITE_GRAPHQL_URL` in ntlo-web to the API's address.
