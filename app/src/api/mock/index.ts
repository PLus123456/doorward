import type {
  ActiveSession,
  AuditType,
  Device,
  DeviceDetail,
  DeviceInput,
  Me,
  Page,
  PowerAction,
  PowerState,
  Role,
  SessionInfo,
  Settings,
  User,
} from '@contract';
import {
  ApiClientError,
  createReauthCancelledError,
  isApiError,
  notifySetupRequired,
  notifyUnauthorized,
  requestReauth,
  setCsrfToken,
} from '../client';
import { setMockDesktopSize } from '../../sdk/mock';
import type { Api, AuditQuery } from '../index';
import {
  MOCK_QR_SVG,
  agoMin,
  createInitialActiveSessions,
  createInitialAuditRecords,
  createInitialDevices,
  createInitialLoginSessions,
  createInitialSettings,
  createInitialUsers,
  createMockAmtAudit,
  createMockAmtEvents,
  createMockHardware,
  createSystemInfo,
  type MockDeviceRecord,
  type MockUserRecord,
} from './data';

console.info('AMT_MOCK_BUILD');

declare global {
  interface Window {
    __amtMock?: {
      setIgnorePowerChange: (deviceId: string, ignore: boolean) => void;
      setFailGetDevice: (fail: boolean) => void;
      setAllowPowerOn: (deviceId: string, allow: boolean) => void;
      setRequireReauthOnce: (enabled: boolean) => void;
      setFailListUsers: (fail: boolean) => void;
      setFailListDevices: (fail: boolean) => void;
      getTouchSessionCount: () => number;
      resetTouchSessionCount: () => void;
      setDesktopSize: (width: number, height: number) => void;
      reset: () => void;
      loginAs: (username: string) => void;
    };
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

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

function toMe(u: MockUserRecord): Me {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    totpEnabled: u.totpEnabled,
    mustChangePassword: u.mustChangePassword,
    mustEnrollTotp: u.mustEnrollTotp,
  };
}

function toUser(u: MockUserRecord): User {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    disabled: u.disabled,
    totpEnabled: u.totpEnabled,
    lastLoginAt: u.lastLoginAt,
    createdAt: u.createdAt,
  };
}

function computeAvailablePowerActions(
  dev: MockDeviceRecord,
  role: Role,
): PowerAction[] {
  if (role === 'viewer' || dev.device.reachable === false) {
    return [];
  }
  const state = dev.device.power.state;
  if (state === 'on') {
    return [
      'reset',
      'off-soft',
      'off-hard',
      'cycle',
      'sleep',
      'hibernate',
      'reset-bios',
      'reset-pxe',
      'reset-ider-cd',
      'reset-ider-floppy',
    ];
  }
  if (state === 'off' || state === 'sleep' || state === 'hibernate') {
    return dev.disablePowerOn ? ['on-bios'] : ['on', 'on-bios'];
  }
  const unknownActions: PowerAction[] = ['on', 'reset', 'off-soft', 'off-hard', 'cycle'];
  return dev.disablePowerOn ? unknownActions.filter((a) => a !== 'on') : unknownActions;
}

function paginate<T>(items: T[], page = 1, pageSize = 15): Page<T> {
  const safePage = Math.max(1, page);
  const safeSize = Math.max(1, pageSize);
  const start = (safePage - 1) * safeSize;
  return {
    items: items.slice(start, start + safeSize),
    page: safePage,
    pageSize: safeSize,
    total: items.length,
  };
}

function genTempPassword(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = 'Tmp-';
  for (let i = 0; i < 8; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function createMockState() {
  let devices = createInitialDevices();
  let activeSessions = createInitialActiveSessions();
  let users = createInitialUsers();
  let loginSessions = createInitialLoginSessions();
  let settings: Settings = createInitialSettings();
  let auditRecords = createInitialAuditRecords();
  const amtEvents = createMockAmtEvents();
  const amtAudit = createMockAmtAudit();
  const systemInfo = createSystemInfo();

  let currentUser: MockUserRecord | null = null;
  let pendingUser: MockUserRecord | null = null;
  let failCount = 0;
  let lockedUntil = 0;
  let nextDeviceSeq = 100;
  let nextUserSeq = 100;
  let nextAuditSeq = 100;
  let failGetDevice = false;
  let failGetDeviceOnceArmed = false;
  let failGetDeviceOnceServedInitial = false;
  let failListUsers = false;
  let failListDevices = false;
  let requireReauthOnce = false;
  let touchSessionCount = 0;
  const powerTimers = new Map<string, ReturnType<typeof setTimeout>[]>();

  function getUrlParam(name: string): string | null {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get(name);
  }

  function clearPowerTimers(deviceId: string): void {
    const list = powerTimers.get(deviceId);
    if (list) {
      for (const t of list) clearTimeout(t);
      powerTimers.delete(deviceId);
    }
  }

  function addAudit(entry: {
    user: string | null;
    type: AuditType;
    deviceId?: string | null;
    deviceName?: string | null;
    summary: string;
    ok: boolean;
    details?: Record<string, unknown>;
  }): void {
    nextAuditSeq += 1;
    auditRecords.unshift({
      id: `aud-${nextAuditSeq}`,
      time: nowIso(),
      user: entry.user,
      ip: '198.51.100.50',
      type: entry.type,
      deviceId: entry.deviceId ?? null,
      deviceName: entry.deviceName ?? null,
      summary: entry.summary,
      ok: entry.ok,
      details: entry.details ?? {},
    });
  }

  function ensureUserForLogin(username: string): MockUserRecord {
    const existing = users.find((u) => u.username === username);
    if (existing) return existing;

    if (username === 'newbie') {
      const newbie: MockUserRecord = {
        id: 'usr-newbie',
        username: 'newbie',
        displayName: '新成员',
        role: 'operator',
        disabled: false,
        totpEnabled: false,
        lastLoginAt: null,
        createdAt: nowIso(),
        password: 'mock',
        mustChangePassword: true,
        mustEnrollTotp: true,
      };
      users.push(newbie);
      return newbie;
    }

    nextUserSeq += 1;
    const temp: MockUserRecord = {
      id: `usr-${nextUserSeq}`,
      username,
      displayName: username,
      role: 'operator',
      disabled: false,
      totpEnabled: false,
      lastLoginAt: null,
      createdAt: nowIso(),
      password: 'mock',
      mustChangePassword: false,
      mustEnrollTotp: settings.requireTotp,
    };
    users.push(temp);
    return temp;
  }

  function applyInitialUrlUser(): void {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    const preset = sp.get('mockUser');
    if (preset) {
      const u = ensureUserForLogin(preset);
      u.lastLoginAt = nowIso();
      currentUser = u;
      setCsrfToken('mock-csrf-token');
    }
    if (sp.get('mockReauth') === '1') {
      requireReauthOnce = true;
    }
    if (sp.get('mockFailGetDevice') === 'once') {
      failGetDeviceOnceArmed = true;
    }
    const noPowerOn = sp.get('mockNoPowerOn');
    if (noPowerOn) {
      const rec = devices.find((d) => d.device.id === noPowerOn);
      if (rec) rec.disablePowerOn = true;
    }
    // ?mockHttps=1：模拟部署在 HTTPS 上（不显示明文提示条），用于截图
    if (sp.get('mockHttps') === '1') {
      systemInfo.https = true;
    }
  }

  applyInitialUrlUser();

  function requireAuth(): MockUserRecord {
    if (!currentUser) {
      notifyUnauthorized();
      throw new ApiClientError(401, {
        error: 'unauthenticated',
        message: '没登录或登录过期。',
      });
    }
    return currentUser;
  }

  function requireReady(): MockUserRecord {
    const u = requireAuth();
    if (u.mustChangePassword || u.mustEnrollTotp) {
      notifySetupRequired();
      throw new ApiClientError(403, {
        error: 'setup_required',
        message: '请先完成密码修改和两步验证设置。',
      });
    }
    return u;
  }

  function requireAdmin(): MockUserRecord {
    const u = requireReady();
    if (u.role !== 'admin') {
      throw new ApiClientError(403, {
        error: 'forbidden',
        message: '你的账号没有这个权限。',
      });
    }
    return u;
  }

  function requireOperatorPlus(): MockUserRecord {
    const u = requireReady();
    if (u.role === 'viewer') {
      throw new ApiClientError(403, {
        error: 'forbidden',
        message: '你的账号没有这个权限。',
      });
    }
    return u;
  }

  function toDevice(rec: MockDeviceRecord, viewer?: MockUserRecord): Device {
    return {
      ...rec.device,
      power: { ...rec.device.power },
      activeSessions: activeSessions
        .filter((s) => s.deviceId === rec.device.id)
        .map((s) => ({
          ...s,
          ip:
            !viewer || viewer.role === 'admin' || s.user === viewer.username
              ? s.ip
              : '',
        })),
    };
  }

  function toDeviceDetail(rec: MockDeviceRecord, viewer: MockUserRecord): DeviceDetail {
    return {
      ...toDevice(rec, viewer),
      availablePowerActions: computeAvailablePowerActions(rec, viewer.role),
      overview: rec.overview
        ? {
            ...rec.overview,
            features: { ...rec.overview.features },
            network: rec.overview.network.map((n) => ({ ...n })),
          }
        : null,
      overviewError: rec.overviewError,
    };
  }

  async function withMockReauth<T>(fn: () => Promise<T> | T): Promise<T> {
    if (requireReauthOnce) {
      const verified = await requestReauth();
      if (!verified) {
        throw createReauthCancelledError();
      }
      requireReauthOnce = false;
    }
    try {
      return await fn();
    } catch (err) {
      if (isApiError(err) && err.status === 403 && err.error === 'reauth_required') {
        const verified = await requestReauth();
        if (verified) {
          return await fn();
        }
        throw createReauthCancelledError();
      }
      throw err;
    }
  }

  function resetAll(): void {
    for (const id of powerTimers.keys()) clearPowerTimers(id);
    devices = createInitialDevices();
    activeSessions = createInitialActiveSessions();
    users = createInitialUsers();
    loginSessions = createInitialLoginSessions();
    settings = createInitialSettings();
    auditRecords = createInitialAuditRecords();
    currentUser = null;
    pendingUser = null;
    failCount = 0;
    lockedUntil = 0;
    failGetDevice = false;
    failGetDeviceOnceArmed = false;
    failGetDeviceOnceServedInitial = false;
    failListUsers = false;
    failListDevices = false;
    requireReauthOnce = false;
    touchSessionCount = 0;
    setMockDesktopSize(1280, 720);
    setCsrfToken(null);
  }

  if (typeof window !== 'undefined') {
    window.__amtMock = {
      setIgnorePowerChange(deviceId: string, ignore: boolean) {
        const rec = devices.find((d) => d.device.id === deviceId);
        if (rec) rec.ignorePowerChange = ignore;
      },
      setFailGetDevice(fail: boolean) {
        failGetDevice = fail;
      },
      setAllowPowerOn(deviceId: string, allow: boolean) {
        const rec = devices.find((d) => d.device.id === deviceId);
        if (rec) rec.disablePowerOn = !allow;
      },
      setRequireReauthOnce(enabled: boolean) {
        requireReauthOnce = enabled;
      },
      setFailListUsers(fail: boolean) {
        failListUsers = fail;
      },
      setFailListDevices(fail: boolean) {
        failListDevices = fail;
      },
      getTouchSessionCount() {
        return touchSessionCount;
      },
      resetTouchSessionCount() {
        touchSessionCount = 0;
      },
      setDesktopSize(width: number, height: number) {
        setMockDesktopSize(width, height);
      },
      reset: resetAll,
      loginAs(username: string) {
        const u = ensureUserForLogin(username);
        u.lastLoginAt = nowIso();
        currentUser = u;
        pendingUser = null;
        setCsrfToken('mock-csrf-token');
      },
    };
  }

  const api: Api = {
    async login(input) {
      const username = input.username.trim();
      const now = Date.now();

      if (username === 'locked') {
        throw new ApiClientError(429, {
          error: 'locked',
          message: '输错太多次，请稍后再试。',
          retryAfterSec: 15,
        });
      }

      if (username === 'ratelimit') {
        throw new ApiClientError(429, {
          error: 'rate_limited',
          message: '请求太频繁，请稍后再试。',
          retryAfterSec: 15,
        });
      }

      if (lockedUntil > now) {
        const remain = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
        throw new ApiClientError(429, {
          error: 'locked',
          message: '输错太多次，请稍后再试。',
          retryAfterSec: remain,
        });
      }

      const target = users.find((u) => u.username === username);
      const expectedPassword = target ? target.password : 'mock';

      if (!username || input.password !== expectedPassword) {
        failCount += 1;
        addAudit({
          user: null,
          type: 'login.fail',
          summary: `尝试登录 ${username || '未知用户'} 失败：密码不对`,
          ok: false,
          details: { username, reason: 'bad_credentials' },
        });
        if (failCount >= settings.maxLoginFailures) {
          lockedUntil = now + 15 * 1000;
          failCount = 0;
          addAudit({
            user: null,
            type: 'login.locked',
            summary: '连续输错次数过多，登录已暂时锁定',
            ok: false,
            details: { username },
          });
          throw new ApiClientError(429, {
            error: 'locked',
            message: '输错太多次，请稍后再试。',
            retryAfterSec: 15,
          });
        }
        throw new ApiClientError(401, {
          error: 'bad_credentials',
          message: '用户名或密码不对。',
        });
      }

      if (target?.disabled) {
        throw new ApiClientError(401, {
          error: 'bad_credentials',
          message: '这个账号已停用。',
        });
      }

      failCount = 0;
      const user = ensureUserForLogin(username);
      if (user.totpEnabled) {
        pendingUser = user;
        return { next: 'totp' };
      }

      user.lastLoginAt = nowIso();
      currentUser = user;
      pendingUser = null;
      setCsrfToken('mock-csrf-token');
      addAudit({
        user: user.username,
        type: 'login.ok',
        summary: `${user.username} 登录成功`,
        ok: true,
        details: { method: 'password' },
      });
      return { next: 'done' };
    },

    async submitTotp(input) {
      if (!pendingUser) {
        throw new ApiClientError(401, {
          error: 'unauthenticated',
          message: '请先输入用户名和密码。',
        });
      }

      if ('code' in input) {
        const code = input.code.trim();
        if (code === '000000' || !/^\d{6}$/.test(code)) {
          throw new ApiClientError(401, {
            error: 'bad_code',
            message: '验证码不对。',
          });
        }
      } else {
        const rc = input.recoveryCode.trim().toUpperCase();
        if (!rc || rc === 'BAD') {
          throw new ApiClientError(401, {
            error: 'bad_code',
            message: '恢复码不对。',
          });
        }
      }

      pendingUser.lastLoginAt = nowIso();
      currentUser = pendingUser;
      pendingUser = null;
      setCsrfToken('mock-csrf-token');
      addAudit({
        user: currentUser.username,
        type: 'login.ok',
        summary: `${currentUser.username} 登录成功（已过两步验证）`,
        ok: true,
        details: { method: 'code' in input ? 'totp' : 'recovery' },
      });
      return { next: 'done' };
    },

    async logout() {
      if (currentUser) {
        addAudit({
          user: currentUser.username,
          type: 'logout',
          summary: `${currentUser.username} 退出了登录`,
          ok: true,
        });
      }
      currentUser = null;
      pendingUser = null;
      setCsrfToken(null);
    },

    async getSession(): Promise<SessionInfo> {
      const u = requireAuth();
      setCsrfToken('mock-csrf-token');
      return {
        user: toMe(u),
        csrfToken: 'mock-csrf-token',
        idleTimeoutSec: settings.idleTimeoutMin * 60,
        expiresAt: new Date(Date.now() + settings.maxSessionHours * 3600 * 1000).toISOString(),
        server: {
          version: systemInfo.version,
          https: systemInfo.https,
        },
      };
    },

    async touchSession(): Promise<void> {
      requireAuth();
      touchSessionCount += 1;
    },

    async reauth(input): Promise<void> {
      const u = requireAuth();
      const now = Date.now();
      if (lockedUntil > now) {
        const remain = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
        throw new ApiClientError(429, {
          error: 'locked',
          message: '输错太多次，请稍后再试。',
          retryAfterSec: remain,
        });
      }

      if (input.password !== u.password) {
        failCount += 1;
        if (failCount >= settings.maxLoginFailures) {
          lockedUntil = now + 15 * 1000;
          failCount = 0;
          throw new ApiClientError(429, {
            error: 'locked',
            message: '输错太多次，请稍后再试。',
            retryAfterSec: 15,
          });
        }
        throw new ApiClientError(401, {
          error: 'bad_credentials',
          message: '用户名或密码不对。',
        });
      }

      if (u.totpEnabled) {
        if ('code' in input) {
          const code = input.code.trim();
          if (code === '000000' || !/^\d{6}$/.test(code)) {
            failCount += 1;
            if (failCount >= settings.maxLoginFailures) {
              lockedUntil = now + 15 * 1000;
              failCount = 0;
              throw new ApiClientError(429, {
                error: 'locked',
                message: '输错太多次，请稍后再试。',
                retryAfterSec: 15,
              });
            }
            throw new ApiClientError(401, {
              error: 'bad_code',
              message: '验证码不对。',
            });
          }
        } else {
          const rc = input.recoveryCode.trim().toUpperCase();
          if (!rc || rc === 'BAD') {
            throw new ApiClientError(401, {
              error: 'bad_code',
              message: '验证码不对。',
            });
          }
        }
      }

      failCount = 0;
      requireReauthOnce = false;
    },

    async changePassword(input) {
      const u = requireAuth();
      if (input.current !== u.password) {
        throw new ApiClientError(401, {
          error: 'bad_credentials',
          message: '当前密码不对。',
        });
      }
      if (input.next.length < 10 || input.next === u.username) {
        throw new ApiClientError(422, {
          error: 'weak_password',
          message: '新密码至少 10 位，且不能和用户名一样。',
        });
      }
      u.password = input.next;
      u.mustChangePassword = false;
      loginSessions = loginSessions.filter((s) => s.current);
      addAudit({
        user: u.username,
        type: 'account.password',
        summary: `${u.username} 修改了登录密码`,
        ok: true,
      });
    },

    async setupTotp() {
      const u = requireAuth();
      if (u.totpEnabled) {
        throw new ApiClientError(409, {
          error: 'not_available',
          message: '两步验证已经开启。',
        });
      }
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => alphabet[byte & 31]).join('');
      return {
        otpauthUrl: `otpauth://totp/AMT:${encodeURIComponent(u.username)}?secret=${secret}&issuer=AMT`,
        secret,
        qrSvg: MOCK_QR_SVG,
      };
    },

    async enableTotp(input) {
      const u = requireAuth();
      const code = input.code.trim();
      if (code === '000000' || !/^\d{6}$/.test(code)) {
        throw new ApiClientError(401, {
          error: 'bad_code',
          message: '验证码不对。',
        });
      }
      u.totpEnabled = true;
      u.mustEnrollTotp = false;
      addAudit({
        user: u.username,
        type: 'account.totp',
        summary: `${u.username} 开启了两步验证`,
        ok: true,
        details: { action: 'enable' },
      });
      return {
        recoveryCodes: [
          'AMT7-K9P2',
          'AMT3-M4Q8',
          'AMT9-R2W5',
          'AMT5-T8N1',
          'AMT2-V6X4',
          'AMT8-Y3Z7',
          'AMT4-B7C9',
          'AMT6-D1F3',
        ],
      };
    },

    async disableTotp(input) {
      return withMockReauth(() => {
        const u = requireAuth();
        if (settings.requireTotp) {
          throw new ApiClientError(409, {
            error: 'totp_required',
            message: '系统要求所有用户开启两步验证，无法关闭。',
          });
        }
        if (input.password !== u.password) {
          throw new ApiClientError(401, {
            error: 'bad_credentials',
            message: '密码不对。',
          });
        }
        if (input.code.trim() === '000000' || !/^\d{6}$/.test(input.code.trim())) {
          throw new ApiClientError(401, {
            error: 'bad_code',
            message: '验证码不对。',
          });
        }
        u.totpEnabled = false;
        addAudit({
          user: u.username,
          type: 'account.totp',
          summary: `${u.username} 关闭了两步验证`,
          ok: true,
          details: { action: 'disable' },
        });
      });
    },

    async listMySessions() {
      requireAuth();
      return loginSessions.map((s) => ({ ...s }));
    },

    async revokeMySession(id) {
      requireAuth();
      const idx = loginSessions.findIndex((s) => s.id === id);
      if (idx === -1) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '找不到这条登录会话。',
        });
      }
      loginSessions.splice(idx, 1);
    },

    async listDevices() {
      const u = requireReady();
      if (failListDevices || getUrlParam('mockFailFilters') === '1') {
        throw new ApiClientError(502, {
          error: 'internal',
          message: '设备清单读不到。',
        });
      }
      return devices.map((rec) => toDevice(rec, u));
    },

    async getDevice(id, opts) {
      const u = requireReady();
      if (failGetDevice) {
        throw new ApiClientError(502, {
          error: 'internal',
          message: '设备信息读不到，请稍后再试。',
        });
      }
      if (failGetDeviceOnceArmed) {
        if (!failGetDeviceOnceServedInitial) {
          failGetDeviceOnceServedInitial = true;
        } else {
          failGetDeviceOnceArmed = false;
          throw new ApiClientError(502, {
            error: 'internal',
            message: '设备信息读不到，请稍后再试。',
          });
        }
      }
      const rec = devices.find((d) => d.device.id === id);
      if (!rec) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '没有这台设备。',
        });
      }
      if (opts?.fresh) {
        if (rec.device.id === 'dev-offline') {
          rec.device.power.checkedAt = nowIso();
          rec.device.reachable = false;
          rec.overview = null;
          rec.overviewError = `连接 ${rec.device.host}:${rec.device.port} 超时，设备未响应。`;
        } else {
          rec.device.power.checkedAt = nowIso();
          rec.device.reachable = true;
          if (rec.overview) {
            rec.overview.amtTime = nowIso();
          }
          rec.overviewError = null;
        }
      }
      return toDeviceDetail(rec, u);
    },

    async createDevice(input: DeviceInput) {
      return withMockReauth(() => {
        const u = requireAdmin();
        const fields: Record<string, string> = {};
        if (!input.name?.trim()) fields.name = '请输入设备名称。';
        if (!input.host?.trim()) fields.host = '请输入 AMT 地址。';
        if (!input.amtUser?.trim()) fields.amtUser = '请输入 AMT 用户名。';
        if (!input.amtPassword?.trim()) fields.amtPassword = '请输入 AMT 密码。';
        const port = input.port ?? (input.tls ? 16993 : 16992);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          fields.port = '端口需要在 1 到 65535 之间。';
        }
        if (Object.keys(fields).length > 0) {
          throw new ApiClientError(422, {
            error: 'validation',
            message: '表单里有字段没填好。',
            fields,
          });
        }

        const host = input.host.trim();
        if (!host.startsWith('198.51.100.')) {
          throw new ApiClientError(422, {
            error: 'host_not_allowed',
            message: '地址不在允许的范围（198.51.100.0/24）里。',
          });
        }

        const name = input.name.trim();
        if (devices.some((d) => d.device.name === name || d.device.host === host)) {
          throw new ApiClientError(409, {
            error: 'duplicate',
            message: '设备名称或地址已存在。',
          });
        }

        nextDeviceSeq += 1;
        const id = `dev-${nextDeviceSeq}`;
        const createdAt = nowIso();
        const rec: MockDeviceRecord = {
          device: {
            id,
            name,
            note: (input.note ?? '').trim(),
            host,
            port,
            tls: Boolean(input.tls),
            amtUser: input.amtUser.trim(),
            hasPassword: true,
            reachable: true,
            power: { state: 'on', checkedAt: createdAt },
            amtVersion: '15.0.35',
            lastConnectedAt: null,
            createdAt,
          },
          overview: {
            hostname: name.replace(/\s+/g, '-').toLowerCase(),
            model: 'Intel AMT Device',
            controlMode: 'admin',
            consent: 'none',
            features: { desktop: true, terminal: true, media: true },
            network: [
              {
                kind: 'wired',
                mac: 'aa:bb:cc:dd:ee:01',
                ip: host,
                dhcp: false,
                linkUp: true,
              },
            ],
            amtTime: createdAt,
          },
          overviewError: null,
        };
        devices.push(rec);
        addAudit({
          user: u.username,
          type: 'device.create',
          deviceId: id,
          deviceName: name,
          summary: `添加了设备 ${name}（${host}）`,
          ok: true,
          details: { host, port, tls: Boolean(input.tls) },
        });
        return toDevice(rec, u);
      });
    },

    async updateDevice(id, input) {
      return withMockReauth(() => {
        const u = requireAdmin();
        const rec = devices.find((d) => d.device.id === id);
        if (!rec) {
          throw new ApiClientError(404, {
            error: 'not_found',
            message: '没有这台设备。',
          });
        }

        const fields: Record<string, string> = {};
        if (input.name !== undefined && !input.name.trim()) fields.name = '请输入设备名称。';
        if (input.host !== undefined && !input.host.trim()) fields.host = '请输入 AMT 地址。';
        if (input.amtUser !== undefined && !input.amtUser.trim()) fields.amtUser = '请输入 AMT 用户名。';
        if (
          input.port !== undefined &&
          (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
        ) {
          fields.port = '端口需要在 1 到 65535 之间。';
        }
        if (Object.keys(fields).length > 0) {
          throw new ApiClientError(422, {
            error: 'validation',
            message: '表单里有字段没填好。',
            fields,
          });
        }

        const nextHost = input.host !== undefined ? input.host.trim() : rec.device.host;
        if (!nextHost.startsWith('198.51.100.')) {
          throw new ApiClientError(422, {
            error: 'host_not_allowed',
            message: '地址不在允许的范围（198.51.100.0/24）里。',
          });
        }

        const nextName = input.name !== undefined ? input.name.trim() : rec.device.name;
        if (
          devices.some(
            (d) =>
              d.device.id !== id && (d.device.name === nextName || d.device.host === nextHost),
          )
        ) {
          throw new ApiClientError(409, {
            error: 'duplicate',
            message: '设备名称或地址已存在。',
          });
        }

        rec.device.name = nextName;
        if (input.note !== undefined) rec.device.note = input.note.trim();
        rec.device.host = nextHost;
        if (input.port !== undefined) rec.device.port = input.port;
        if (input.tls !== undefined) rec.device.tls = input.tls;
        if (input.amtUser !== undefined) rec.device.amtUser = input.amtUser.trim();
        if (input.amtPassword) rec.device.hasPassword = true;

        addAudit({
          user: u.username,
          type: 'device.update',
          deviceId: rec.device.id,
          deviceName: rec.device.name,
          summary: `修改了 ${rec.device.name} 的连接配置`,
          ok: true,
          details: { host: rec.device.host, port: rec.device.port, tls: rec.device.tls },
        });
        return toDevice(rec, u);
      });
    },

    async deleteDevice(id) {
      return withMockReauth(() => {
        const u = requireAdmin();
        const idx = devices.findIndex((d) => d.device.id === id);
        if (idx === -1) {
          throw new ApiClientError(404, {
            error: 'not_found',
            message: '没有这台设备。',
          });
        }
        if (activeSessions.some((s) => s.deviceId === id)) {
          throw new ApiClientError(409, {
            error: 'busy',
            message: '这台设备还有正在进行的连接，不能删除。',
          });
        }
        const [removed] = devices.splice(idx, 1);
        clearPowerTimers(id);
        addAudit({
          user: u.username,
          type: 'device.delete',
          deviceId: null,
          deviceName: removed.device.name,
          summary: `删除了设备 ${removed.device.name}（${removed.device.host}）`,
          ok: true,
          details: { host: removed.device.host },
        });
      });
    },

    async testDevice(id) {
      requireAdmin();
      const rec = devices.find((d) => d.device.id === id);
      if (!rec) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '没有这台设备。',
        });
      }
      if (rec.device.id === 'dev-offline' || rec.device.reachable === false) {
        return {
          ok: false,
          message: `连接 ${rec.device.host}:${rec.device.port} 超时，设备未响应。`,
        };
      }
      rec.device.reachable = true;
      rec.device.power.checkedAt = nowIso();
      return {
        ok: true,
        amtVersion: rec.device.amtVersion ?? '12.0.94',
        message: `连接成功，AMT ${rec.device.amtVersion ?? '12.0.94'}。`,
      };
    },

    async sendPower(id, action) {
      const u = requireOperatorPlus();
      const rec = devices.find((d) => d.device.id === id);
      if (!rec) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '没有这台设备。',
        });
      }
      if (rec.device.reachable === false) {
        throw new ApiClientError(502, {
          error: 'device_unreachable',
          message: '连不上这台设备。',
        });
      }
      const allowed = computeAvailablePowerActions(rec, u.role);
      if (!allowed.includes(action)) {
        throw new ApiClientError(409, {
          error: 'not_available',
          message: '当前状态下不能执行这个电源操作。',
        });
      }

      addAudit({
        user: u.username,
        type: 'power',
        deviceId: rec.device.id,
        deviceName: rec.device.name,
        summary: `对 ${rec.device.name} 执行了电源操作（${action}）`,
        ok: true,
        details: { action, previousState: rec.device.power.state },
      });

      if (!rec.ignorePowerChange) {
        clearPowerTimers(id);
        const timers: ReturnType<typeof setTimeout>[] = [];
        const isCycleOrReset =
          action === 'reset' ||
          action === 'cycle' ||
          action === 'reset-bios' ||
          action === 'reset-pxe' ||
          action === 'reset-ider-cd' ||
          action === 'reset-ider-floppy';

        if (isCycleOrReset) {
          timers.push(
            setTimeout(() => {
              rec.device.power.state = 'off';
              rec.device.power.checkedAt = nowIso();
            }, 1000),
          );
          timers.push(
            setTimeout(() => {
              rec.device.power.state = 'on';
              rec.device.power.checkedAt = nowIso();
            }, 3000),
          );
        } else {
          const targetMap: Record<string, PowerState> = {
            on: 'on',
            'on-bios': 'on',
            'off-soft': 'off',
            'off-hard': 'off',
            sleep: 'sleep',
            hibernate: 'hibernate',
          };
          const nextState = targetMap[action] ?? rec.device.power.state;
          timers.push(
            setTimeout(() => {
              rec.device.power.state = nextState;
              rec.device.power.checkedAt = nowIso();
            }, 3000),
          );
        }
        powerTimers.set(id, timers);
      }

      return { accepted: true };
    },

    async getHardware(id) {
      requireReady();
      const rec = devices.find((d) => d.device.id === id);
      if (!rec) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '没有这台设备。',
        });
      }
      if (rec.device.reachable === false) {
        throw new ApiClientError(502, {
          error: 'device_unreachable',
          message: '连不上这台设备，读不到硬件信息。',
        });
      }
      return createMockHardware(rec.device.name);
    },

    async listAmtEvents(id, query) {
      requireReady();
      const rec = devices.find((d) => d.device.id === id);
      if (!rec) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '没有这台设备。',
        });
      }
      if (rec.device.reachable === false) {
        throw new ApiClientError(502, {
          error: 'device_unreachable',
          message: '连不上这台设备，读不到事件日志。',
        });
      }
      return paginate(amtEvents, query?.page, query?.pageSize);
    },

    async listAmtAudit(id, query) {
      requireReady();
      const rec = devices.find((d) => d.device.id === id);
      if (!rec) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '没有这台设备。',
        });
      }
      if (rec.device.reachable === false) {
        throw new ApiClientError(502, {
          error: 'device_unreachable',
          message: '连不上这台设备，读不到 AMT 审计日志。',
        });
      }
      return paginate(amtAudit, query?.page, query?.pageSize);
    },

    async listAudit(query?: AuditQuery) {
      const u = requireReady();
      let list = auditRecords;

      if (u.role !== 'admin') {
        list = list.filter((r) => r.user === u.username);
      } else if (query?.user) {
        list = list.filter((r) => r.user === query.user);
      }

      if (query?.deviceId) {
        list = list.filter((r) => r.deviceId === query.deviceId);
      }
      if (query?.type) {
        const types = new Set(
          query.type
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        );
        if (types.size > 0) {
          list = list.filter((r) => types.has(r.type));
        }
      }
      if (query?.since) {
        const sinceMs = Date.parse(query.since);
        if (!Number.isNaN(sinceMs)) {
          list = list.filter((r) => Date.parse(r.time) >= sinceMs);
        }
      }

      return paginate(list, query?.page, query?.pageSize);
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

    async listActiveSessions(): Promise<ActiveSession[]> {
      const u = requireReady();
      const list =
        u.role === 'admin'
          ? activeSessions
          : activeSessions.filter((s) => s.user === u.username);
      return list.map((s) => ({ ...s }));
    },

    async killActiveSession(id) {
      const u = requireReady();
      const idx = activeSessions.findIndex((s) => s.id === id);
      if (idx === -1) {
        throw new ApiClientError(404, {
          error: 'not_found',
          message: '找不到这条连接。',
        });
      }
      const target = activeSessions[idx];
      if (u.role !== 'admin' && target.user !== u.username) {
        throw new ApiClientError(403, {
          error: 'forbidden',
          message: '你不能断开别人的连接。',
        });
      }
      activeSessions.splice(idx, 1);
      addAudit({
        user: u.username,
        type: 'session.end',
        deviceId: target.deviceId,
        deviceName: target.deviceName,
        summary: `断开了 ${target.user} 在 ${target.deviceName} 上的连接`,
        ok: true,
        details: { sessionId: id, kind: target.kind },
      });
    },

    async listUsers() {
      requireAdmin();
      if (failListUsers || getUrlParam('mockFailFilters') === '1') {
        throw new ApiClientError(502, {
          error: 'internal',
          message: '用户清单读不到。',
        });
      }
      return users.map(toUser);
    },

    async createUser(input) {
      return withMockReauth(() => {
        const u = requireAdmin();
        const username = input.username.trim();
        const displayName = input.displayName.trim();
        const fields: Record<string, string> = {};
        if (!/^[a-z0-9]{3,32}$/.test(username)) {
          fields.username = '用户名需要 3 到 32 位小写字母或数字。';
        }
        if (!displayName) {
          fields.displayName = '请输入显示名。';
        }
        if (Object.keys(fields).length > 0) {
          throw new ApiClientError(422, {
            error: 'validation',
            message: '表单里有字段没填好。',
            fields,
          });
        }
        if (users.some((item) => item.username === username)) {
          throw new ApiClientError(409, {
            error: 'duplicate',
            message: '这个用户名已经存在。',
          });
        }

        nextUserSeq += 1;
        const tempPassword = genTempPassword();
        const created: MockUserRecord = {
          id: `usr-${nextUserSeq}`,
          username,
          displayName,
          role: input.role,
          disabled: false,
          totpEnabled: false,
          lastLoginAt: null,
          createdAt: nowIso(),
          password: tempPassword,
          mustChangePassword: true,
          mustEnrollTotp: settings.requireTotp,
        };
        users.push(created);
        addAudit({
          user: u.username,
          type: 'user.create',
          summary: `创建了用户 ${displayName}（${username}）`,
          ok: true,
          details: { username, role: input.role },
        });
        return {
          user: toUser(created),
          tempPassword,
        };
      });
    },

    async updateUser(id, input) {
      return withMockReauth(() => {
        const me = requireAdmin();
        const target = users.find((item) => item.id === id);
        if (!target) {
          throw new ApiClientError(404, {
            error: 'not_found',
            message: '找不到这个用户。',
          });
        }

        if (target.id === me.id) {
          if (input.disabled === true || (input.role !== undefined && input.role !== target.role)) {
            throw new ApiClientError(409, {
              error: 'self_forbidden',
              message: '不能停用或更改自己的角色。',
            });
          }
        }

        const activeAdmins = users.filter((item) => item.role === 'admin' && !item.disabled);
        const isTargetActiveAdmin = target.role === 'admin' && !target.disabled;
        const willStopBeingActiveAdmin =
          (input.role !== undefined && input.role !== 'admin') || input.disabled === true;
        if (isTargetActiveAdmin && willStopBeingActiveAdmin && activeAdmins.length <= 1) {
          throw new ApiClientError(409, {
            error: 'last_admin',
            message: '不能停用或降级最后一个管理员。',
          });
        }

        if (input.displayName !== undefined) target.displayName = input.displayName.trim();
        if (input.role !== undefined) target.role = input.role;
        if (input.disabled !== undefined) target.disabled = input.disabled;

        addAudit({
          user: me.username,
          type: 'user.update',
          summary: `更新了用户 ${target.displayName}（${target.username}）的信息`,
          ok: true,
          details: { ...input },
        });
        return toUser(target);
      });
    },

    async resetUserPassword(id) {
      return withMockReauth(() => {
        const me = requireAdmin();
        const target = users.find((item) => item.id === id);
        if (!target) {
          throw new ApiClientError(404, {
            error: 'not_found',
            message: '找不到这个用户。',
          });
        }
        const tempPassword = genTempPassword();
        target.password = tempPassword;
        target.mustChangePassword = true;
        addAudit({
          user: me.username,
          type: 'user.update',
          summary: `重置了 ${target.username} 的登录密码`,
          ok: true,
          details: { username: target.username, action: 'reset-password' },
        });
        return { tempPassword };
      });
    },

    async resetUserTotp(id) {
      return withMockReauth(() => {
        const me = requireAdmin();
        const target = users.find((item) => item.id === id);
        if (!target) {
          throw new ApiClientError(404, {
            error: 'not_found',
            message: '找不到这个用户。',
          });
        }
        target.totpEnabled = false;
        target.mustEnrollTotp = settings.requireTotp;
        addAudit({
          user: me.username,
          type: 'user.update',
          summary: `重置了 ${target.username} 的两步验证`,
          ok: true,
          details: { username: target.username, action: 'reset-totp' },
        });
      });
    },

    async deleteUser(id) {
      return withMockReauth(() => {
        const me = requireAdmin();
        const idx = users.findIndex((item) => item.id === id);
        if (idx === -1) {
          throw new ApiClientError(404, {
            error: 'not_found',
            message: '找不到这个用户。',
          });
        }
        const target = users[idx];
        if (target.id === me.id) {
          throw new ApiClientError(409, {
            error: 'self_forbidden',
            message: '不能删除当前登录的自己。',
          });
        }
        const activeAdmins = users.filter((item) => item.role === 'admin' && !item.disabled);
        if (target.role === 'admin' && !target.disabled && activeAdmins.length <= 1) {
          throw new ApiClientError(409, {
            error: 'last_admin',
            message: '不能删掉最后一个管理员。',
          });
        }
        users.splice(idx, 1);
        addAudit({
          user: me.username,
          type: 'user.delete',
          summary: `删除了用户 ${target.displayName}（${target.username}）`,
          ok: true,
          details: { username: target.username },
        });
      });
    },

    async getSettings() {
      requireAdmin();
      return { ...settings };
    },

    async updateSettings(input) {
      return withMockReauth(() => {
        const me = requireAdmin();
        const { notifyWebhookUrl, ...publicInput } = input;
        const next: Settings = {
          ...settings,
          ...publicInput,
        };
        if (notifyWebhookUrl !== undefined) {
          next.notifyWebhookUrl = notifyWebhookUrl ? 'https://configured-webhook.invalid/mock' : '';
        }
        const webhookChanged = next.notifyWebhookUrl !== settings.notifyWebhookUrl;
        if (next.idleTimeoutMin < 5) next.idleTimeoutMin = 5;
        if (next.idleTimeoutMin > 120) next.idleTimeoutMin = 120;
        if (next.maxSessionHours < 1) next.maxSessionHours = 1;
        if (next.maxLoginFailures < 1) next.maxLoginFailures = 1;
        if (next.lockoutMin < 1) next.lockoutMin = 1;

        settings = next;
        addAudit({
          user: me.username,
          type: 'settings.update',
          summary: '更新了安全设置',
          ok: true,
          details: { ...publicInput, ...(webhookChanged ? { notifyWebhookUrl: { changed: true } } : {}) },
        });
        return { ...settings };
      });
    },

    async testWebhook() {
      requireAdmin();
      if (!settings.notifyWebhookUrl.trim()) {
        return { ok: false, message: '请先配置并启用通知。' };
      }
      return { ok: true, message: '测试通知已发送（mock）。' };
    },

    async getSystem() {
      requireAdmin();
      return {
        ...systemInfo,
        allowedTargets: [...systemInfo.allowedTargets],
      };
    },
  };

  // 避免未使用的导入告警
  void agoMin;

  return api;
}

export const mockApi: Api = createMockState();
