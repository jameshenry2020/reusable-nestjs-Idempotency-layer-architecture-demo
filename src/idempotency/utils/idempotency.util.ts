import { createHash } from 'crypto';

const MAX_BODY_SIZE = 2000; // bytes
const BODY_TRUNCATE_MARKER = '...[TRUNCATED]';

/**
 * Produces a deterministic SHA-256 hash of the request identity.
 * Used to detect when the same idempotency key is reused with a different payload.
 */
export function hashRequest(input: {
    method: string;
    path: string;
    userId?: string;
    body: unknown;
}): string {
    const body = input.body ?? null;

    let bodyForHash: unknown = body;

    if (typeof body === 'string') {
        if (body.length > MAX_BODY_SIZE) {
            bodyForHash = body.slice(0, MAX_BODY_SIZE) + BODY_TRUNCATE_MARKER;
        }
    } else if (typeof body === 'object' && body !== null) {
        const json = JSON.stringify(body);
        if (json.length > MAX_BODY_SIZE) {
            // Hash the raw truncated string directly — do NOT parse it back.
            // Truncating JSON mid-way produces invalid JSON that would crash JSON.parse().
            bodyForHash = json.slice(0, MAX_BODY_SIZE) + BODY_TRUNCATE_MARKER;
        }
    }

    const normalized = JSON.stringify({
        method: input.method,
        path: input.path,
        userId: input.userId ?? null,
        body: bodyForHash,
    });

    return createHash('sha256')
        .update(normalized)
        .digest('hex');
}