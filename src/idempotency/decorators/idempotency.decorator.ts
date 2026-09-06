import { SetMetadata } from "@nestjs/common";
import { IdempotentOptions } from "../idempotency.types";
import { IDEMPOTENT_KEY } from "../idempotency.constant";


export const Idempotent = (
    options: IdempotentOptions = {},
) => SetMetadata(IDEMPOTENT_KEY, {
    ttlSeconds: options.ttlSeconds ?? 86400,
    waitForCompletion: options.waitForCompletion ?? true,
    waitTimeoutMs: options.waitTimeoutMs ?? 2000,
});