export interface IdempotentOptions {
    /**
     * How long the idempotency record should live (in seconds).
     * @default 86400 (24 hours)
     */
    ttlSeconds?: number;

    /**
     * What happens when another request
     * with the same key is currently processing.
     */
    waitForCompletion?: boolean;

    /**
     * Maximum amount of time to wait (in milliseconds).
     * @default 2000
     */
    waitTimeoutMs?: number;
}

export enum IdempotencyBeginStatus {
    /** New idempotency record created — proceed with handler execution */
    NEW = 'NEW',
    /** Identical request already completed — replay cached response */
    COMPLETED = 'COMPLETED',
    /** Identical request is currently being processed by another worker */
    PROCESSING = 'PROCESSING',
    /** Same key reused with a different request payload */
    CONFLICT = 'CONFLICT',
    /** Record existed but has expired — treated as new */
    EXPIRED = 'EXPIRED',
}

export interface IdempotencyBeginResult {
    status: IdempotencyBeginStatus;

    /** The DB record ID — needed to mark completion/failure */
    recordId?: string;

    /** Cached response data — present when status is COMPLETED */
    response?: {
        status: number;
        headers?: Record<string, string>;
        body: unknown;
    };
}

export interface IdempotencyExecutionContext {
    scope: string;
    key: string;
    requestHash: string;
}