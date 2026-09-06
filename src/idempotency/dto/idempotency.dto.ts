import { IsNotEmpty, IsNumber, IsOptional, IsString, Min } from 'class-validator';

export class CreateIdempotencyKeyDTO {
    @IsString()
    @IsNotEmpty()
    scope: string;

    @IsString()
    @IsNotEmpty()
    key: string;

    @IsString()
    @IsNotEmpty()
    requestHash: string;

    @IsOptional()
    @IsNumber()
    @Min(1)
    ttlSeconds?: number;
}

export class UpdateIdempotencyKeyDTO {
    @IsNumber()
    responseStatus: number;

    responseBody: unknown;

    @IsOptional()
    responseHeaders?: Record<string, string>;

    @IsOptional()
    @IsString()
    resourceType?: string;

    @IsOptional()
    @IsString()
    resourceId?: string;
}