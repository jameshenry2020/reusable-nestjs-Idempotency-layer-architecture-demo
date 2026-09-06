import { IsNotEmpty, IsNumber, IsOptional, IsString, Min } from 'class-validator';

export class CreatePaymentDTO {
    @IsNumber()
    @Min(0.01)
    amount: number;

    @IsString()
    @IsNotEmpty()
    currency: string;

    @IsString()
    @IsNotEmpty()
    recipientId: string;

    @IsOptional()
    @IsString()
    description?: string;
}
