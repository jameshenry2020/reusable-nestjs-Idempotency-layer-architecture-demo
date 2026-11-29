import { ConflictException, HttpException, Injectable, Logger } from '@nestjs/common';
import { IdempotencyRepository } from './idempotency.repository';
import { CreateIdempotencyKeyDTO, UpdateIdempotencyKeyDTO } from './dto/idempotency.dto';
import { IdempotencyBeginResult, IdempotencyBeginStatus } from './idempotency.types';
import { IdempotencyStatus } from 'generated/prisma/enums';
import { Prisma } from 'generated/prisma/client';
import { IdempotencyConfiguration } from 'src/config/app.config';
import { RedisService } from 'src/infrastructure/redis/redis.service';

const DEFAULT_TTL_SECONDS = 86400; // 24 hours
const REDIS_KEY_PREFIX = 'idem:';

@Injectable()
export class IdempotencyService {
    private readonly logger = new Logger(IdempotencyService.name);

    constructor(
        private readonly repository: IdempotencyRepository,
        private readonly config: IdempotencyConfiguration,
        private readonly redis: RedisService,
    ) {}

    /**
     * Begins an idempotency check. Either creates a new record (NEW),
     * returns a cached response (COMPLETED), detects a conflict (CONFLICT),
     * or indicates an in-progress request (PROCESSING).
     *
     * Fast-path: checks Redis cache first for completed responses before hitting DB.
     */
    async startIdempotency(
        dto: CreateIdempotencyKeyDTO,
        userId: string = 'anonymous',
    ): Promise<IdempotencyBeginResult> {
        const cacheKey = this.buildCacheKey(dto.scope, dto.key);

        // ── 1. Fast-path: check Redis cache for completed responses ──
        const cached = await this.redis.get(cacheKey);
        if (cached) {
            try {
                const parsed = JSON.parse(cached) as {
                    requestHash: string;
                    status: number;
                    headers?: Record<string, string>;
                    body: unknown;
                };

                if (parsed.requestHash !== dto.requestHash) {
                    return { status: IdempotencyBeginStatus.CONFLICT };
                }

                this.logger.debug(`Redis cache hit for key=${dto.key}`);
                return {
                    status: IdempotencyBeginStatus.COMPLETED,
                    response: {
                        status: parsed.status,
                        headers: parsed.headers,
                        body: parsed.body,
                    },
                };
            } catch {
                // Corrupted cache entry — fall through to DB
                this.logger.warn(`Corrupted Redis cache for key=${cacheKey}, falling through to DB`);
                await this.redis.del(cacheKey);
            }
        }

        // ── 2. Acquire Redis distributed lock ──
        const lockKey = this.buildLockKey(dto.scope, dto.key);
        const lockTimeoutMs = this.config.lockTimeoutMs ?? 10000;
        const token = await this.redis.acquireLock(lockKey, lockTimeoutMs);

        // Another worker holds the distributed lock right now
        if (!token) {
            this.logger.debug(`Lock contention for key=${dto.key}, inspecting existing record`);
            return await this.inspectExisting(dto);
        }

        // ── 3. We hold the lock: query or insert in DB ──
        const existing = await this.repository.find(dto.scope, dto.key);

        if (existing) {
            if (existing.expiresAt < new Date()) {
                this.logger.debug(
                    `Idempotency record expired for scope=${dto.scope} key=${dto.key}, deleting`,
                );
                await this.repository.deleteById(existing.id);
                await this.redis.del(cacheKey);
                // Fall through to insert fresh record
            } else {
                return await this.handleExistingWithLock(existing, dto, lockKey, token, lockTimeoutMs);
            }
        }

        try {
            const ttl = dto.ttlSeconds ?? this.config.defaultTtlSeconds ?? DEFAULT_TTL_SECONDS;
            const expiresAt = new Date(Date.now() + ttl * 1000);

            const newRecord = await this.repository.create(dto, expiresAt, userId);

            this.logger.debug(
                `Created idempotency record id=${newRecord.id} scope=${dto.scope} key=${dto.key}`,
            );

            return {
                status: IdempotencyBeginStatus.NEW,
                recordId: newRecord.id,
                lockKey,
                lockToken: token,
            };
        } catch (error) {
            // Race condition: another request created the record concurrently.
            // The unique constraint on (scope, key) catches this.
            if (!this.isUniqueViolation(error)) {
                await this.redis.releaseLock(lockKey, token);
                throw error;
            }

            this.logger.debug(
                `Unique violation race for scope=${dto.scope} key=${dto.key}, re-fetching`,
            );

            const raced = await this.repository.find(dto.scope, dto.key);
            if (!raced) {
                await this.redis.releaseLock(lockKey, token);
                throw error;
            }

            return await this.handleExistingWithLock(raced, dto, lockKey, token, lockTimeoutMs);
        }
    }

    /**
     * Inspects an existing record when another worker holds the distributed lock.
     */
    private async inspectExisting(
        dto: CreateIdempotencyKeyDTO,
    ): Promise<IdempotencyBeginResult> {
        const existing = await this.repository.find(dto.scope, dto.key);
        if (!existing) {
            // Lock was acquired by another process just before DB insert
            return { status: IdempotencyBeginStatus.PROCESSING };
        }

        if (existing.requestHash !== dto.requestHash) {
            return { status: IdempotencyBeginStatus.CONFLICT };
        }

        if (existing.status === IdempotencyStatus.COMPLETED) {
            return {
                status: IdempotencyBeginStatus.COMPLETED,
                response: {
                    status: existing.responseStatus!,
                    headers: (existing.responseHeaders as Record<string, string>) ?? undefined,
                    body: existing.responseBody,
                },
            };
        }

        return { status: IdempotencyBeginStatus.PROCESSING };
    }

    /**
     * Handles existing DB record when current process holds the distributed lock.
     * Takes over stale PROCESSING or FAILED records.
     */
    private async handleExistingWithLock(
        existing: {
            id: string;
            requestHash: string;
            status: IdempotencyStatus;
            responseStatus: number | null;
            responseHeaders: unknown;
            responseBody: unknown;
            lockedAt: Date | null;
        },
        dto: CreateIdempotencyKeyDTO,
        lockKey: string,
        token: string,
        lockTimeoutMs: number,
    ): Promise<IdempotencyBeginResult> {
        // Different request body with same key → conflict
        if (existing.requestHash !== dto.requestHash) {
            await this.redis.releaseLock(lockKey, token);
            return { status: IdempotencyBeginStatus.CONFLICT };
        }

        // Already completed → replay cached response
        if (existing.status === IdempotencyStatus.COMPLETED) {
            await this.redis.releaseLock(lockKey, token);
            return {
                status: IdempotencyBeginStatus.COMPLETED,
                response: {
                    status: existing.responseStatus!,
                    headers: (existing.responseHeaders as Record<string, string>) ?? undefined,
                    body: existing.responseBody,
                },
            };
        }

        // If Redis is in DB-fallback mode, check lockedAt to avoid taking over active processing
        if (!this.redis.isAvailable() && existing.status === IdempotencyStatus.PROCESSING) {
            const isStale =
                !existing.lockedAt ||
                Date.now() - existing.lockedAt.getTime() > lockTimeoutMs * 3;

            if (!isStale) {
                return { status: IdempotencyBeginStatus.PROCESSING };
            }
        }

        // Takeover: previous worker crashed (lock expired) or previous attempt failed.
        // Current worker owns the lock and safely restarts execution.
        await this.repository.markProcessing(existing.id);
        this.logger.debug(
            `Took over idempotency record id=${existing.id} (was ${existing.status}) scope=${dto.scope} key=${dto.key}`,
        );

        return {
            status: IdempotencyBeginStatus.NEW,
            recordId: existing.id,
            lockKey,
            lockToken: token,
        };
    }

    /**
     * Starts a periodic heartbeat to renew the distributed lock lease while the handler runs.
     * Prevents lock expiration during long operations. Returns a stop function.
     */
    startHeartbeat(
        lockKey?: string,
        token?: string,
        recordId?: string,
    ): () => void {
        if (!lockKey || !token) {
            return () => {};
        }

        const lockTimeoutMs = this.config.lockTimeoutMs ?? 10000;
        const intervalMs = Math.max(100, Math.floor(lockTimeoutMs / 3));

        const timer = setInterval(async () => {
            try {
                if (this.redis.isAvailable()) {
                    const renewed = await this.redis.renewLock(lockKey, token, lockTimeoutMs);
                    if (!renewed) {
                        this.logger.error(`Lost idempotency lease for key=${lockKey}`);
                    }
                } else if (recordId) {
                    await this.repository.touchLock(recordId);
                }
            } catch (err) {
                this.logger.warn(`Heartbeat renewal failed for key=${lockKey}`, (err as Error).message);
            }
        }, intervalMs);

        return () => clearInterval(timer);
    }

    /**
     * Releases the distributed lock using atomic compare-and-delete.
     */
    async releaseLock(lockKey?: string, token?: string): Promise<void> {
        if (!lockKey || !token) return;
        await this.redis.releaseLock(lockKey, token);
    }

    /**
     * Marks an idempotency record as COMPLETED with the response data.
     * Also caches the completed response in Redis for fast-path lookups.
     */
    async completeIdempotency(
        recordId: string,
        payload: UpdateIdempotencyKeyDTO,
    ): Promise<void> {
        const record = await this.repository.complete(recordId, payload);
        this.logger.debug(`Completed idempotency record id=${recordId}`);

        // Cache in Redis for fast-path
        const cacheKey = this.buildCacheKey(record.scope, record.key);
        const ttlSeconds = Math.max(
            1,
            Math.floor((record.expiresAt.getTime() - Date.now()) / 1000),
        );

        await this.redis.set(
            cacheKey,
            JSON.stringify({
                requestHash: record.requestHash,
                status: payload.responseStatus,
                headers: payload.responseHeaders,
                body: payload.responseBody,
            }),
            ttlSeconds,
        );
    }

    /**
     * Marks an idempotency record as COMPLETED within an active Prisma transaction.
     * Guarantees that business operations (e.g. payment ledger) and the idempotency state
     * commit atomically, eliminating the crash window.
     */
    async completeInTransaction(
        tx: Prisma.TransactionClient,
        recordId: string,
        payload: UpdateIdempotencyKeyDTO,
    ) {
        const record = await this.repository.completeInTransaction(tx, recordId, payload);
        this.logger.debug(`Completed idempotency record in transaction id=${recordId}`);
        return record;
    }

    /**
     * Caches a completed idempotency response in Redis after transaction commit.
     * Best-effort: failure only logs a warning since Postgres holds the source of truth.
     */
    async cacheCompletedResponse(
        scope: string,
        key: string,
        requestHash: string,
        payload: UpdateIdempotencyKeyDTO,
        expiresAt: Date,
    ): Promise<void> {
        try {
            const cacheKey = this.buildCacheKey(scope, key);
            const ttlSeconds = Math.max(
                1,
                Math.floor((expiresAt.getTime() - Date.now()) / 1000),
            );

            await this.redis.set(
                cacheKey,
                JSON.stringify({
                    requestHash,
                    status: payload.responseStatus,
                    headers: payload.responseHeaders,
                    body: payload.responseBody,
                }),
                ttlSeconds,
            );
        } catch (error) {
            this.logger.warn(`Failed to cache completed idempotency response for key=${key}`, (error as Error).message);
        }
    }

    /**
     * Settles a failed execution.
     * Deterministic client errors (4xx, except 408 Request Timeout and 429 Too Many Requests)
     * are stored as COMPLETED responses so retries will replay the same deterministic error.
     * Server errors (5xx) or unexpected errors are marked as FAILED to allow fresh retries.
     */
    async settleFailure(recordId: string, error: unknown): Promise<void> {
        if (error instanceof HttpException) {
            const status = error.getStatus();
            const isDeterministic4xx =
                status >= 400 && status < 500 && status !== 408 && status !== 429;

            if (isDeterministic4xx) {
                try {
                    await this.completeIdempotency(recordId, {
                        responseStatus: status,
                        responseBody: error.getResponse(),
                    });
                    this.logger.debug(
                        `Stored deterministic 4xx error (status=${status}) for record=${recordId}`,
                    );
                    return;
                } catch (storeError) {
                    this.logger.error(
                        `Failed to store 4xx error for record=${recordId}`,
                        storeError,
                    );
                }
            }
        }

        // 5xx or unexpected error -> mark FAILED so key can be retried fresh
        await this.failIdempotency(recordId);
    }

    /**
     * Polls for completion when another request with the same key is currently in-flight.
     * Returns the completed response if resolved within timeoutMs.
     * Returns null if the in-flight request FAILED (allowing caller to re-claim).
     * Throws ConflictException (409) if the wait times out (never falls through to re-execute).
     */
    async waitForResult(
        scope: string,
        key: string,
        timeoutMs: number = 2000,
        pollIntervalMs: number = 100,
    ): Promise<{
        status: number;
        headers?: Record<string, string>;
        body: unknown;
    } | null> {
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
            // Check Redis fast-path cache first
            const cacheKey = this.buildCacheKey(scope, key);
            const cached = await this.redis.get(cacheKey);
            if (cached) {
                try {
                    const parsed = JSON.parse(cached);
                    return {
                        status: parsed.status,
                        headers: parsed.headers,
                        body: parsed.body,
                    };
                } catch {
                    // Corrupted cache - fall through to DB
                }
            }

            const record = await this.repository.find(scope, key);
            if (record?.status === IdempotencyStatus.COMPLETED) {
                return {
                    status: record.responseStatus!,
                    headers: (record.responseHeaders as Record<string, string>) ?? undefined,
                    body: record.responseBody,
                };
            }

            if (record?.status === IdempotencyStatus.FAILED) {
                this.logger.debug(`In-flight request for scope=${scope} key=${key} failed during wait`);
                return null;
            }

            await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        }

        // Timed out: we do NOT know if the first request is finished or still moving funds.
        // Never fall through to executing again!
        throw new ConflictException(
            'A request with this Idempotency-Key is currently being processed. Please retry later.',
        );
    }

    /**
     * Marks an idempotency record as FAILED.
     * Called when the handler throws an error, allowing the same key to be retried.
     */
    async failIdempotency(recordId: string): Promise<void> {
        try {
            await this.repository.markFailed(recordId);
            this.logger.debug(`Failed idempotency record id=${recordId}`);
        } catch (error) {
            // Don't let cleanup errors mask the original handler error
            this.logger.error(
                `Failed to mark idempotency record id=${recordId} as FAILED`,
                error,
            );
        }
    }

    /**
     * Deletes expired idempotency records.
     * Called by the scheduled cleanup task.
     */
    async cleanupExpired(): Promise<number> {
        return this.repository.deleteExpired();
    }

    /**
     * Detects Prisma unique constraint violation (P2002).
     */
    private isUniqueViolation(error: unknown): boolean {
        if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error
        ) {
            return (error as { code: string }).code === 'P2002';
        }
        return false;
    }

    /**
     * Builds a Redis cache key for an idempotency record.
     */
    private buildCacheKey(scope: string, key: string): string {
        return `${REDIS_KEY_PREFIX}${scope}:${key}`;
    }

    /**
     * Builds a Redis distributed lock key.
     */
    private buildLockKey(scope: string, key: string): string {
        return `${REDIS_KEY_PREFIX}lock:${scope}:${key}`;
    }
}