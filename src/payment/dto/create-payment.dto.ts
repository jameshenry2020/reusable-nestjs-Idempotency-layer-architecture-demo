import { IsInt, IsISO4217CurrencyCode, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';

export class CreatePaymentDTO {
    /**
     * Amount in minor currency units (e.g. kobo for NGN, cents for USD).
     * Prevents IEEE-754 floating point rounding errors in financial transactions.
     */
    @IsInt({ message: 'amount must be an integer in minor currency units (e.g., kobo, cents)' })
    @Min(1, { message: 'amount must be at least 1 minor unit' })
    amount: number;

    /**
     * ISO 4217 standard currency code (e.g. NGN, USD, EUR, GBP).
     */
    @IsISO4217CurrencyCode({ message: 'currency must be a valid 3-letter ISO 4217 currency code (e.g. NGN, USD, EUR)' })
    @IsNotEmpty()
    currency: string;

    @IsString()
    @IsNotEmpty()
    recipientId: string;

    @IsOptional()
    @IsString()
    description?: string;
}
