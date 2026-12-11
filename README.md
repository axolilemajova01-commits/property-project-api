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

Then start ntlo-web, whose dev server forwards `/auth`, `/graphql` and `/socket.io` to this API.

## Accounts

- `POST /auth/signup`, `POST /auth/login`, `POST /auth/logout` and `GET /auth/me` are in `src/auth/`. People sign up as a guest or a property provider; admin accounts can't be created through sign-up.
- Passwords are hashed with scrypt from Node's built-in crypto, and must pass the rules in `src/shared/password.ts`.
- Sessions live in Redis for 30 days. The browser holds them in an httpOnly, SameSite=Lax cookie named `ntlo_session`.
- Login and sign-up attempts are rate-limited per IP address and per email.
- Provider accounts include the names of the properties they own.
- Seeded sample accounts (`admin@example.test`, `olive@example.test`, `lerato@example.test`) use the development password `ntlo-demo-2026`.

## Stay search

`stays(latitude, longitude, radiusKm)` returns verified properties nearest first, with their distance from the point. Without a point it returns every verified property. Property locations are the `latitude` and `longitude` columns.

## Shared code

`src/shared` holds the password rules, dispatch (matching) rules, the list of searchable places and the shared types. ntlo-web has an identical copy. **When you change a file there, make the same change in the other repo**, or the form and the API will disagree.

## Changing the database

Edit `src/db/schema.ts`, run `npm run db:generate` to create a migration in `drizzle/`, then run `npm run db:migrate`.

## Deploying apart from the web app

Set `WEB_ORIGIN` to the web app's address; CORS allows it with credentials. Keep both on the same site (for example `ntlo.co.za` and `api.ntlo.co.za`) so the SameSite=Lax session cookie is sent, and set `VITE_API_URL` and `VITE_GRAPHQL_URL` in ntlo-web to the API's address.
