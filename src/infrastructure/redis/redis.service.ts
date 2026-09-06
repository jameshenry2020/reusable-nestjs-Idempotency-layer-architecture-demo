import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import { RedisConfiguration } from 'src/config/app.config';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RedisService.name);
    private client: Redis;

    constructor(private readonly config: RedisConfiguration) {
        this.client = new Redis({
            host: config.redisHost,
            port: config.redisPort,
            maxRetriesPerRequest: 3,
            retryStrategy: (times) => {
                if (times > 3) {
                    this.logger.warn('Redis retry limit exceeded, giving up');
                    return null; // Stop retrying
                }
                return Math.min(times * 200, 2000);
            },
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
}
