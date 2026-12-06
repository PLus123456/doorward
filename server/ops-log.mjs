const startupMessages = new Map([
  ['config_missing', '服务器配置文件不存在。'],
  ['config_unreadable', '无法读取服务器配置文件。'],
  ['config_json', '服务器配置文件不是有效的 JSON。'],
  ['config_invalid', '服务器配置字段无效。'],
  ['config_load', '无法加载服务器配置。'],
  ['key_location', '主密钥必须放在数据目录之外并使用绝对路径。'],
  ['key_missing', '主密钥文件缺失。新安装须先初始化，已有数据须还原原来的主密钥。'],
  ['key_permissions', '主密钥权限须为 0600、0400 或受保护的 systemd 凭据。'],
  ['key_size', '主密钥文件必须含有 32 个原始字节。'],
  ['key_read', '无法安全读取主密钥文件。'],
  ['key_mismatch', '数据目录使用了另一把主密钥。'],
  ['data_dir_mode', '数据目录必须是权限为 0700 的普通目录。'],
  ['data_file_mode', '数据文件必须是权限为 0600 的普通文件。'],
  ['data_json', '无法读取数据文件，JSON 格式无效。'],
  ['data_invalid', '数据文件格式无效。'],
  ['data_missing', '状态文件缺失，须还原与审计记录配套的数据。'],
  ['data_open', '无法打开数据目录或状态文件。'],
  ['audit_open', '无法打开或校验操作记录及其检查点。'],
  ['lock_invalid', '数据目录的写锁不合法。'],
  ['lock_busy', '数据目录已有进程在写入，请先停止该进程。'],
  ['lock_legacy_busy', '数据目录已有进程在写入，或旧版锁的属主无法确认。请停止所有使用该数据目录的进程后检查写锁。'],
  ['lock_unavailable', '无法取得数据目录写锁。'],
  ['transport_config', '无法创建监听服务，请检查 HTTPS 证书、私钥和传输设置。'],
  ['listen_busy', '配置的监听端口已被占用。'],
  ['listen_address', '配置的监听地址在本机不可用。'],
  ['listen_denied', '没有权限绑定配置的监听地址或端口。'],
  ['service_setup', '无法初始化设备管理或流转发。'],
  ['internal', '服务初始化失败。'],
]);

const events = new Map([
  ['service.start', { level: 'info', message: '控制台已启动。' }],
  ['service.stop', { level: 'info', message: '控制台已停止。' }],
  ['service.start_failed', { level: 'error', message: '控制台启动失败。' }],
  ['service.stop_failed', { level: 'error', message: '控制台关闭过程失败。' }],
  ['audit.write_failed', { level: 'error', message: '操作记录不可写。' }],
  ['amt.auth_failed', { level: 'warn', message: 'AMT 拒绝了已保存的凭据。' }],
  ['session.activity_write_failed', { level: 'error', message: '未能批量保存会话活动和登录计数。' }],
]);

const systemCodes = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EAGAIN', 'EBUSY', 'EDQUOT',
  'EEXIST', 'EFAULT', 'EFBIG', 'EINVAL', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENFILE',
  'ENOENT', 'ENOMEM', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'EPERM', 'EROFS', 'ERR_INVALID_URL',
]);
const deviceIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class StartupError extends Error {
  constructor(reason, cause) {
    const knownReason = startupMessages.has(reason) ? reason : 'internal';
    super(startupMessages.get(knownReason), { cause });
    this.reason = knownReason;
  }
}

function configReason(cause) {
  if (cause?.code === 'ENOENT') return 'config_missing';
  if (['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(cause?.code)) return 'config_unreadable';
  if (cause instanceof SyntaxError) return 'config_json';
  return 'config_invalid';
}

function startupReason(error) {
  if (error instanceof StartupError && startupMessages.has(error.reason)) {
    return error.reason === 'config_load' ? configReason(error.cause) : error.reason;
  }
  if (error?.syscall === 'listen') {
    if (error.code === 'EADDRINUSE') return 'listen_busy';
    if (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT') return 'listen_address';
    if (error.code === 'EACCES' || error.code === 'EPERM') return 'listen_denied';
  }
  return 'internal';
}

export function logOperationalEvent(event, { error, deviceId, port } = {}) {
  const template = events.get(event);
  if (!template) return;
  const { level, message } = template;
  const record = { time: new Date().toISOString(), level, event, message };
  if (event === 'service.start_failed') {
    record.reason = startupReason(error);
    record.message = startupMessages.get(record.reason);
  }
  const code = error instanceof StartupError ? error.cause?.code : error?.code;
  if (systemCodes.has(code)) record.code = code;
  if (event === 'service.start' && Number.isInteger(port) && port > 0 && port <= 65535) record.port = port;
  if (event === 'amt.auth_failed' && typeof deviceId === 'string' && deviceIdPattern.test(deviceId)) record.deviceId = deviceId;
  // 不接收任意日志字段，也不打印异常文本、请求、配置和凭据。
  console[level === 'info' ? 'log' : 'error'](JSON.stringify(record));
}
