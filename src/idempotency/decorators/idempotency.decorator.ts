import { createParamDecorator, ExecutionContext, SetMetadata } from "@nestjs/common";
import { IdempotentOptions } from "../idempotency.types";
import { IDEMPOTENT_KEY } from "../idempotency.constant";

export const Idempotent = (
    options: IdempotentOptions = {},
) => SetMetadata(IDEMPOTENT_KEY, {
    ttlSeconds: options.ttlSeconds,
    waitForCompletion: options.waitForCompletion ?? true,
    waitTimeoutMs: options.waitTimeoutMs ?? 2000,
});

/**
 * Parameter decorator that extracts the active Idempotency record ID from the request.
 * Enables the handler/service to complete the idempotency record inside the exact same
 * database transaction that executes the business logic (e.g. money transfer).
 */
export const IdempotencyRecordId = createParamDecorator(
    (data: unknown, ctx: ExecutionContext): string | undefined => {
        const request = ctx.switchToHttp().getRequest();
        return request.idempotencyRecordId;
    },
);