import { Module } from '@nestjs/common';
import { IdempotencyService } from './idempotency.service';
import { IdempotencyRepository } from './idempotency.repository';
import { IdempotencyInterceptor } from './interceptors/idempotency.interceptor';
import { IdempotencyCleanupService } from './idempotency-cleanup.service';

@Module({
    providers: [
        IdempotencyRepository,
        IdempotencyService,
        IdempotencyInterceptor,
        IdempotencyCleanupService,
    ],
    exports: [IdempotencyService, IdempotencyInterceptor],
})
export class IdempotencyModule { }