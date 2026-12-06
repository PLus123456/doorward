import { randomUUID } from 'node:crypto';
import { AmtClient, availablePowerActions } from './amt/client.mjs';
import { BootSafetyError } from './amt/power.mjs';
import { auditStateChange } from './audit-operation.mjs';
import { amtApiError, createDeviceStatus, isAmtAuthenticationFailure } from './devices-status.mjs';
import { createDeviceReads } from './device-reads.mjs';
import { ApiError } from './errors.mjs';
import { requireRecentAuthentication } from './identity.mjs';
import { logOperationalEvent } from './ops-log.mjs';
import { createTargetPolicy, normalizeAddress, validPort } from './targets.mjs';

const roleLevels = { viewer: 1, operator: 2, admin: 3 };
const requiredRoles = {
  'GET collection': 'viewer',
  'POST collection': 'admin',
  'GET device': 'viewer',
  'PATCH device': 'admin',
  'DELETE device': 'admin',
  'POST test': 'admin',
  'POST power': 'operator',
  'GET hardware': 'viewer',
  'GET events': 'viewer',
  'GET amt-audit': 'viewer',
};
const requiresReauthentication = new Set(['POST collection', 'PATCH device', 'DELETE device']);

const powerLabels = {
  on: '开机',
  'off-soft': '正常关机',
  'off-hard': '强制断电',
  reset: '重启',
  cycle: '断电再开机',
  sleep: '睡眠',
  hibernate: '休眠',
  'on-bios': '开机并进入 BIOS 设置',
  'reset-bios': '重启并进入 BIOS 设置',
  'reset-pxe': '重启并从网络启动',
  'reset-ider-cd': '重启并从光盘镜像启动',
  'reset-ider-floppy': '重启并从软盘镜像启动',
};

function validation(fields) {
  return new ApiError(422, 'validation', '请检查填写的内容。', { fields });
}

function notAvailable(message = '现在的状态下不能做这个动作。') {
  return new ApiError(409, 'not_available', message);
}

function hasRole(user, role) {
  return Object.hasOwn(roleLevels, user?.role) && roleLevels[user.role] >= roleLevels[role];
}

function defaultPort(tls) {
  return tls ? 16993 : 16992;
}

function trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validLine(value, limit) {
  return value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value);
}

function deviceInput(input, previous) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw validation({});
  const field = (key, fallback) => Object.hasOwn(input, key) ? input[key] : fallback;
  const name = trim(field('name', previous?.name));
  const note = field('note', previous?.note ?? '');
  const host = normalizeAddress(field('host', previous?.host));
  const tls = field('tls', previous?.tls ?? false);
  const port = field('port', previous && (previous.tls === tls || previous.port !== defaultPort(previous.tls))
    ? previous.port : defaultPort(tls));
  const amtUser = trim(field('amtUser', previous?.amtUser));
  const passwordProvided = Object.hasOwn(input, 'amtPassword');
  const password = field('amtPassword', undefined);
  const fields = {};
  if (!validLine(name, 100)) fields.name = '请输入 1 到 100 个字符的名称。';
  if (typeof note !== 'string' || note.length > 1_000) fields.note = '备注最多 1000 个字符。';
  if (!host) fields.host = '请输入 IPv4 或 IPv6 地址。';
  if (typeof tls !== 'boolean') fields.tls = '请指明是否使用 TLS。';
  if (!validPort(port)) fields.port = '端口必须是 1 到 65535 的整数。';
  if (!validLine(amtUser, 128)) fields.amtUser = '请输入 1 到 128 个字符的 AMT 用户名。';
  if ((!previous || passwordProvided) && (typeof password !== 'string' || !password || password.length > 1_024)) {
    fields.amtPassword = '请输入 1 到 1024 个字符的 AMT 密码。';
  }
  if (Object.keys(fields).length) throw validation(fields);
  return { metadata: { name, note, host, port, tls, amtUser }, password, passwordProvided };
}

function normalizedName(name) {
  return name.normalize('NFKC').toLowerCase();
}

function assertUnique(rows, metadata, id) {
  if (rows.some(row => row.id !== id && (
    normalizedName(row.name) === normalizedName(metadata.name) || normalizeAddress(row.host) === metadata.host
  ))) {
    throw new ApiError(409, 'duplicate', '这个设备名称或地址已存在。');
  }
}

function pagination(query) {
  const fields = {};
  function read(key, fallback, max) {
    if (!query.has(key)) return fallback;
    const value = query.get(key);
    const result = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(result) || result < 1 || result > max) {
      fields[key] = key === 'pageSize' ? '每页须为 1 到 100 条。' : '页码必须是正整数。';
    }
    return result;
  }
  const page = read('page', 1, Number.MAX_SAFE_INTEGER);
  const pageSize = read('pageSize', 15, 100);
  if (Object.keys(fields).length) throw validation(fields);
  return { page, pageSize };
}

function pageOf(items, { page, pageSize }) {
  const offset = (page - 1) * pageSize;
  const ordered = [...items].sort((a, b) => b.time.localeCompare(a.time));
  return { items: ordered.slice(offset, offset + pageSize), page, pageSize, total: items.length };
}

function auditDevice(row) {
  return { id: row.id, name: row.name };
}

function deviceChanges(previous, metadata, passwordProvided) {
  const changes = Object.entries(metadata)
    .filter(([field, value]) => previous[field] !== value)
    .map(([field, after]) => ({ field, before: previous[field], after }));
  if (passwordProvided) changes.push({ field: 'amtPassword', changed: true });
  return changes;
}

export function createDevices(runtime) {
  const { store, config, active } = runtime;
  const now = runtime.now ?? Date.now;
  const targets = createTargetPolicy(config);
  const reads = createDeviceReads();
  const runningPower = new Set();
  const requests = new Set();
  let closing = false;

  const list = () => store.state.devices;
  const find = id => list().find(row => row.id === id);
  const client = new AmtClient({ resolveTarget });
  const status = createDeviceStatus({
    list, find, client, storeAuthenticationPause, now, pollIntervalMs: config.devicePollIntervalMs,
    onAuthenticationRejected: deviceId => logOperationalEvent('amt.auth_failed', { deviceId }),
  });
  const sessionsFor = id => active.list().filter(session => session.deviceId === id);

  function requireDevice(id) {
    const row = find(id);
    if (!row) throw new ApiError(404, 'not_found', '没有这台设备。');
    return row;
  }

  function requireCurrent(reference) {
    const row = requireDevice(reference.id);
    if (row.connectionRevision !== reference.revision) {
      throw notAvailable('设备设置已变更，请重新操作。');
    }
    return row;
  }

  function resolveTarget(reference, service) {
    const row = requireCurrent(reference);
    const blocked = status.authenticationError(row);
    if (blocked && !reference.retryAuthentication) throw blocked;
    if (service !== 'wsman' && service !== 'redirection') {
      throw new ApiError(502, 'amt_error', '未知的 AMT 连接类型。');
    }
    const port = service === 'redirection' ? (row.tls ? 16995 : 16994) : row.port;
    const endpoint = targets.assertAllowed(row.host, port, { service, tls: row.tls });
    let cleartext;
    try {
      cleartext = store.unseal(row.credential, row.id);
      return {
        ...endpoint, id: row.id, name: row.name, revision: row.connectionRevision,
        authGeneration: reference.authGeneration,
        username: row.amtUser, password: cleartext.toString('utf8'),
      };
    } catch {
      throw new ApiError(502, 'amt_auth_failed', '保存的 AMT 凭据无法读取。');
    } finally {
      cleartext?.fill(0);
    }
  }

  function storeAuthenticationPause(row, paused) {
    store.update(draft => {
      const saved = draft.devices.find(device => device.id === row.id);
      if (!saved || saved.connectionRevision !== row.connectionRevision) return;
      if (paused) saved.authProbePaused = true;
      else delete saved.authProbePaused;
    });
  }

  function toDevice(row, user) {
    const { reachable, power, amtVersion } = status.current(row);
    return {
      id: row.id,
      name: row.name,
      note: row.note,
      host: row.host,
      port: row.port,
      tls: row.tls,
      amtUser: row.amtUser,
      hasPassword: !!row.credential,
      reachable,
      power,
      amtVersion,
      activeSessions: user ? sessionsFor(row.id).map(session =>
        user.role === 'admin' || active.owns(session.id, user.id) ? session : { ...session, ip: '' }) : [],
      lastConnectedAt: row.lastConnectedAt,
      createdAt: row.createdAt,
    };
  }

  function powerActions(row, snapshot, user) {
    if (!hasRole(user, 'operator') || !snapshot.reachable) return [];
    const mediaAvailable = sessionsFor(row.id).some(session => session.kind === 'media' &&
      active.owns(session.id, user.id) && active.isMediaMounted(session.id));
    return availablePowerActions(snapshot.power.state, snapshot.powerCapabilities, { mediaAvailable });
  }

  function auditLocalDevice(type, summary, ok, details, device) {
    runtime.audit.record({ type, summary, ok, details, ip: '本机', deviceId: device.id, deviceName: device.name });
  }

  function create(input, user, audit = auditLocalDevice) {
    const { metadata, password } = deviceInput(input);
    targets.assertAllowed(metadata.host, metadata.port, { tls: metadata.tls });
    assertUnique(list(), metadata);
    const id = randomUUID();
    const row = {
      id,
      ...metadata,
      connectionRevision: randomUUID(),
      credential: store.seal(password, id),
      lastConnectedAt: null,
      createdAt: new Date(now()).toISOString(),
    };
    auditStateChange(audit, {
      type: 'device.create', summary: `添加设备 ${row.name}`, device: auditDevice(row),
    }, () => store.update(draft => {
      draft.devices.push(row);
    }));
    return toDevice(row, user);
  }

  function patch(ctx, row) {
    const { metadata, password, passwordProvided } = deviceInput(ctx.body, row);
    targets.assertAllowed(metadata.host, metadata.port, { tls: metadata.tls });
    const endpointChanged = metadata.host !== row.host || metadata.port !== row.port || metadata.tls !== row.tls;
    const connectionChanged = endpointChanged || metadata.amtUser !== row.amtUser || passwordProvided;
    if (connectionChanged && runningPower.has(row.id)) {
      throw new ApiError(409, 'busy', '这台设备正在执行电源操作。');
    }
    assertUnique(list(), metadata, row.id);
    const replacement = { ...row, ...metadata };
    if (endpointChanged) replacement.lastConnectedAt = null;
    if (connectionChanged) {
      replacement.connectionRevision = randomUUID();
      delete replacement.authProbePaused;
    }
    if (passwordProvided) replacement.credential = store.seal(password, row.id);
    const changes = deviceChanges(row, metadata, passwordProvided);
    if (changes.length) {
      auditStateChange(ctx.audit.bind(ctx), {
        type: 'device.update', summary: `编辑设备 ${replacement.name}`, details: { changes }, device: auditDevice(replacement),
      }, () => store.update(draft => {
        draft.devices[draft.devices.findIndex(device => device.id === row.id)] = replacement;
      }), () => {
        if (connectionChanged) {
          status.clear(row.id);
          for (const session of sessionsFor(row.id)) active.kick(session.id, 'denied');
        }
      });
    }
    ctx.send(200, toDevice(replacement, ctx.user));
  }

  function remove(ctx, row) {
    if (sessionsFor(row.id).length || runningPower.has(row.id)) {
      throw new ApiError(409, 'busy', '这台设备正在使用。');
    }
    auditStateChange(ctx.audit.bind(ctx), {
      type: 'device.delete', summary: `删除设备 ${row.name}`, device: auditDevice(row),
    }, () => store.update(draft => {
      draft.devices = draft.devices.filter(device => device.id !== row.id);
    }), () => status.clear(row.id));
    ctx.send(204);
  }

  function foregroundUser(ctx, route) {
    const user = runtime.identity.validateSession(ctx.session.id)?.user;
    if (!user || user.id !== ctx.user.id) throw new ApiError(401, 'unauthenticated', '请先登录。');
    if (user.mustChangePassword || user.mustEnrollTotp) throw new ApiError(403, 'setup_required', '请先完成账户设置。');
    if (!hasRole(user, requiredRoles[route])) throw new ApiError(403, 'forbidden', '当前账户没有权限。');
    return user;
  }

  async function foregroundRead(ctx, row, route, run, send) {
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    function revalidate() {
      try {
        foregroundUser(ctx, route);
      } catch (error) {
        controller.abort(error);
      }
    }
    const unsubscribe = active.onRevocation({ userId: ctx.user.id, sessionId: ctx.session.id }, () => {
      revalidate();
      if (!signal.aborted) controller.abort(new ApiError(401, 'unauthenticated', '请先登录。'));
    });
    // 请求体读完后仍可能断开，响应的 close 事件覆盖整个读取期间。
    ctx.res.once('close', abort);
    try {
      if (ctx.res.destroyed) abort();
      foregroundUser(ctx, route);
      const result = await reads.read({ row, kind: route, signal, revalidate, userId: ctx.user.id }, run);
      signal.throwIfAborted();
      return send(result, foregroundUser(ctx, route));
    } finally {
      unsubscribe();
      ctx.res.removeListener('close', abort);
    }
  }

  function detail(ctx, row, route) {
    function send(saved, user) {
      const snapshot = status.current(saved);
      ctx.send(200, {
        ...toDevice(saved, user),
        availablePowerActions: powerActions(saved, snapshot, user),
        overview: snapshot.overview,
        overviewError: snapshot.overviewError,
      });
    }
    if (ctx.query.get('fresh') !== '1' && !status.needsOverview(row)) return send(row, foregroundUser(ctx, route));
    return foregroundRead(ctx, row, route, (signal, revalidate) => status.refresh(row, { signal, revalidate }), (snapshot, user) => {
      auditRejectedTarget(ctx, row, snapshot);
      send(requireCurrent(status.reference(row)), user);
    });
  }

  function auditRejectedTarget(ctx, row, snapshot) {
    if (snapshot.error?.code === 'host_not_allowed') {
      runtime.recordDenial(ctx, snapshot.error, { device: auditDevice(row) });
    }
  }

  function test(ctx, row, route) {
    return foregroundRead(ctx, row, route, (signal, revalidate) => status.refresh(row, { retryAuthentication: true, signal, revalidate }), snapshot => {
      auditRejectedTarget(ctx, row, snapshot);
      const saved = find(row.id);
      if (!saved || saved.connectionRevision !== row.connectionRevision) {
        ctx.send(200, { ok: false, message: '设备设置已变更，请重新测试。' });
        return;
      }
      if (!snapshot.reachable) {
        ctx.send(200, { ok: false, message: snapshot.error.message });
        return;
      }
      const version = snapshot.amtVersion ? { amtVersion: snapshot.amtVersion } : {};
      ctx.send(200, { ok: true, ...version, message: 'AMT 连接成功。' });
    });
  }

  async function power(ctx, row) {
    const action = ctx.body.action;
    if (typeof action !== 'string' || !Object.hasOwn(powerLabels, action)) {
      throw validation({ action: '电源动作无效。' });
    }
    const label = powerLabels[action];
    const operationId = randomUUID();
    const device = auditDevice(row);
    let reserved = false;
    let requested = false;
    let rejectionReason;
    let attempt;
    try {
      if (runningPower.has(row.id)) {
        rejectionReason = 'busy';
        throw notAvailable('上一条电源命令尚未完成。');
      }
      runningPower.add(row.id);
      reserved = true;
      const snapshot = await status.refresh(row);
      if (snapshot.error) throw snapshot.error;
      requireCurrent(status.reference(row));
      const authorize = () => {
        const binding = runtime.identity.validateSession(ctx.session.id);
        const user = binding?.user;
        if (!user || user.id !== ctx.user.id) throw new ApiError(401, 'unauthenticated', '请先登录。');
        if (user.mustChangePassword || user.mustEnrollTotp) throw new ApiError(403, 'setup_required', '请先完成账户设置。');
        if (!hasRole(user, 'operator')) throw new ApiError(403, 'forbidden', '当前账户没有权限。');
        if (!powerActions(row, snapshot, user).includes(action)) throw notAvailable();
      };
      authorize();
      attempt = status.reference(row);
      await client.power(attempt, action, () => {
        authorize();
        if (requested) return;
        // 只在第一条写命令发出前记录意图，后续写入和 Digest 重试仅复核身份。
        try {
          ctx.audit('power', `请求 ${row.name} ${label}，等待 AMT 确认`, true,
            { action, operationId, phase: 'requested' }, device);
        } catch {
          throw new ApiError(503, 'internal', '操作记录暂时无法写入。');
        }
        requested = true;
        authorize();
      });
      status.watch(row);
    } catch (error) {
      if (attempt && isAmtAuthenticationFailure(error)) status.rejectAuthentication(row, attempt.authGeneration);
      const safe = error instanceof BootSafetyError ? notAvailable(error.message) : amtApiError(error);
      if (requested) {
        ctx.audit('power', `${row.name} ${label}未获 AMT 确认`, false,
          { action, operationId, phase: 'result', error: safe.code, route: 'POST /api/devices/:id/power' }, device);
        ctx.powerDenial = { error: safe, recorded: true };
      } else {
        ctx.powerDenial = { error: safe, reason: rejectionReason ?? safe.code, action, device };
      }
      throw safe;
    } finally {
      if (reserved) runningPower.delete(row.id);
    }
    ctx.audit('power', `AMT 已受理 ${row.name} 的${label}命令`, true,
      { action, operationId, phase: 'result' }, device);
    ctx.send(202, { accepted: true });
  }

  function readAmt(ctx, row, route, method, send) {
    return foregroundRead(ctx, row, route, async (signal, revalidate) => {
      const reference = status.reference(row);
      try {
        const result = await client[method](reference, { signal, revalidate }).finally(revalidate);
        signal.throwIfAborted();
        requireCurrent(reference);
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (isAmtAuthenticationFailure(error)) status.rejectAuthentication(row, reference.authGeneration);
        throw amtApiError(error);
      }
    }, send);
  }

  async function dispatch(ctx, route, row) {
    switch (route) {
      case 'GET collection': {
        const rows = [...list()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        return ctx.send(200, rows.map(device => toDevice(device, ctx.user)));
      }
      case 'POST collection': return ctx.send(201, create(ctx.body, ctx.user, ctx.audit.bind(ctx)));
      case 'GET device': return detail(ctx, row, route);
      case 'PATCH device': return patch(ctx, row);
      case 'DELETE device': return remove(ctx, row);
      case 'POST test': return test(ctx, row, route);
      case 'POST power': return power(ctx, row);
      case 'GET hardware': return readAmt(ctx, row, route, 'hardware', result => ctx.send(200, result));
      case 'GET events':
      case 'GET amt-audit': {
        const page = pagination(ctx.query);
        return readAmt(ctx, row, route, route === 'GET events' ? 'events' : 'audit', records => ctx.send(200, pageOf(records, page)));
      }
    }
  }

  return {
    create,
    destination(id, service) {
      return resolveTarget(status.reference(requireDevice(id)), service);
    },
    rejectAuthentication(id, revision, authGeneration) {
      const row = find(id);
      if (row && row.connectionRevision === revision) status.rejectAuthentication(row, authGeneration);
    },
    noteConnection(id, time) {
      const row = find(id);
      if (!row) return;
      const timestamp = new Date(time).toISOString();
      if (row.lastConnectedAt && timestamp <= row.lastConnectedAt) return;
      store.update(draft => {
        draft.devices.find(device => device.id === id).lastConnectedAt = timestamp;
      });
    },
    async handle(ctx) {
      const match = /^\/api\/devices\/([^/]+)(?:\/(test|power|hardware|events|amt-audit))?$/u.exec(ctx.path);
      if (!match && ctx.path !== '/api/devices') return false;
      const route = `${ctx.method} ${match ? (match[2] ?? 'device') : 'collection'}`;
      if (!Object.hasOwn(requiredRoles, route)) return false;
      if (!ctx.user) throw new ApiError(401, 'unauthenticated', '请先登录。');
      if (!hasRole(ctx.user, requiredRoles[route])) throw new ApiError(403, 'forbidden', '当前账户没有权限。');
      if (closing) throw new ApiError(502, 'device_unreachable', '服务正在关闭。');
      if (requiresReauthentication.has(route)) requireRecentAuthentication(ctx, now());
      const task = dispatch(ctx, route, match ? requireDevice(match[1]) : null);
      requests.add(task);
      try {
        await task;
        return true;
      } catch (error) {
        if (error?.name === 'AbortError' && ctx.res.destroyed) return true;
        throw error;
      } finally {
        requests.delete(task);
      }
    },
    start: status.start,
    async close() {
      closing = true;
      await Promise.allSettled([reads.close(), status.close(), ...requests]);
    },
  };
}
