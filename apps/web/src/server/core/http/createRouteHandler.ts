import { randomUUID } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { ZodError } from 'zod';
import { AuthError, authenticateRequest } from '../../auth';
import type { AuthenticatedUser } from '../../auth';
import type { AppContainer, AppControllers } from '../../bootstrap/appContainer';
import { getAppContainer } from '../../bootstrap/appContainer';
import { KnowledgeMapNotFoundError, KnowledgeMapValidationError } from '../../knowledgeMapService';
import { RateLimitError, checkRateLimit } from '../../rateLimit';
import { reserveHobbyAction, type BudgetDecision } from '../../hobbyBudget';
import { SessionNotFoundError } from '../../sessionRepository';
import { AppError } from '../errors/appError';
import type { Controller } from './controller';
import type { HttpResult } from './httpResult';

export type RouteAccess = 'public' | 'optional' | 'authenticated';

export interface RouteHandlerOptions {
  expensive?: boolean;
  rateLimit?: boolean;
  logRequest?: boolean;
}

interface NextRouteContext {
  params: Promise<Record<string, string>>;
}

export interface AppRouteHandler {
  (request: NextRequest): Promise<Response>;
  (request: NextRequest, routeContext: NextRouteContext): Promise<Response>;
}

export function createRouteHandler(
  access: RouteAccess,
  selectController: (controllers: AppControllers) => Controller,
  options: RouteHandlerOptions = {},
): AppRouteHandler {
  const handler = async (
    request: NextRequest,
    routeContext?: NextRouteContext,
  ): Promise<Response> => {
    const container = getAppContainer();
    const requestId = request.headers.get('x-request-id')?.trim() || randomUUID();
    const startedAt = Date.now();
    let user: AuthenticatedUser | undefined;
    let response: Response;
    let budget: BudgetDecision | null = null;
    let streaming = false;
    container.metrics.requestsTotal += 1;

    try {
      if (access === 'optional') {
        try {
          user = await authenticateRequest(request, container);
        } catch (error) {
          if (!(error instanceof AuthError)) throw error;
        }
      } else if (access !== 'public') {
        user = await authenticateRequest(request, container);
      }

      if (access === 'authenticated') assertSameOriginMutation(request);

      if ((options.rateLimit ?? access !== 'public') && user) {
        checkRateLimit({
          request,
          userId: user.id,
          windowMs: container.config.rateLimitWindowMs,
          max: container.config.rateLimitMax,
        });
      }

      if (options.expensive && user) {
        budget = await reserveHobbyAction(container.prisma, 'interactive');
      }
      if (budget && !budget.allowed) {
        const unavailable = budget.state === 'unavailable';
        response = jsonError(
          unavailable
            ? 'Usage check unavailable.'
            : 'Demo budget reached. Existing sessions remain available.',
          requestId,
          unavailable ? 503 : 429,
        );
        response.headers.set('Retry-After', unavailable ? '60' : '3600');
        response.headers.set('Cache-Control', 'no-store');
      } else {
        const result = await selectController(container.controllers)({
          request,
          params: routeContext ? await routeContext.params : {},
          requestId,
          user,
        });
        response = toResponse(result);
        streaming = result.kind === 'stream';
      }
    } catch (error) {
      response = await toErrorResponse(error, request, requestId, container, user?.id);
    }

    response.headers.set('x-request-id', requestId);
    if (budget) response.headers.set('x-hobby-budget', budget.state);
    container.metrics.responsesTotal += 1;
    if (options.logRequest ?? true) {
      const recording = safelyRecord(() =>
        container.logs.recordRequest({
          requestId,
          method: request.method,
          path: request.nextUrl.pathname,
          statusCode: response.status,
          durationMs: Date.now() - startedAt,
          userId: user?.id,
        }),
      );
      // A slow log sink must not delay the first bytes of a live response.
      if (!streaming) await recording;
    }
    return response;
  };
  return handler as AppRouteHandler;
}

function assertSameOriginMutation(request: NextRequest): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return;
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite === 'cross-site') {
    throw new AppError('FORBIDDEN', 'Cross-site mutations are not allowed.');
  }
  const origin = request.headers.get('origin');
  if (!origin) return;
  try {
    const target = request.nextUrl;
    const host = request.headers.get('host');
    let expected = target.origin;
    // NextURL normalizes 127.0.0.1 and [::1] to localhost. Browsers treat the
    // three names as distinct origins, so keep the exact local host and port.
    if (target.hostname === 'localhost' && host) {
      const port = target.port ? ':' + target.port : '';
      const local = ['localhost', '127.0.0.1', '[::1]'].find(
        (name) => name + port === host.toLowerCase(),
      );
      if (!local) throw new AppError('FORBIDDEN', 'The request origin is invalid.');
      expected = target.protocol + '//' + local + port;
    }
    if (new URL(origin).origin !== expected) {
      throw new AppError('FORBIDDEN', 'Cross-site mutations are not allowed.');
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('FORBIDDEN', 'The request origin is invalid.');
  }
}

function toResponse(result: HttpResult): NextResponse {
  let response: NextResponse;
  if (result.kind === 'json') {
    response = NextResponse.json(result.body, { status: result.status, headers: result.headers });
  } else if (result.kind === 'text' || result.kind === 'stream') {
    response = new NextResponse(result.body, { status: result.status, headers: result.headers });
  } else if (result.kind === 'redirect') {
    response = new NextResponse(null, {
      status: result.status,
      headers: { ...result.headers, location: result.location },
    });
  } else {
    response = new NextResponse(null, { status: result.status, headers: result.headers });
  }

  for (const cookie of result.cookies ?? []) response.cookies.set(cookie);
  return response;
}

async function toErrorResponse(
  error: unknown,
  request: NextRequest,
  requestId: string,
  container: AppContainer,
  userId?: string,
): Promise<Response> {
  if (error instanceof AuthError) return jsonError(error.message, requestId, 401);
  if (error instanceof RateLimitError) {
    const response = jsonError(error.message, requestId, 429);
    response.headers.set('Retry-After', String(error.retryAfterSeconds));
    return response;
  }
  const shared = container.controllerErrors;
  if (error instanceof ZodError || error instanceof shared.ZodError) {
    return NextResponse.json(
      {
        error: 'Invalid request',
        requestId,
        ...(container.config.nodeEnv === 'production' ? {} : { details: error.flatten() }),
      },
      { status: 400 },
    );
  }
  if (error instanceof AppError || error instanceof shared.AppError) {
    return NextResponse.json(
      {
        error: error.message,
        requestId,
        ...(container.config.nodeEnv === 'production' || !error.details
          ? {}
          : { details: error.details }),
      },
      { status: error.status },
    );
  }
  if (
    error instanceof SessionNotFoundError ||
    error instanceof shared.SessionNotFoundError ||
    error instanceof KnowledgeMapNotFoundError ||
    error instanceof shared.KnowledgeMapNotFoundError
  ) {
    return jsonError(error.message, requestId, 404);
  }
  if (
    error instanceof KnowledgeMapValidationError ||
    error instanceof shared.KnowledgeMapValidationError
  ) {
    return jsonError(error.message, requestId, 400);
  }

  console.error(
    JSON.stringify({
      level: 'error',
      requestId,
      path: request.nextUrl.pathname,
      method: request.method,
      message: error instanceof Error ? error.message : 'Unknown error',
    }),
  );
  await safelyRecord(() =>
    container.logs.recordError({
      requestId,
      method: request.method,
      path: request.nextUrl.pathname,
      message: error instanceof Error ? error.message : 'Unknown error',
      userId,
    }),
  );
  return jsonError('Unexpected server error', requestId, 500);
}

function jsonError(message: string, requestId: string, status: number): NextResponse {
  return NextResponse.json({ error: message, requestId }, { status });
}

async function safelyRecord(record: () => Promise<void>): Promise<void> {
  try {
    await record();
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Failed to persist application log',
        cause: error instanceof Error ? error.message : 'Unknown error',
      }),
    );
  }
}
