import {
    BadRequestException,
    CallHandler,
    ConflictException,
    ExecutionContext,
    HttpException,
    Injectable,
    Logger,
    NestInterceptor,
    UnprocessableEntityException,
} from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { catchError, tap } from 'rxjs/operators';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';

import { IdempotencyService } from '../idempotency.service';
import { IdempotencyBeginStatus, IdempotentOptions } from '../idempotency.types';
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

        // ── 3. Build scope and request hash ──
        const userId = (request as any).user?.id ?? 'anonymous';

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

            case IdempotencyBeginStatus.PROCESSING:
                throw new ConflictException(
                    'A request with this Idempotency-Key is currently being processed. Please retry later.',
                );

            case IdempotencyBeginStatus.NEW:
            case IdempotencyBeginStatus.EXPIRED:
                return this.executeAndCapture(
                    next,
                    result.recordId!,
                    response,
                );

            default:
                // Exhaustive check — should never reach here
                throw new Error(
                    `Unexpected idempotency status: ${result.status}`,
                );
        }
    }

    /**
     * Executes the actual handler and captures the response for idempotency storage.
     * On success → marks record as COMPLETED with cached response.
     * On error → marks record as FAILED so the key can be retried.
     */
    private executeAndCapture(
        next: CallHandler,
        recordId: string,
        response: Response,
    ): Observable<any> {
        return next.handle().pipe(
            tap(async (responseBody) => {
                try {
                    await this.idempotencyService.completeIdempotency(recordId, {
                        responseStatus: response.statusCode,
                        responseBody,
                        responseHeaders: this.extractResponseHeaders(response),
                    });
                } catch (error) {
                    // Don't fail the request if we can't store the idempotency record.
                    // The response was already sent/committed.
                    this.logger.error(
                        `Failed to store idempotency completion for record=${recordId}`,
                        error,
                    );
                }
            }),
            catchError(async (error) => {
                await this.idempotencyService.failIdempotency(recordId);

                // Re-throw the original error so NestJS exception filters handle it normally
                return throwError(() => error);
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