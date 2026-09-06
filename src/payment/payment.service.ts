import { Injectable, Logger } from '@nestjs/common';
import { PaymentRepository, Payment } from './payment.repository';
import { CreatePaymentDTO } from './dto/create-payment.dto';

@Injectable()
export class PaymentService {
    private readonly logger = new Logger(PaymentService.name);

    constructor(private readonly paymentRepository: PaymentRepository) {}

    async createPayment(dto: CreatePaymentDTO): Promise<Payment> {
        this.logger.log(
            `Processing payment: ${dto.amount} ${dto.currency} to ${dto.recipientId}`,
        );

        // Simulate processing delay (e.g., calling an external payment gateway)
        await this.simulateProcessingDelay();

        const payment = await this.paymentRepository.create({
            amount: dto.amount,
            currency: dto.currency,
            recipientId: dto.recipientId,
            description: dto.description,
        });

        this.logger.log(`Payment completed: id=${payment.id}`);
        return payment;
    }

    /**
     * Simulates a processing delay to demonstrate idempotency
     * protecting against duplicate charges during retries.
     */
    private simulateProcessingDelay(): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, 500));
    }
}
