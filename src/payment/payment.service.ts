import { Injectable, Logger } from '@nestjs/common';
import { PaymentRepository, Payment } from './payment.repository';
import { CreatePaymentDTO } from './dto/create-payment.dto';
import { PrismaService } from 'src/database/prisma.service';
import { IdempotencyService } from 'src/idempotency/idempotency.service';
import { BankClient } from './bank.client';

@Injectable()
export class PaymentService {
    private readonly logger = new Logger(PaymentService.name);

    constructor(
        private readonly paymentRepository: PaymentRepository,
        private readonly prisma: PrismaService,
        private readonly idempotencyService: IdempotencyService,
        private readonly bankClient: BankClient,
    ) {}

    /**
     * Creates a payment.
     * When protected by an idempotency record ID:
     * 1. Propagates the idempotency record ID downstream to the banking rail / payment gateway.
     *    If the downstream call times out or drops an ACK packet, the provider safely dedupes.
     * 2. Commits the internal payment record and the IdempotencyKey COMPLETED status
     *    in a single atomic database transaction.
     * 3. Sanitizes the response stored in the idempotency log (protecting sensitive internal fields).
     */
    async createPayment(
        dto: CreatePaymentDTO,
        idempotencyRecordId?: string,
    ): Promise<Payment> {
        this.logger.log(
            `Processing payment: ${dto.amount} ${dto.currency} to ${dto.recipientId}`,
        );

        if (idempotencyRecordId) {
            // ── 1. Propagate Idempotency Key Downstream to Banking Rail ──
            // If the provider call hangs or drops the response, retrying with the same
            // idempotencyRecordId ensures the bank does NOT debit money twice.
            const bankResponse = await this.bankClient.transfer(
                {
                    amount: dto.amount,
                    currency: dto.currency,
                    recipientId: dto.recipientId,
                    description: dto.description,
                },
                { idempotencyKey: idempotencyRecordId },
            );

            // ── 2. Atomic Commit: Payment + Idempotency Completion ──
            const { payment, completedKey, clientSafeResponse } =
                await this.prisma.$transaction(async (tx) => {
                    const createdPayment = await this.paymentRepository.create(
                        {
                            amount: dto.amount,
                            currency: dto.currency,
                            recipientId: dto.recipientId,
                            description: dto.description,
                            idempotencyKeyId: idempotencyRecordId,
                        },
                        tx,
                    );

                    // Client-safe response sanitization (no internal DB or sensitive tokens stored in plain text)
                    const sanitizedResponse = {
                        id: createdPayment.id,
                        amount: createdPayment.amount,
                        currency: createdPayment.currency,
                        recipientId: createdPayment.recipientId,
                        description: createdPayment.description,
                        status: createdPayment.status,
                        bankReference: bankResponse.reference,
                        createdAt: createdPayment.createdAt,
                    };

                    const updatedKey = await this.idempotencyService.completeInTransaction(
                        tx,
                        idempotencyRecordId,
                        {
                            responseStatus: 201,
                            responseBody: sanitizedResponse,
                            resourceType: 'payment',
                            resourceId: createdPayment.id,
                        },
                    );

                    return {
                        payment: createdPayment,
                        completedKey: updatedKey,
                        clientSafeResponse: sanitizedResponse,
                    };
                });

            // ── 3. Best-Effort Redis Cache Population ──
            await this.idempotencyService.cacheCompletedResponse(
                completedKey.scope,
                completedKey.key,
                completedKey.requestHash,
                {
                    responseStatus: 201,
                    responseBody: clientSafeResponse,
                },
                completedKey.expiresAt,
            );

            this.logger.log(
                `Payment completed atomically with downstream propagation: id=${payment.id} bankRef=${bankResponse.reference}`,
            );
            return payment;
        }

        // Non-idempotent path fallback (if called without an idempotency key)
        const payment = await this.paymentRepository.create({
            amount: dto.amount,
            currency: dto.currency,
            recipientId: dto.recipientId,
            description: dto.description,
        });

        this.logger.log(`Payment completed: id=${payment.id}`);
        return payment;
    }
}
