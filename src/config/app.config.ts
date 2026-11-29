import { Configuration, RequiredArgsConstructor, Value } from '@itgorillaz/configify';
import { IsNotEmpty, IsNumber, IsString, Min } from 'class-validator';

@Configuration()
export class RedisConfiguration {

    @Value('REDIS_HOST', { parse: (val) => (val && val.trim() ? val.trim() : 'localhost'), default: 'localhost' })
    @IsString()
    @IsNotEmpty()
    redisHost: string;

    @Value('REDIS_PORT', { parse: (val) => (val && !isNaN(parseInt(val, 10)) ? parseInt(val, 10) : 6379), default: 6379 })
    @IsNumber()
    @Min(1)
    redisPort: number;
}

@Configuration()
@RequiredArgsConstructor()
export class DatabaseConfiguration {
    @Value('DATABASE_URL')
    @IsString()
    @IsNotEmpty()
    databaseUrl: string;

    constructor(config: Required<DatabaseConfiguration>) {
        this.databaseUrl = config.databaseUrl;
    }
}

@Configuration()
export class IdempotencyConfiguration {
    @Value('IDEMPOTENCY_DEFAULT_TTL_SECONDS', {
        parse: (val) => parseInt(val, 10),
        default: 86400,
    })
    @IsNumber()
    @Min(1)
    defaultTtlSeconds: number;

    @Value('IDEMPOTENCY_LOCK_TIMEOUT_MS', {
        parse: (val) => parseInt(val, 10),
        default: 10000,
    })
    @IsNumber()
    @Min(1000)
    lockTimeoutMs: number;

    @Value('IDEMPOTENCY_CLEANUP_CRON', {
        default: '0 */6 * * *',
    })
    @IsString()
    cleanupCron: string;
}
