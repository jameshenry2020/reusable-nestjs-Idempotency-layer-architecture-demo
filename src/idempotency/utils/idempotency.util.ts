import { createHash } from 'crypto';

/**
 * Recursively sorts object keys so that field order never changes the hash.
 * Arrays keep their order (order is meaningful in arrays).
 */
function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }

    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, nested]) => [key, canonicalize(nested)]),
        );
    }

    return value;
}

/**
 * Produces a deterministic SHA-256 hash of the request identity.
 * Used to detect when the same idempotency key is reused with a different payload.
 *
 * The FULL canonical body is hashed (no truncation): truncating would let two
 * different large payloads collide and be wrongly replayed. Body size is limited
 * at the HTTP layer instead.
 */
export function hashRequest(input: {
    method: string;
    path: string;
    userId?: string;
    body: unknown;
}): string {
    const normalized = JSON.stringify(
        canonicalize({
            method: input.method,
            path: input.path,
            userId: input.userId ?? null,
            body: input.body ?? null,
        }),
    );

    return createHash('sha256').update(normalized).digest('hex');
}