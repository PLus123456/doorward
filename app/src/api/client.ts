import type { ApiError } from '@contract';

/** 接口请求错误，携带 HTTP 状态码与服务端返回的中文错误说明 */
export class ApiClientError extends Error implements ApiError {
  readonly status: number;
  readonly error: string;
  override readonly message: string;
  readonly retryAfterSec?: number;
  readonly fields?: Record<string, string>;

  constructor(status: number, body: ApiError) {
    super(body.message);
    this.name = 'ApiClientError';
    this.status = status;
    this.error = body.error;
    this.message = body.message;
    this.retryAfterSec = body.retryAfterSec;
    this.fields = body.fields;
  }
}

/** 判断一个异常是否为 ApiClientError */
export function isApiError(err: unknown): err is ApiClientError {
  return err instanceof ApiClientError;
}

let csrfToken: string | null = null;

/** 设置当前会话的 CSRF token */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

/** 获取当前保存的 CSRF token */
export function getCsrfToken(): string | null {
  return csrfToken;
}

export interface AuthHandlers {
  onUnauthorized?: () => void;
  onSetupRequired?: () => void;
}

let authHandlers: AuthHandlers = {};

/** 注册全局未登录与首次设置拦截钩子 */
export function setAuthHandlers(handlers: AuthHandlers): void {
  authHandlers = handlers;
}

/** 触发未登录通知（清理 CSRF token 并调用路由钩子） */
export function notifyUnauthorized(): void {
  csrfToken = null;
  authHandlers.onUnauthorized?.();
}

/** 触发首次设置通知 */
export function notifySetupRequired(): void {
  authHandlers.onSetupRequired?.();
}

export interface ApiFetchOptions {
  method?: string;
  body?: unknown;
  skipCsrf?: boolean;
  skipAuthRedirect?: boolean;
}

/** 统一封装的 JSON 请求方法，自动附带凭据、CSRF 请求头并处理非 2xx 错误 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};

  let payload: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }

  if (method !== 'GET' && !options.skipCsrf && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: payload,
    });
  } catch {
    throw new ApiClientError(0, {
      error: 'network',
      message: '连不上服务器，请检查网络连接。',
    });
  }

  if (!res.ok) {
    let parsed: Partial<ApiError> | null = null;
    try {
      parsed = (await res.json()) as Partial<ApiError>;
    } catch {
      parsed = null;
    }

    const errorCode =
      typeof parsed?.error === 'string' && parsed.error
        ? parsed.error
        : res.status === 401
          ? 'unauthenticated'
          : 'internal';
    const message =
      typeof parsed?.message === 'string' && parsed.message
        ? parsed.message
        : '请求出错，请稍后再试。';

    const clientErr = new ApiClientError(res.status, {
      error: errorCode,
      message,
      retryAfterSec: typeof parsed?.retryAfterSec === 'number' ? parsed.retryAfterSec : undefined,
      fields: parsed?.fields && typeof parsed.fields === 'object' ? parsed.fields : undefined,
    });

    if (res.status === 401 && errorCode === 'unauthenticated' && !options.skipAuthRedirect) {
      notifyUnauthorized();
    } else if (
      res.status === 403 &&
      errorCode === 'setup_required' &&
      !options.skipAuthRedirect
    ) {
      notifySetupRequired();
    }

    throw clientErr;
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}
