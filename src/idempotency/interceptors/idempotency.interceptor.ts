import {
    BadRequestException,
    CallHandler,
    ConflictException,
    ExecutionContext,
    HttpException,
    Injectable,
    Logger,
    NestInterceptor,
    UnauthorizedException,
    UnprocessableEntityException,
} from '@nestjs/common';
import { Observable, from, of, throwError } from 'rxjs';
import { catchError, finalize, mergeMap } from 'rxjs/operators';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';

import { IdempotencyService } from '../idempotency.service';
import { IdempotencyBeginResult, IdempotencyBeginStatus, IdempotentOptions } from '../idempotency.types';
import { IDEMPOTENT_KEY } from '../idempotency.constant';
import { hashRequest } from '../utils/idempotency.util';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
    private readonly logger = new Logger(IdempotencyInterceptor.name);

    constructor(
        private readonly reflector: Reflector,
        private readonly idempotencyService: IdempotencyService,
    ) {}

    async intercept(
        context: ExecutionContext,
        next: CallHandler<any>,
    ): Promise<Observable<any>> {
        // ── 1. Check if the endpoint is decorated with @Idempotent() ──
        const options = this.reflector.get<IdempotentOptions>(
            IDEMPOTENT_KEY,
            context.getHandler(),
        );

        if (!options) {
            return next.handle();
        }

        const request = context.switchToHttp().getRequest<Request>();
        const response = context.switchToHttp().getResponse<Response>();

        // ── 2. Extract and validate the idempotency key header ──
        const key = request.headers['idempotency-key'] as string | undefined;

        if (!key) {
            throw new BadRequestException(
                'Idempotency-Key header is required for this endpoint',
            );
        }

        // Validate key format: 8-255 characters, safe character set (e.g. UUIDv4 or standard client keys)
        const KEY_FORMAT_REGEX = /^[A-Za-z0-9_\-:.]{8,255}$/;
        if (!KEY_FORMAT_REGEX.test(key)) {
            throw new BadRequestException(
                'Idempotency-Key must be between 8 and 255 characters and contain only alphanumeric, hyphen, underscore, colon, or dot characters (e.g. UUIDv4)',
            );
        }

        // ── 3. Build scope and request hash ──
        // Ensure request is authenticated so idempotency scope is strictly isolated per tenant/user
        const userId = (request as any).user?.id;
        if (!userId) {
            throw new UnauthorizedException(
                'Authentication required: caller must be authenticated to use idempotent endpoints',
            );
        }

        const scope = this.buildScope(request, userId);

        const requestHash = hashRequest({
            method: request.method,
            path: request.route?.path ?? request.path,
            userId,
            body: request.body,
        });

        // ── 4. Start idempotency check ──
        const result = await this.idempotencyService.startIdempotency(
            {
                scope,
                key,
                requestHash,
                ttlSeconds: options.ttlSeconds,
            },
            userId,
        );

        // ── 5. Handle each status ──
        switch (result.status) {
            case IdempotencyBeginStatus.CONFLICT:
                throw new UnprocessableEntityException(
                    'This Idempotency-Key has already been used with a different request payload',
                );

            case IdempotencyBeginStatus.COMPLETED:
                this.logger.debug(`Replaying cached response for key=${key}`);
                return of(this.replayResponse(response, result.response!));

            case IdempotencyBeginStatus.PROCESSING: {
                if (!options.waitForCompletion) {
                    throw new ConflictException(
                        'A request with this Idempotency-Key is currently being processed. Please retry later.',
                    );
                }

                const waitResult = await this.idempotencyService.waitForResult(
                    scope,
                    key,
                    options.waitTimeoutMs ?? 2000,
                );

                if (waitResult) {
                    this.logger.debug(`Waited and resolved cached response for key=${key}`);
                    return of(this.replayResponse(response, waitResult));
                }

                // In-flight attempt failed while waiting. Attempt fresh claim.
                const retryResult = await this.idempotencyService.startIdempotency(
                    {
                        scope,
                        key,
                        requestHash,
                        ttlSeconds: options.ttlSeconds,
                    },
                    userId,
                );

                if (retryResult.status === IdempotencyBeginStatus.NEW) {
                    (request as any).idempotencyRecordId = retryResult.recordId;
                    return this.executeAndCapture(next, retryResult, response);
                }

                if (retryResult.status === IdempotencyBeginStatus.COMPLETED) {
                    return of(this.replayResponse(response, retryResult.response!));
                }

                throw new ConflictException(
                    'A request with this Idempotency-Key is currently being processed. Please retry later.',
                );
            }

            case IdempotencyBeginStatus.NEW:
                // Expose recordId on request so @IdempotencyRecordId() param decorator can access it
                (request as any).idempotencyRecordId = result.recordId;
                return this.executeAndCapture(
                    next,
                    result,
                    response,
                );

            default:
                // Exhaustive check — should never reach here
                throw new Error(
                    `Unexpected idempotency status: ${(result as any).status}`,
                );
        }
    }

    /**
     * Executes the actual handler.
     * Manages lease heartbeat during execution and guarantees lock release in finalize.
     * Completion is performed atomically inside the service's database transaction.
     * On unhandled error → settles failure: deterministic 4xx errors are cached for replay,
     * while 5xx/unexpected errors mark the record as FAILED so retries can execute fresh.
     */
    private executeAndCapture(
        next: CallHandler,
        beginResult: IdempotencyBeginResult,
        response: Response,
    ): Observable<any> {
        const recordId = beginResult.recordId!;
        const stopHeartbeat = this.idempotencyService.startHeartbeat(
            beginResult.lockKey,
            beginResult.lockToken,
            recordId,
        );

        return next.handle().pipe(
            catchError((error) =>
                from(this.idempotencyService.settleFailure(recordId, error)).pipe(
                    // Re-throw the original error so NestJS exception filters handle it normally
                    mergeMap(() => throwError(() => error)),
                ),
            ),
            finalize(() => {
                stopHeartbeat();
                if (beginResult.lockKey && beginResult.lockToken) {
                    void this.idempotencyService.releaseLock(
                        beginResult.lockKey,
                        beginResult.lockToken,
                    );
                }
            }),
        );
    }

    /**
     * Builds a scope string that uniquely identifies the endpoint + user combination.
     * Format: "{METHOD}:{routePath}:{userId}"
     */
    private buildScope(request: Request, userId: string): string {
        const method = request.method.toUpperCase();
        const path = request.route?.path ?? request.path;
        return `${method}:${path}:${userId}`;
    }

    /**
     * Replays a previously cached response by restoring status code, headers, and body.
     */
    private replayResponse(
        response: Response,
        stored: {
            status: number;
            headers?: Record<string, string>;
            body: unknown;
        },
    ): unknown {
        if (stored.headers) {
            for (const [name, value] of Object.entries(stored.headers)) {
                response.setHeader(name, value);
            }
        }

        // Mark as replayed for observability
        response.setHeader('X-Idempotent-Replayed', 'true');
        response.status(stored.status);

        return stored.body;
    }

    /**
     * Extracts a subset of response headers worth caching for replay.
     * Excludes ephemeral/transport headers.
     */
    private extractResponseHeaders(
        response: Response,
    ): Record<string, string> | undefined {
        const headers: Record<string, string> = {};
        const worthCaching = [
            'content-type',
            'x-request-id',
            'x-correlation-id',
        ];

        for (const name of worthCaching) {
            const value = response.getHeader(name);
            if (value && typeof value === 'string') {
                headers[name] = value;
            }
        }

        return Object.keys(headers).length > 0 ? headers : undefined;
    }
}