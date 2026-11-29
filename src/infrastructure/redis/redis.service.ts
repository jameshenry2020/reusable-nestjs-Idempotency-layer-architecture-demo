import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { RedisConfiguration } from 'src/config/app.config';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RedisService.name);
    private client: Redis;

    private static readonly RELEASE_SCRIPT = `
        if redis.call('get', KEYS[1]) == ARGV[1] then
            return redis.call('del', KEYS[1])
        end
        return 0
    `;

    private static readonly RENEW_SCRIPT = `
        if redis.call('get', KEYS[1]) == ARGV[1] then
            return redis.call('pexpire', KEYS[1], ARGV[2])
        end
        return 0
    `;

    constructor(private readonly config: RedisConfiguration) {
        this.client = new Redis({
            host: config.redisHost,
            port: config.redisPort,
            maxRetriesPerRequest: 3,
            // Fail commands immediately while disconnected instead of queueing them;
            // callers fall back to Postgres.
            enableOfflineQueue: false,
            // Keep reconnecting forever with capped backoff so Redis can recover.
            retryStrategy: (times) => Math.min(times * 200, 2000),
            lazyConnect: true,
        });

        this.client.on('error', (err) => {
            this.logger.error('Redis connection error', err.message);
        });
    }

    async onModuleInit(): Promise<void> {
        try {
            await this.client.connect();
            this.logger.log(
                `Redis connected to ${this.config.redisHost}:${this.config.redisPort}`,
            );
        } catch (error) {
            this.logger.warn(
                'Redis connection failed — idempotency will use DB-only mode',
                (error as Error).message,
            );
        }
    }

    async onModuleDestroy(): Promise<void> {
        await this.client.quit().catch(() => {
            // Ignore disconnect errors on shutdown
        });
    }

    /**
     * Returns true if Redis is connected and operational.
     */
    isAvailable(): boolean {
        return this.client.status === 'ready';
    }

    /**
     * Gets a cached value from Redis.
     * Returns null if the key doesn't exist or Redis is unavailable.
     */
    async get(key: string): Promise<string | null> {
        if (!this.isAvailable()) return null;

        try {
            return await this.client.get(key);
        } catch (error) {
            this.logger.warn(`Redis GET failed for key=${key}`, (error as Error).message);
            return null;
        }
    }

    /**
     * Sets a value in Redis with an optional TTL (in seconds).
     * Silently fails if Redis is unavailable.
     */
    async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
        if (!this.isAvailable()) return;

        try {
            if (ttlSeconds) {
                await this.client.setex(key, ttlSeconds, value);
            } else {
                await this.client.set(key, value);
            }
        } catch (error) {
            this.logger.warn(`Redis SET failed for key=${key}`, (error as Error).message);
        }
    }

    /**
     * Deletes a key from Redis.
     */
    async del(key: string): Promise<void> {
        if (!this.isAvailable()) return;

        try {
            await this.client.del(key);
        } catch (error) {
            this.logger.warn(`Redis DEL failed for key=${key}`, (error as Error).message);
        }
    }

    /**
     * Atomically acquires a distributed lock in Redis using SET NX PX with a unique owner token.
     * Returns the token if acquired, or null if another process holds the lock.
     * If Redis is unavailable, returns a fallback token to allow DB-only mode.
     */
    async acquireLock(key: string, ttlMs: number): Promise<string | null> {
        if (!this.isAvailable()) {
            return `db-fallback-${randomUUID()}`;
        }

        const token = randomUUID();
        try {
            const result = await this.client.set(key, token, 'PX', ttlMs, 'NX');
            return result === 'OK' ? token : null;
        } catch (error) {
            this.logger.warn(`Redis acquireLock failed for key=${key}`, (error as Error).message);
            return `db-fallback-${randomUUID()}`;
        }
    }

    /**
     * Atomically releases the lock only if the token matches (compare-and-delete).
     * Prevents a process from deleting a lock acquired by another process after timeout.
     */
    async releaseLock(key: string, token: string): Promise<boolean> {
        if (!this.isAvailable() || token.startsWith('db-fallback-')) {
            return true;
        }

        try {
            const result = await this.client.eval(RedisService.RELEASE_SCRIPT, 1, key, token);
            return result === 1;
        } catch (error) {
            this.logger.warn(`Redis releaseLock failed for key=${key}`, (error as Error).message);
            return false;
        }
    }

    /**
     * Atomically extends the lock TTL only if the token matches (lease renewal / heartbeat).
     */
    async renewLock(key: string, token: string, ttlMs: number): Promise<boolean> {
        if (!this.isAvailable() || token.startsWith('db-fallback-')) {
            return true;
        }

        try {
            const result = await this.client.eval(RedisService.RENEW_SCRIPT, 1, key, token, ttlMs);
            return result === 1;
        } catch (error) {
            this.logger.warn(`Redis renewLock failed for key=${key}`, (error as Error).message);
            return false;
        }
    }
}
