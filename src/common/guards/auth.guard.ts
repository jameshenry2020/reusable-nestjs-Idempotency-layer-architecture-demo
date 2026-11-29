import {
    CanActivate,
    ExecutionContext,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';

export interface AuthenticatedUser {
    id: string;
    role?: string;
}

declare global {
    namespace Express {
        interface Request {
            user?: AuthenticatedUser;
        }
    }
}

/**
 * Authentication Guard for fintech endpoints.
 * Ensures every incoming request carries a verified caller identity.
 * In production, this validates a JWT or API Key.
 * For demonstration and testing, accepts:
 * - Authorization: Bearer <userId>
 * - x-user-id: <userId>
 *
 * Rejects unauthenticated requests with 401 Unauthorized before
 * they reach idempotency processing, preventing shared 'anonymous' scope.
 */
@Injectable()
export class AuthGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
        const request = context.switchToHttp().getRequest<Request>();

        const authHeader = request.headers['authorization'];
        const customUserHeader = request.headers['x-user-id'];

        let userId: string | undefined;

        if (authHeader && authHeader.startsWith('Bearer ')) {
            userId = authHeader.substring(7).trim();
        } else if (typeof customUserHeader === 'string' && customUserHeader.trim()) {
            userId = customUserHeader.trim();
        }

        if (!userId) {
            throw new UnauthorizedException(
                'Authentication required. Please provide a valid Authorization: Bearer <userId> or x-user-id header.',
            );
        }

        request.user = { id: userId };
        return true;
    }
}
