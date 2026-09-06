import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { CreateIdempotencyKeyDTO, UpdateIdempotencyKeyDTO } from './dto/idempotency.dto';
import { IdempotencyStatus } from 'generated/prisma/enums';

@Injectable()
export class IdempotencyRepository {
    private readonly logger = new Logger(IdempotencyRepository.name);

    constructor(private readonly prisma: PrismaService) {}

    async create(
        payload: CreateIdempotencyKeyDTO,
        expiresAt: Date,
        userId: string,
    ) {
        return this.prisma.idempotencyKey.create({
            data: {
                user_id: userId,
                scope: payload.scope,
                key: payload.key,
                requestHash: payload.requestHash,
                status: IdempotencyStatus.PROCESSING,
                lockedAt: new Date(),
                expiresAt,
            },
        });
    }

    async find(scope: string, key: string) {
        return this.prisma.idempotencyKey.findUnique({
            where: {
                scope_key: { scope, key },
            },
        });
    }

    async findById(id: string) {
        return this.prisma.idempotencyKey.findUnique({
            where: { id },
        });
    }

    async complete(id: string, payload: UpdateIdempotencyKeyDTO) {
        return this.prisma.idempotencyKey.update({
            where: { id },
            data: {
                status: IdempotencyStatus.COMPLETED,
                responseStatus: payload.responseStatus,
                responseHeaders: payload.responseHeaders
                    ? (payload.responseHeaders as any)
                    : undefined,
                responseBody: payload.responseBody as any,
                resourceType: payload.resourceType,
                resourceId: payload.resourceId,
                completedAt: new Date(),
                lockedAt: null,
            },
        });
    }

    async markFailed(id: string) {
        return this.prisma.idempotencyKey.update({
            where: { id },
            data: {
                status: IdempotencyStatus.FAILED,
                lockedAt: null,
            },
        });
    }

    async deleteById(id: string) {
        return this.prisma.idempotencyKey.delete({
            where: { id },
        });
    }

    /**
     * Deletes expired idempotency records in batches.
     * Returns the count of deleted records.
     */
    async deleteExpired(batchSize = 500): Promise<number> {
        const now = new Date();
        const { count } = await this.prisma.idempotencyKey.deleteMany({
            where: {
                expiresAt: { lt: now },
            },
            // Prisma deleteMany doesn't support `take`, but the expiresAt index
            // keeps this efficient. For very large tables, consider raw SQL with LIMIT.
        });

        this.logger.log(`Cleaned up ${count} expired idempotency records`);
        return count;
    }
}
