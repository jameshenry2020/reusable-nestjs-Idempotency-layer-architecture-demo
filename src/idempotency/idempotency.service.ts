import { Injectable, Logger } from '@nestjs/common';
import { IdempotencyRepository } from './idempotency.repository';
import { CreateIdempotencyKeyDTO, UpdateIdempotencyKeyDTO } from './dto/idempotency.dto';
import { IdempotencyBeginResult, IdempotencyBeginStatus } from './idempotency.types';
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

        // ── Fast-path: check Redis for cached completed responses ──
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

        // ── Standard DB path ──
        const existing = await this.repository.find(dto.scope, dto.key);

        if (existing) {
            // Check if the record has expired
            if (existing.expiresAt < new Date()) {
                this.logger.debug(
                    `Idempotency record expired for scope=${dto.scope} key=${dto.key}, deleting`,
                );
                await this.repository.deleteById(existing.id);
                await this.redis.del(cacheKey);
                // Fall through to create a new record
            } else {
                return this.handleExisting(existing, dto.requestHash);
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
            };
        } catch (error) {
            // Race condition: another request created the record between our check and insert.
            // The unique constraint on (scope, key) catches this.
            if (!this.isUniqueViolation(error)) {
                throw error;
            }

            this.logger.debug(
                `Unique violation race for scope=${dto.scope} key=${dto.key}, re-fetching`,
            );

            const raced = await this.repository.find(dto.scope, dto.key);

            if (!raced) {
                // Shouldn't happen — the record that caused the violation vanished
                throw error;
            }

            return this.handleExisting(raced, dto.requestHash);
        }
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
     * Marks an idempotency record as FAILED.
     * Called by the interceptor when the handler throws an error,
     * allowing the same key to be retried.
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

    private handleExisting(
        existing: {
            requestHash: string;
            status: string;
            responseStatus: number | null;
            responseHeaders: unknown;
            responseBody: unknown;
        },
        currentRequestHash: string,
    ): IdempotencyBeginResult {
        // Different request body with the same key → conflict
        if (existing.requestHash !== currentRequestHash) {
            return { status: IdempotencyBeginStatus.CONFLICT };
        }

        // Same request, already completed → replay cached response
        if (existing.status === 'COMPLETED') {
            return {
                status: IdempotencyBeginStatus.COMPLETED,
                response: {
                    status: existing.responseStatus!,
                    headers: (existing.responseHeaders as Record<string, string>) ?? undefined,
                    body: existing.responseBody,
                },
            };
        }

        // Same request, still processing → tell caller to wait or reject
        return { status: IdempotencyBeginStatus.PROCESSING };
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
}