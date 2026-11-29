import { GatewayTimeoutException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';

export interface BankTransferRequest {
    amount: number;
    currency: string;
    recipientId: string;
    description?: string;
}

export interface BankTransferResponse {
    reference: string;
    status: 'SUCCESS' | 'PENDING' | 'FAILED';
    providerFee: number;
    processedAt: Date;
}

export interface BankTransferOptions {
    /**
     * Stable downstream idempotency key propagated from our internal
     * IdempotencyKey record ID. Survives crashes and retries.
     */
    idempotencyKey: string;
}

export abstract class BankClient {
    abstract transfer(
        request: BankTransferRequest,
        options: BankTransferOptions,
    ): Promise<BankTransferResponse>;

    abstract setSimulateLostAck(enabled: boolean): void;
    abstract getExecutionCount(idempotencyKey: string): number;
}

/**
 * Simulated downstream payment rail (e.g. Bank API, Card Processor, or Interswitch/Stripe).
 * Demonstrates:
 * 1. Safe downstream idempotency key deduplication.
 * 2. Recovery when acknowledgement packets are lost in transit.
 */
@Injectable()
export class MockBankClient implements BankClient {
    private readonly logger = new Logger(MockBankClient.name);

    /** In-memory provider ledger tracking executed transfers by downstream idempotency key */
    private readonly ledger = new Map<string, BankTransferResponse>();

    /** Tracks total times money was actually deducted per idempotency key */
    private readonly executionCounts = new Map<string, number>();

    /** Flag to simulate dropped acknowledgement packet after money has been debited */
    private simulateLostAck = false;

    setSimulateLostAck(enabled: boolean): void {
        this.simulateLostAck = enabled;
    }

    getExecutionCount(idempotencyKey: string): number {
        return this.executionCounts.get(idempotencyKey) ?? 0;
    }

    async transfer(
        request: BankTransferRequest,
        options: BankTransferOptions,
    ): Promise<BankTransferResponse> {
        this.logger.log(
            `Downstream bank transfer request received: key=${options.idempotencyKey} amount=${request.amount} ${request.currency}`,
        );

        // Simulate network latency to downstream banking rail
        await new Promise((resolve) => setTimeout(resolve, 150));

        // ── 1. Downstream Idempotency Check ──
        const existing = this.ledger.get(options.idempotencyKey);
        if (existing) {
            this.logger.warn(
                `Downstream bank detected duplicate key=${options.idempotencyKey}. Replaying existing transfer reference=${existing.reference} without deducting money again!`,
            );
            return existing;
        }

        // ── 2. First-time execution: debit funds at bank ──
        const response: BankTransferResponse = {
            reference: `BNK-${randomUUID().slice(0, 8).toUpperCase()}`,
            status: 'SUCCESS',
            providerFee: Math.round(request.amount * 0.005), // 0.5% fee
            processedAt: new Date(),
        };

        this.ledger.set(options.idempotencyKey, response);
        const count = this.getExecutionCount(options.idempotencyKey);
        this.executionCounts.set(options.idempotencyKey, count + 1);

        this.logger.log(
            `Downstream bank funds debited: key=${options.idempotencyKey} reference=${response.reference}`,
        );

        // ── 3. Simulate "Lost Acknowledgement" failure mode ──
        // Money moved at bank, but network drops before our server receives the response!
        if (this.simulateLostAck) {
            this.logger.error(
                `SIMULATION: Downstream network timeout after debit for key=${options.idempotencyKey}. Ack lost!`,
            );
            // Disable flag after triggering once so retry succeeds
            this.simulateLostAck = false;
            throw new GatewayTimeoutException(
                'Downstream bank timeout: network packet dropped before acknowledgement',
            );
        }

        return response;
    }
}
