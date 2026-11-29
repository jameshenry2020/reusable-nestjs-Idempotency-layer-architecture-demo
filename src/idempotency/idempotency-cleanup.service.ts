import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { IdempotencyService } from './idempotency.service';

/**
 * Scheduled cleanup service that periodically removes expired idempotency records.
 * Uses IDEMPOTENCY_CLEANUP_CRON env var if set, defaulting to every 6 hours.
 * Prevents the idempotency table from growing unbounded.
 */
@Injectable()
export class IdempotencyCleanupService {
    private readonly logger = new Logger(IdempotencyCleanupService.name);

    constructor(private readonly idempotencyService: IdempotencyService) {}

    @Cron(process.env.IDEMPOTENCY_CLEANUP_CRON || '0 */6 * * *', {
        name: 'idempotency-cleanup',
    })
    async handleCleanup(): Promise<void> {
        this.logger.log('Starting idempotency records cleanup...');

        try {
            const deletedCount = await this.idempotencyService.cleanupExpired();
            this.logger.log(
                `Idempotency cleanup completed: ${deletedCount} expired records removed`,
            );
        } catch (error) {
            this.logger.error('Idempotency cleanup failed', error);
        }
    }
}
