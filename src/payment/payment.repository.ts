import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';

export interface Payment {
    id: string;
    amount: number;
    currency: string;
    recipientId: string;
    description?: string;
    status: 'pending' | 'completed';
    createdAt: Date;
}

/**
 * In-memory payment repository for demonstration purposes.
 * In production, this would use Prisma with a Payment model.
 */
@Injectable()
export class PaymentRepository {
    private readonly logger = new Logger(PaymentRepository.name);
    private readonly payments = new Map<string, Payment>();

    async create(data: {
        amount: number;
        currency: string;
        recipientId: string;
        description?: string;
    }): Promise<Payment> {
        const payment: Payment = {
            id: randomUUID(),
            amount: data.amount,
            currency: data.currency,
            recipientId: data.recipientId,
            description: data.description,
            status: 'completed',
            createdAt: new Date(),
        };

        this.payments.set(payment.id, payment);
        this.logger.log(`Payment created: id=${payment.id} amount=${payment.amount} ${payment.currency}`);

        return payment;
    }

    async findById(id: string): Promise<Payment | undefined> {
        return this.payments.get(id);
    }
}
