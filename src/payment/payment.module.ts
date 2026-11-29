import { Module } from '@nestjs/common';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';
import { PaymentRepository } from './payment.repository';
import { BankClient, MockBankClient } from './bank.client';
import { IdempotencyModule } from 'src/idempotency/idempotency.module';

@Module({
    imports: [IdempotencyModule],
    controllers: [PaymentController],
    providers: [
        PaymentService,
        PaymentRepository,
        {
            provide: BankClient,
            useClass: MockBankClient,
        },
    ],
    exports: [PaymentService, PaymentRepository, BankClient],
})
export class PaymentModule {}
