import type {
  ActiveSession,
  AmtAuditRecord,
  AmtEvent,
  AuditRecord,
  Device,
  DeviceDetail,
  DeviceInput,
  DeviceTestResult,
  Hardware,
  ISODate,
  LoginSession,
  LoginStep,
  Page,
  PowerAction,
  Role,
  SessionInfo,
  Settings,
  SystemInfo,
  TempPassword,
  TotpSetup,
  User,
  UserInput,
} from '@contract';
import { apiFetch, assertCurrentSession, getSessionVersion, setCsrfToken } from './client';
import { announceSessionChange } from './sessionChannel';

export interface AuditQuery {
  page?: number;
  pageSize?: number;
  user?: string;
  deviceId?: string;
  type?: string;
  since?: ISODate;
}

interface ReadOptions {
  signal?: AbortSignal;
}

interface SessionReadOptions extends ReadOptions {
  reconcile?: boolean;
}

interface DeviceLogQuery extends ReadOptions {
  page?: number;
  pageSize?: number;
}

export interface Api {
  login(input: { username: string; password: string }): Promise<LoginStep>;
  submitTotp(input: { code: string } | { recoveryCode: string }): Promise<{ next: 'done' }>;
  logout(): Promise<void>;
  getSession(options?: SessionReadOptions): Promise<SessionInfo>;
  touchSession(): Promise<void>;
  reauth(
    input: { password: string; code: string } | { password: string; recoveryCode: string },
  ): Promise<void>;
  changePassword(input: { current: string; next: string }): Promise<void>;
  setupTotp(): Promise<TotpSetup>;
  enableTotp(input: { code: string }): Promise<{ recoveryCodes: string[] }>;
  disableTotp(input: { password: string; code: string }): Promise<void>;
  listMySessions(): Promise<LoginSession[]>;
  revokeMySession(id: string): Promise<void>;
  listDevices(options?: ReadOptions): Promise<Device[]>;
  getDevice(id: string, options?: ReadOptions & { fresh?: boolean }): Promise<DeviceDetail>;
  createDevice(input: DeviceInput): Promise<Device>;
  updateDevice(id: string, input: Partial<DeviceInput>): Promise<Device>;
  deleteDevice(id: string): Promise<void>;
  testDevice(id: string, options?: ReadOptions): Promise<DeviceTestResult>;
  sendPower(id: string, action: PowerAction): Promise<{ accepted: true }>;
  getHardware(id: string, options?: ReadOptions): Promise<Hardware>;
  listAmtEvents(id: string, query?: DeviceLogQuery): Promise<Page<AmtEvent>>;
  listAmtAudit(id: string, query?: DeviceLogQuery): Promise<Page<AmtAuditRecord>>;
  listAudit(query?: AuditQuery): Promise<Page<AuditRecord>>;
  auditExportUrl(query?: Omit<AuditQuery, 'page' | 'pageSize'>): string;
  listActiveSessions(): Promise<ActiveSession[]>;
  killActiveSession(id: string): Promise<void>;
  listUsers(): Promise<User[]>;
  createUser(input: UserInput): Promise<{ user: User } & TempPassword>;
  updateUser(
    id: string,
    input: { displayName?: string; role?: Role; disabled?: boolean },
  ): Promise<User>;
  resetUserPassword(id: string): Promise<TempPassword>;
  resetUserTotp(id: string): Promise<void>;
  deleteUser(id: string): Promise<void>;
  getSettings(): Promise<Settings>;
  updateSettings(input: Partial<Settings>): Promise<Settings>;
  testWebhook(): Promise<{ ok: boolean; message: string }>;
  getSystem(): Promise<SystemInfo>;
}

/** 拼接查询参数，忽略 undefined 与空字符串 */
function buildQuery(params?: Record<string, string | number | undefined>): string {
  if (!params) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export const realApi: Api = {
  async login(input) {
    const step = await apiFetch<LoginStep>('/api/auth/login', {
      method: 'POST',
      body: input,
      skipCsrf: true,
      skipAuthRedirect: true,
    });
    // 密码通过后，服务端也会在要求两步验证时清除原会话 Cookie。
    if (step.next === 'done' || step.next === 'totp') announceSessionChange();
    return step;
  },

  async submitTotp(input) {
    const step = await apiFetch<{ next: 'done' }>('/api/auth/totp', {
      method: 'POST',
      body: input,
      skipCsrf: true,
      skipAuthRedirect: true,
    });
    if (step.next === 'done') announceSessionChange();
    return step;
  },

  async logout() {
    await apiFetch<void>('/api/auth/logout', {
      method: 'POST',
      requireLogoutConfirmation: true,
    });
    setCsrfToken(null);
    announceSessionChange();
  },

  async getSession(options) {
    const version = getSessionVersion();
    const res = await apiFetch<SessionInfo>('/api/session', {
      signal: options?.signal,
      skipAuthRedirect: options?.reconcile,
    });
    options?.signal?.throwIfAborted();
    assertCurrentSession(version);
    if (!options?.reconcile) setCsrfToken(res.csrfToken);
    return res;
  },

  touchSession() {
    return apiFetch<void>('/api/session/touch', {
      method: 'POST',
      skipReauth: true,
    });
  },

  reauth(input) {
    return apiFetch<void>('/api/account/reauth', {
      method: 'POST',
      body: input,
      skipReauth: true,
    });
  },

  async changePassword(input) {
    await apiFetch<void>('/api/account/password', {
      method: 'POST',
      body: input,
    });
    announceSessionChange();
  },

  setupTotp() {
    return apiFetch<TotpSetup>('/api/account/totp/setup', {
      method: 'POST',
    });
  },

  async enableTotp(input) {
    const result = await apiFetch<{ recoveryCodes: string[] }>('/api/account/totp/enable', {
      method: 'POST',
      body: input,
    });
    announceSessionChange();
    return result;
  },

  async disableTotp(input) {
    await apiFetch<void>('/api/account/totp/disable', {
      method: 'POST',
      body: input,
    });
    announceSessionChange();
  },

  listMySessions() {
    return apiFetch<LoginSession[]>('/api/account/sessions');
  },

  revokeMySession(id) {
    return apiFetch<void>(`/api/account/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  listDevices(options) {
    return apiFetch<Device[]>('/api/devices', options);
  },

  getDevice(id, opts) {
    const qs = opts?.fresh ? '?fresh=1' : '';
    return apiFetch<DeviceDetail>(`/api/devices/${encodeURIComponent(id)}${qs}`, { signal: opts?.signal });
  },

  createDevice(input) {
    return apiFetch<Device>('/api/devices', {
      method: 'POST',
      body: input,
    });
  },

  updateDevice(id, input) {
    return apiFetch<Device>(`/api/devices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },

  deleteDevice(id) {
    return apiFetch<void>(`/api/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  testDevice(id, options) {
    return apiFetch<DeviceTestResult>(`/api/devices/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      signal: options?.signal,
    });
  },

  sendPower(id, action) {
    return apiFetch<{ accepted: true }>(`/api/devices/${encodeURIComponent(id)}/power`, {
      method: 'POST',
      body: { action },
    });
  },

  getHardware(id, options) {
    return apiFetch<Hardware>(`/api/devices/${encodeURIComponent(id)}/hardware`, options);
  },

  listAmtEvents(id, query) {
    const qs = buildQuery({ page: query?.page, pageSize: query?.pageSize });
    return apiFetch<Page<AmtEvent>>(`/api/devices/${encodeURIComponent(id)}/events${qs}`, { signal: query?.signal });
  },

  listAmtAudit(id, query) {
    const qs = buildQuery({ page: query?.page, pageSize: query?.pageSize });
    return apiFetch<Page<AmtAuditRecord>>(`/api/devices/${encodeURIComponent(id)}/amt-audit${qs}`, { signal: query?.signal });
  },

  listAudit(query) {
    const qs = buildQuery(
      query
        ? {
            page: query.page,
            pageSize: query.pageSize,
            user: query.user,
            deviceId: query.deviceId,
            type: query.type,
            since: query.since,
          }
        : undefined,
    );
    return apiFetch<Page<AuditRecord>>(`/api/audit${qs}`);
  },

  auditExportUrl(query) {
    const qs = buildQuery(
      query
        ? {
            user: query.user,
            deviceId: query.deviceId,
            type: query.type,
            since: query.since,
          }
        : undefined,
    );
    return `/api/audit/export.csv${qs}`;
  },

  listActiveSessions() {
    return apiFetch<ActiveSession[]>('/api/active-sessions');
  },

  killActiveSession(id) {
    return apiFetch<void>(`/api/active-sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  listUsers() {
    return apiFetch<User[]>('/api/users');
  },

  createUser(input) {
    return apiFetch<{ user: User } & TempPassword>('/api/users', {
      method: 'POST',
      body: input,
    });
  },

  updateUser(id, input) {
    return apiFetch<User>(`/api/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },

  resetUserPassword(id) {
    return apiFetch<TempPassword>(`/api/users/${encodeURIComponent(id)}/reset-password`, {
      method: 'POST',
    });
  },

  resetUserTotp(id) {
    return apiFetch<void>(`/api/users/${encodeURIComponent(id)}/reset-totp`, {
      method: 'POST',
    });
  },

  deleteUser(id) {
    return apiFetch<void>(`/api/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getSettings() {
    return apiFetch<Settings>('/api/settings');
  },

  updateSettings(input) {
    return apiFetch<Settings>('/api/settings', {
      method: 'PATCH',
      body: input,
    });
  },

  testWebhook() {
    return apiFetch<{ ok: boolean; message: string }>('/api/settings/test-webhook', {
      method: 'POST',
    });
  },

  getSystem() {
    return apiFetch<SystemInfo>('/api/system');
  },
};

let currentApi: Api = realApi;

/** 获取当前生效的接口实现（正式环境为 realApi，开发 mock 模式由入口注入） */
export function getApi(): Api {
  return currentApi;
}

/** 注入自定义或 mock 接口实现 */
export function setApi(impl: Api): void {
  currentApi = impl;
}
