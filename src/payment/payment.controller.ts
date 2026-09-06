import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { PaymentService } from './payment.service';
import { CreatePaymentDTO } from './dto/create-payment.dto';
import { Idempotent } from 'src/idempotency/decorators/idempotency.decorator';

@Controller('payments')
export class PaymentController {
    constructor(private readonly paymentService: PaymentService) {}

    /**
     * Creates a payment. Protected by idempotency to prevent duplicate charges.
     *
     * Requires `Idempotency-Key` header (client-generated UUID recommended).
     * - First call: processes the payment and returns the result.
     * - Subsequent calls with same key + same body: returns cached result (no re-processing).
     * - Same key + different body: returns 422 Unprocessable Entity.
     */
    @Post()
    @HttpCode(HttpStatus.CREATED)
    @Idempotent({ ttlSeconds: 86400 })
    async createPayment(@Body() dto: CreatePaymentDTO) {
        return this.paymentService.createPayment(dto);
    }
}
