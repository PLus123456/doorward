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

/** 构造用户主动取消「再验证一次」时的内部错误对象 */
export function createReauthCancelledError(): ApiClientError {
  return new ApiClientError(403, {
    error: 'reauth_cancelled',
    message: '已取消身份验证。',
  });
}

/** 判断异常是否为用户主动取消「再验证一次」弹窗 */
export function isReauthCancelledError(err: unknown): boolean {
  return isApiError(err) && err.error === 'reauth_cancelled';
}

let csrfToken: string | null = null;
let sessionVersion = 0;

/** 设置当前会话的 CSRF token */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

/** 获取当前保存的 CSRF token */
export function getCsrfToken(): string | null {
  return csrfToken;
}

export function clearLocalApiSession(): void {
  sessionVersion += 1;
  csrfToken = null;
}

export function getSessionVersion(): number {
  return sessionVersion;
}

export function assertCurrentSession(version: number): void {
  if (version !== sessionVersion) throw new DOMException('会话已变化', 'AbortError');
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

type ReauthHandler = () => Promise<boolean>;

let reauthHandler: ReauthHandler | null = null;
let pendingReauth: Promise<boolean> | null = null;
let cancelReauthHook: (() => void) | null = null;

/** 注册全局「再验证一次」弹窗处理器（由 shell/ReauthDialog 挂载时注册） */
export function setReauthHandler(
  handler: ReauthHandler | null,
  onCancel?: (() => void) | null,
): void {
  reauthHandler = handler;
  cancelReauthHook = onCancel ?? null;
}

/** 主动取消正在显示的「再验证一次」弹窗（例如登录过期或退出登录时） */
export function cancelPendingReauth(): void {
  cancelReauthHook?.();
}

/** 触发全局「再验证一次」弹窗；并发请求合并为同一次弹窗结果 */
export function requestReauth(): Promise<boolean> {
  if (!reauthHandler) {
    return Promise.resolve(false);
  }
  if (!pendingReauth) {
    const wrapped = reauthHandler().finally(() => {
      if (pendingReauth === wrapped) {
        pendingReauth = null;
      }
    });
    pendingReauth = wrapped;
  }
  return pendingReauth;
}

export interface ApiFetchOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  skipCsrf?: boolean;
  skipAuthRedirect?: boolean;
  skipReauth?: boolean;
  requireLogoutConfirmation?: boolean;
}

function isJsonResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0];
  return contentType?.trim().toLowerCase() === 'application/json';
}

/** 只接受原退出接口的明确确认。 */
async function confirmsLogout(response: Response): Promise<boolean> {
  if (response.redirected) return false;
  if (response.status === 204) return true;
  if (response.status !== 401 || !isJsonResponse(response)) return false;

  try {
    const error = (await response.json()) as Partial<ApiError> | null;
    return error?.error === 'unauthenticated';
  } catch {
    return false;
  }
}

/** 统一封装的 JSON 请求方法，自动附带凭据、CSRF 请求头并处理非 2xx 错误 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { signal } = options;
  signal?.throwIfAborted();
  const requestSessionVersion = getSessionVersion();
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
      ...(options.requireLogoutConfirmation ? { redirect: 'error' as const } : {}),
      headers,
      body: payload,
      signal,
    });
  } catch {
    signal?.throwIfAborted();
    throw new ApiClientError(0, {
      error: 'network',
      message: '无法连接服务器，请检查网络',
    });
  }
  signal?.throwIfAborted();

  if (options.requireLogoutConfirmation) {
    const confirmed = await confirmsLogout(res);
    signal?.throwIfAborted();
    if (confirmed) return undefined as T;
    throw new ApiClientError(res.status, {
      error: 'unexpected_response',
      message: '服务器返回了意外的响应',
    });
  }

  if (!res.ok) {
    let parsed: Partial<ApiError> | null = null;
    try {
      parsed = (await res.json()) as Partial<ApiError>;
    } catch {
      parsed = null;
    }
    signal?.throwIfAborted();
    assertCurrentSession(requestSessionVersion);

    const explicitCode = typeof parsed?.error === 'string' && parsed.error
      ? parsed.error
      : undefined;
    const errorCode =
      res.status === 401 && (!isJsonResponse(res) || !explicitCode)
        ? 'unexpected_response'
        : explicitCode ?? 'internal';
    const message =
      typeof parsed?.message === 'string' && parsed.message
        ? parsed.message
        : '无法连接服务器，操作未完成，请重试';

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
    } else if (
      res.status === 403 &&
      errorCode === 'reauth_required' &&
      !options.skipReauth &&
      reauthHandler
    ) {
      const verified = await requestReauth();
      signal?.throwIfAborted();
      assertCurrentSession(requestSessionVersion);
      if (verified) {
        return apiFetch<T>(path, { ...options, skipReauth: true });
      }
      throw createReauthCancelledError();
    }

    throw clientErr;
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const data = (await res.json()) as T;
  signal?.throwIfAborted();
  return data;
}
