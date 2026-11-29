import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { CreateIdempotencyKeyDTO, UpdateIdempotencyKeyDTO } from './dto/idempotency.dto';
import { IdempotencyStatus } from 'generated/prisma/enums';
import { Prisma } from 'generated/prisma/client';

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

    /**
     * Completes the idempotency record inside an active database transaction.
     * Ensures that business data (e.g., payments) and the idempotency state commit atomically.
     */
    async completeInTransaction(
        tx: Prisma.TransactionClient,
        id: string,
        payload: UpdateIdempotencyKeyDTO,
    ) {
        return tx.idempotencyKey.update({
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

    /**
     * Atomically moves a FAILED record back to PROCESSING.
     * Returns true only for the single caller that wins the re-claim.
     */
    async reclaimFailed(id: string): Promise<boolean> {
        const { count } = await this.prisma.idempotencyKey.updateMany({
            where: { id, status: IdempotencyStatus.FAILED },
            data: {
                status: IdempotencyStatus.PROCESSING,
                lockedAt: new Date(),
            },
        });

        return count === 1;
    }

    /**
     * Updates an existing record's status to PROCESSING and refreshes lockedAt.
     * Used for takeover of stale or failed records when lock is acquired.
     */
    async markProcessing(id: string): Promise<void> {
        await this.prisma.idempotencyKey.update({
            where: { id },
            data: {
                status: IdempotencyStatus.PROCESSING,
                lockedAt: new Date(),
            },
        });
    }

    /**
     * Refreshes lockedAt timestamp for heartbeat when running in DB-fallback mode.
     */
    async touchLock(id: string): Promise<void> {
        try {
            await this.prisma.idempotencyKey.update({
                where: { id },
                data: {
                    lockedAt: new Date(),
                },
            });
        } catch (error) {
            this.logger.warn(`Failed to touch lockedAt for record id=${id}`, (error as Error).message);
        }
    }

    async deleteById(id: string) {
        return this.prisma.idempotencyKey.delete({
            where: { id },
        });
    }

    /**
     * Deletes expired idempotency records in efficient batches using raw SQL LIMIT.
     * Prevents long table locks in PostgreSQL when cleaning up millions of records.
     * Returns the count of deleted records in the batch.
     */
    async deleteExpired(batchSize = 500): Promise<number> {
        const count = await this.prisma.$executeRaw`
            DELETE FROM "IdempotencyKey"
            WHERE id IN (
                SELECT id FROM "IdempotencyKey"
                WHERE "expiresAt" < NOW()
                LIMIT ${batchSize}
            );
        `;

        this.logger.log(`Cleaned up ${count} expired idempotency records in batch of ${batchSize}`);
        return count;
    }
}
