# Retry-Safe Payments Engine (NestJS + PostgreSQL + Redis)

A production-grade reference implementation of **financial API idempotency** built with **NestJS**, **Prisma 7 (PostgreSQL)**, and **Redis**. Designed to guarantee at-most-once side effects across network drops, client retries, concurrent request stampedes, and server crashes.

> Built as the companion codebase for the two-part engineering series and YouTube walkthrough.

---

## Core Architectural Guarantees

* **Database as Source of Truth, Redis as Accelerator:** Redis handles fast-path replays (`idem:{scope}:{key}`) and distributed locks, while PostgreSQL enforces the ultimate concurrency boundary with `@@unique([scope, key])`. If Redis goes offline, requests seamlessly degrade to PostgreSQL (`db-fallback`) without failing payments.
* **Tenant & Endpoint Isolation:** Keys are scoped strictly as `{METHOD}:{routePath}:{userId}` via `AuthGuard`, preventing cross-user collisions or data leaks.
* **Canonical Request Fingerprinting:** Payloads are recursively key-sorted (`canonicalize()`) and hashed with SHA-256 (`hashRequest()`). Reusing an `Idempotency-Key` with a modified body is rejected with `422 Unprocessable Entity`, while re-ordered JSON keys replay safely.
* **Atomic Ledger & Idempotency Commit:** `PaymentService` executes external bank transfers **outside** the database transaction, then commits the `Payment` row and marks the `IdempotencyKey` as `COMPLETED` inside a single `prisma.$transaction()`.
* **Atomic Redis Locks & Lease Heartbeats:** Distributed locks use `SET NX PX` with unique owner tokens, atomic Lua scripts for compare-and-delete (`releaseLock`) and compare-and-extend (`renewLock`), plus periodic lease heartbeats during long-running requests.
* **Downstream Key Propagation & Lost-ACK Recovery:** The persisted `idempotencyRecordId` is forwarded to `BankClient` so even a `504 Gateway Timeout` after debiting can be safely retried without double-charging.
* **Scheduled Batched Cleanup:** `IdempotencyCleanupService` runs a cron job (`IDEMPOTENCY_CLEANUP_CRON`) deleting expired records in bounded SQL batches (`LIMIT 500`) to avoid long table locks.

---

## Request Lifecycle Overview

```mermaid
flowchart TD
    Req["POST /payments\nHeaders: Authorization + Idempotency-Key"] --> Guard["AuthGuard\nSets request.user.id"]
    Guard --> Interceptor["IdempotencyInterceptor\nValidates key, builds scope & SHA-256 hash"]

    Interceptor -->|"Payload Mismatch"| Err422["422 Unprocessable Entity"]
    Interceptor -->|"Already COMPLETED"| Replay["Replay Cached Response\n+ X-Idempotent-Replayed: true"]
    Interceptor -->|"In-Flight (PROCESSING)"| Wait["Poll up to 2s (waitForResult)\nor return 409 Conflict"]
    Interceptor -->|"NEW / Reclaimed"| Ctrl["PaymentController\nInjects @IdempotencyRecordId()"]

    Ctrl --> Bank["1. BankClient.transfer()\nOutside DB tx (propagates idempotencyRecordId)"]
    Bank --> Tx["2. prisma.$transaction()\nCreate Payment + Complete IdempotencyKey"]
    Tx --> Cache["3. Best-Effort Redis Cache\n+ finalize() releases lock & heartbeat"]
```

---

## Tech Stack

* **Framework:** NestJS 10 (`@nestjs/common`, `@nestjs/core`, `@nestjs/schedule`)
* **Database & ORM:** PostgreSQL + Prisma 7 (`@prisma/client`, `@prisma/adapter-pg`, `pg`)
* **Caching & Locking:** Redis 7 (`ioredis` + atomic Lua scripts)
* **Configuration & Validation:** `@itgorillaz/configify`, `class-validator`, `class-transformer`
* **Testing:** Jest + Supertest (`test/idempotency.e2e-spec.ts`)

---

## Project Structure

```text
├── prisma/
│   ├── schema.prisma                        # IdempotencyKey & Payment models
│   └── migrations/                          # PostgreSQL migrations
├── prisma7.config.ts                        # Prisma 7 CLI configuration
├── docker-compose.yml                       # Redis 7.4 container setup
├── docs/
│   ├── idempotency-blog-post-part-1.md      # Part 1: Architecture & distributed systems traps
│   └── idempotency-blog-post-part-2-v2.md   # Part 2: Step-by-step implementation guide
├── src/
│   ├── common/guards/
│   │   └── auth.guard.ts                    # Extracts user ID from Bearer token or x-user-id
│   ├── config/
│   │   └── app.config.ts                    # Validated Redis, DB, and idempotency settings
│   ├── database/
│   │   ├── database.module.ts               # Global Prisma database module
│   │   └── prisma.service.ts                # PrismaClient with @prisma/adapter-pg
│   ├── infrastructure/redis/
│   │   ├── redis.module.ts                  # Global Redis module
│   │   └── redis.service.ts                 # Atomic Lua locks & graceful DB fallback
│   ├── idempotency/
│   │   ├── decorators/idempotency.decorator.ts   # @Idempotent() & @IdempotencyRecordId()
│   │   ├── dto/idempotency.dto.ts
│   │   ├── interceptors/idempotency.interceptor.ts
│   │   ├── utils/idempotency.util.ts        # Canonical JSON sorting & SHA-256 hashing
│   │   ├── idempotency.constant.ts
│   │   ├── idempotency.types.ts
│   │   ├── idempotency.repository.ts        # Prisma queries & batched SQL expiration cleanup
│   │   ├── idempotency.service.ts           # Claim, poll, stale takeover, heartbeat & settle
│   │   ├── idempotency-cleanup.service.ts   # Scheduled expiration cron job
│   │   └── idempotency.module.ts
│   ├── payment/
│   │   ├── dto/create-payment.dto.ts
│   │   ├── bank.client.ts                   # BankClient interface & MockBankClient simulator
│   │   ├── payment.controller.ts            # POST /payments
│   │   ├── payment.repository.ts
│   │   ├── payment.service.ts               # External bank call + atomic DB commit
│   │   └── payment.module.ts
│   ├── app.module.ts
│   └── main.ts                              # 100kb JSON body limit & global ValidationPipe
└── test/
    └── idempotency.e2e-spec.ts              # End-to-end concurrency & recovery tests
```

---

## Getting Started

### Prerequisites

* **Node.js** `>= 20`
* **pnpm**
* **PostgreSQL** (local instance, Docker, or hosted Postgres)
* **Docker** (for running Redis via `docker-compose.yml`)

### 1. Install Dependencies

```bash
pnpm install
```

### 2. Start Redis

```bash
docker compose up -d
```

### 3. Configure Environment Variables

Create a `.env` file in the project root:

```env
PORT=3000
DATABASE_URL="postgresql://postgres:postgrespassword@localhost:5432/idempotency_db?schema=public"
REDIS_HOST=localhost
REDIS_PORT=6379
IDEMPOTENCY_DEFAULT_TTL_SECONDS=86400
IDEMPOTENCY_LOCK_TIMEOUT_MS=10000
IDEMPOTENCY_CLEANUP_CRON="0 */6 * * *"
```

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | HTTP server port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string (**required**) | — |
| `REDIS_HOST` | Redis hostname | `localhost` |
| `REDIS_PORT` | Redis port | `6379` |
| `IDEMPOTENCY_DEFAULT_TTL_SECONDS` | Expiration window for stored idempotency records | `86400` |
| `IDEMPOTENCY_LOCK_TIMEOUT_MS` | Distributed lock TTL in milliseconds (min `1000`) | `10000` |
| `IDEMPOTENCY_CLEANUP_CRON` | Cron expression for expired key cleanup | `0 */6 * * *` |

### 4. Apply Database Migrations & Generate Prisma Client

```bash
npx prisma migrate deploy --config prisma7.config.ts
npx prisma generate --config prisma7.config.ts
```

### 5. Run the Application

```bash
# Development (watch mode)
pnpm run start:dev

# Production build & start
pnpm run build
pnpm run start:prod
```

---

## API Usage (`POST /payments`)

All payment requests require:
1. Authentication via `Authorization: Bearer <userId>` (or `x-user-id: <userId>`).
2. `Idempotency-Key` header (`8–255` characters matching `[A-Za-z0-9_\-:.]`, UUIDv4 recommended).
3. `amount` in **minor units** (e.g., `5000000` kobo = ₦50,000.00).

```bash
# 1. Initial payment request -> 201 Created
curl -i -X POST http://localhost:3000/payments \
  -H "Authorization: Bearer usr_ada_lovelace" \
  -H "Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000" \
  -H "Content-Type: application/json" \
  -d '{"amount": 5000000, "currency": "NGN", "recipientId": "rec_tunde_123", "description": "Laptop payment"}'

# 2. Safe retry (even with re-ordered JSON keys) -> 201 Created + X-Idempotent-Replayed: true
curl -i -X POST http://localhost:3000/payments \
  -H "Authorization: Bearer usr_ada_lovelace" \
  -H "Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000" \
  -H "Content-Type: application/json" \
  -d '{"recipientId": "rec_tunde_123", "currency": "NGN", "amount": 5000000, "description": "Laptop payment"}'

# 3. Key reuse with altered payload -> 422 Unprocessable Entity
curl -i -X POST http://localhost:3000/payments \
  -H "Authorization: Bearer usr_ada_lovelace" \
  -H "Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000" \
  -H "Content-Type: application/json" \
  -d '{"amount": 50000000, "currency": "NGN", "recipientId": "rec_tunde_123"}'
```

---

## Testing & Verification

Run the end-to-end integration test suite against PostgreSQL and Redis:

```bash
pnpm run test:e2e
```

[test/idempotency.e2e-spec.ts](./test/idempotency.e2e-spec.ts) verifies:
1. **Security & Key Validation:** Rejects unauthenticated calls (`401`), missing keys (`400`), and malformed keys (`400`).
2. **Deterministic Replay:** Executes the payment and downstream bank transfer once, then replays with `X-Idempotent-Replayed: true`.
3. **Canonical Fingerprinting:** Rejects altered payloads on a reused key (`422`), while treating re-ordered JSON keys as identical.
4. **5-Way Parallel Stampede:** Fires 5 simultaneous `POST /payments` requests with `Promise.all` and verifies exactly 1 `Payment` row and 1 bank debit.
5. **Lost-ACK Recovery:** Simulates a `504 Gateway Timeout` after the bank debits funds and verifies that retrying with the same `Idempotency-Key` completes cleanly with only 1 downstream execution.

Other scripts:

```bash
pnpm run test       # Unit tests
pnpm run lint       # ESLint check/fix
pnpm run format     # Prettier format
```

---

## Companion Engineering Articles

* **[Part 1: Architecture, Race Conditions, and Distributed Systems Traps](https://henrydev.online/blog/how-to-build-idempotency-that-survives-races-crashes-and-bad-networks)**
* **[Part 2: Step-by-Step Implementation Guide](https://henrydev.online/blog/building-a-production-ready-idempotency-layer-in-nestjs-postgresql)**
