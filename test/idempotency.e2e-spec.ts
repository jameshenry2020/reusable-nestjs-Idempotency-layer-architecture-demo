import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from 'src/app.module';
import { PrismaService } from 'src/database/prisma.service';
import { BankClient } from 'src/payment/bank.client';

describe('Idempotency System (E2E Proof)', () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let bankClient: BankClient;

    const testUserId = 'usr_ada_lovelace';
    const authHeaders = {
        authorization: `Bearer ${testUserId}`,
    };

    beforeAll(async () => {
        const moduleFixture: TestingModule = await Test.createTestingModule({
            imports: [AppModule],
        }).compile();

        app = moduleFixture.createNestApplication();
        app.useGlobalPipes(
            new ValidationPipe({
                transform: true,
                whitelist: true,
                forbidNonWhitelisted: true,
            }),
        );

        await app.init();

        prisma = app.get(PrismaService);
        bankClient = app.get(BankClient);
    });

    afterAll(async () => {
        if (app) {
            await app.close();
        }
    });

    beforeEach(async () => {
        bankClient.setSimulateLostAck(false);
    });

    describe('1. Security & Validation Pre-conditions', () => {
        it('should reject unauthenticated request with 401 Unauthorized before idempotency check', async () => {
            const key = randomUUID();
            await request(app.getHttpServer())
                .post('/payments')
                .set('Idempotency-Key', key)
                .send({
                    amount: 5000000,
                    currency: 'NGN',
                    recipientId: 'rec_tunde_123',
                })
                .expect(401);
        });

        it('should reject request missing Idempotency-Key header with 400 Bad Request', async () => {
            await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .send({
                    amount: 5000000,
                    currency: 'NGN',
                    recipientId: 'rec_tunde_123',
                })
                .expect(400);
        });

        it('should reject malformed Idempotency-Key (invalid format/length) with 400 Bad Request', async () => {
            await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', 'short') // under 8 characters
                .send({
                    amount: 5000000,
                    currency: 'NGN',
                    recipientId: 'rec_tunde_123',
                })
                .expect(400);
        });
    });

    describe('2. Single Execution & Deterministic Replay', () => {
        it('should execute first request, create 1 payment, and replay cached response on sequential retry', async () => {
            const key = randomUUID();
            const payload = {
                amount: 5000000, // ₦50,000 in minor units (kobo)
                currency: 'NGN',
                recipientId: 'rec_tunde_123',
                description: 'Payment for laptop',
            };

            // First attempt: should execute fresh
            const res1 = await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send(payload)
                .expect(201);

            expect(res1.body).toHaveProperty('id');
            expect(res1.body.amount).toBe(5000000);
            expect(res1.headers['x-idempotent-replayed']).toBeUndefined();

            const paymentId = res1.body.id;

            // Second attempt: identical key + payload
            const res2 = await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send(payload)
                .expect(201);

            expect(res2.body.id).toBe(paymentId);
            expect(res2.headers['x-idempotent-replayed']).toBe('true');

            // Verify in PostgreSQL database directly: exactly 1 payment exists
            const paymentsInDb = await prisma.payment.findMany({
                where: { id: paymentId },
            });
            expect(paymentsInDb.length).toBe(1);

            // Verify downstream bank rail executed exactly once
            const idempotencyRecord = await prisma.idempotencyKey.findFirst({
                where: { key },
            });
            expect(bankClient.getExecutionCount(idempotencyRecord!.id)).toBe(1);
        });
    });

    describe('3. Request Fingerprinting & Canonical Hashing', () => {
        it('should detect payload tampering (same key, different amount) and reject with 422', async () => {
            const key = randomUUID();

            // First attempt with ₦50,000
            await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send({
                    amount: 5000000,
                    currency: 'NGN',
                    recipientId: 'rec_tunde_123',
                })
                .expect(201);

            // Second attempt with tampered amount ₦500,000
            const resTampered = await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send({
                    amount: 50000000,
                    currency: 'NGN',
                    recipientId: 'rec_tunde_123',
                })
                .expect(422);

            expect(resTampered.body.message).toContain(
                'already been used with a different request payload',
            );
        });

        it('should recognize re-ordered JSON fields as identical canonical payload', async () => {
            const key = randomUUID();

            // Order 1: amount, currency, recipientId
            const res1 = await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send({
                    amount: 150000,
                    currency: 'NGN',
                    recipientId: 'rec_chidi_999',
                })
                .expect(201);

            // Order 2: recipientId, amount, currency (different key insertion order in JSON)
            const res2 = await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send({
                    recipientId: 'rec_chidi_999',
                    amount: 150000,
                    currency: 'NGN',
                })
                .expect(201);

            expect(res2.body.id).toBe(res1.body.id);
            expect(res2.headers['x-idempotent-replayed']).toBe('true');
        });
    });

    describe('4. Concurrency Test: 5 Parallel Stampede Requests', () => {
        it('should handle 5 simultaneous parallel requests and execute EXACTLY once', async () => {
            const key = randomUUID();
            const payload = {
                amount: 7500000, // ₦75,000
                currency: 'NGN',
                recipientId: 'rec_folake_456',
                description: 'Concurrent stampede test',
            };

            // Fire 5 identical requests simultaneously using Promise.all
            const responses = await Promise.all([
                request(app.getHttpServer()).post('/payments').set(authHeaders).set('Idempotency-Key', key).send(payload),
                request(app.getHttpServer()).post('/payments').set(authHeaders).set('Idempotency-Key', key).send(payload),
                request(app.getHttpServer()).post('/payments').set(authHeaders).set('Idempotency-Key', key).send(payload),
                request(app.getHttpServer()).post('/payments').set(authHeaders).set('Idempotency-Key', key).send(payload),
                request(app.getHttpServer()).post('/payments').set(authHeaders).set('Idempotency-Key', key).send(payload),
            ]);

            // All responses must be either 201 (initial execution or waited replay) or 409 (conflict)
            for (const res of responses) {
                expect([201, 409]).toContain(res.status);
            }

            // Exactly ONE unique payment ID must have been created across all 5 requests
            const successfulPayments = responses
                .filter((r) => r.status === 201)
                .map((r) => r.body.id);

            expect(successfulPayments.length).toBeGreaterThanOrEqual(1);
            const uniqueIds = new Set(successfulPayments);
            expect(uniqueIds.size).toBe(1);

            const paymentId = successfulPayments[0];

            // Verify in Postgres: count of payments with this ID is exactly 1
            const dbCount = await prisma.payment.count({
                where: { id: paymentId },
            });
            expect(dbCount).toBe(1);

            // Verify downstream bank rail debited funds exactly once
            const keyRecord = await prisma.idempotencyKey.findFirst({
                where: { key },
            });
            expect(bankClient.getExecutionCount(keyRecord!.id)).toBe(1);
        });
    });

    describe('5. Downstream Lost Acknowledgement Recovery', () => {
        it('should safely recover when downstream provider packet drops after debiting', async () => {
            const key = randomUUID();
            const payload = {
                amount: 2500000,
                currency: 'NGN',
                recipientId: 'rec_emeka_789',
                description: 'Lost acknowledgement recovery test',
            };

            // Enable simulation: bank will debit money, but network connection drops
            bankClient.setSimulateLostAck(true);

            // First call fails with 504 Gateway Timeout from the dropped ack packet
            await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send(payload)
                .expect(504);

            // Client retries with the exact same Idempotency-Key
            const resRetry = await request(app.getHttpServer())
                .post('/payments')
                .set(authHeaders)
                .set('Idempotency-Key', key)
                .send(payload)
                .expect(201);

            expect(resRetry.body).toHaveProperty('id');

            // Verify downstream bank rail was called with the SAME key and debited funds only ONCE
            const keyRecord = await prisma.idempotencyKey.findFirst({
                where: { key },
            });
            expect(bankClient.getExecutionCount(keyRecord!.id)).toBe(1);
        });
    });
});
