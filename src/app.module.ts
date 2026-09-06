import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigifyModule } from '@itgorillaz/configify';

import { AppController } from './app.controller';
import { DatabaseModule } from './database/database.module';
import { RedisModule } from './infrastructure/redis/redis.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { IdempotencyInterceptor } from './idempotency/interceptors/idempotency.interceptor';
import { PaymentModule } from './payment/payment.module';

@Module({
    imports: [
        ConfigifyModule.forRootAsync(),
        ScheduleModule.forRoot(),
        DatabaseModule,
        RedisModule,
        IdempotencyModule,
        PaymentModule,
    ],
    controllers: [AppController],
    providers: [
        {
            provide: APP_INTERCEPTOR,
            useClass: IdempotencyInterceptor,
        },
    ],
})
export class AppModule {}
