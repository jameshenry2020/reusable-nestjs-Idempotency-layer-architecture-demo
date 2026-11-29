import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { Payment, Prisma } from 'generated/prisma/client';

export { Payment };

/**
 * Production-grade Payment repository backed by Prisma and PostgreSQL.
 * Supports running within an optional transaction client (tx) for atomic commits
 * alongside idempotency state updates.
 */
@Injectable()
export class PaymentRepository {
    private readonly logger = new Logger(PaymentRepository.name);

    constructor(private readonly prisma: PrismaService) {}

    async create(
        data: {
            amount: number;
            currency: string;
            recipientId: string;
            description?: string;
            idempotencyKeyId?: string;
        },
        tx?: Prisma.TransactionClient,
    ): Promise<Payment> {
        const client = tx ?? this.prisma;
        const payment = await client.payment.create({
            data: {
                amount: Math.round(data.amount),
                currency: data.currency,
                recipientId: data.recipientId,
                description: data.description,
                idempotencyKeyId: data.idempotencyKeyId,
                status: 'completed',
            },
        });

        this.logger.log(
            `Payment created: id=${payment.id} amount=${payment.amount} ${payment.currency}`,
        );

        return payment;
    }

    async findById(id: string, tx?: Prisma.TransactionClient): Promise<Payment | null> {
        const client = tx ?? this.prisma;
        return client.payment.findUnique({
            where: { id },
        });
    }

    async findByIdempotencyKeyId(
        idempotencyKeyId: string,
        tx?: Prisma.TransactionClient,
    ): Promise<Payment | null> {
        const client = tx ?? this.prisma;
        return client.payment.findUnique({
            where: { idempotencyKeyId },
        });
    }
}
