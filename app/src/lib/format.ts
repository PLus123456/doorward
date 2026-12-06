import type { ISODate } from '@contract';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseIso(iso: ISODate): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * 将 UTC ISO 时间格式化为本地简短时间：
 * - 今天：今天 HH:mm
 * - 今年：MM-DD HH:mm
 * - 更早：YYYY-MM-DD HH:mm
 */
export function formatTime(iso: ISODate, now?: Date): string {
  const d = parseIso(iso);
  if (!d) return '—';

  const ref = now ?? new Date();
  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

  if (
    year === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
  ) {
    return `今天 ${hhmm}`;
  }

  if (year === ref.getFullYear()) {
    return `${month}-${day} ${hhmm}`;
  }

  return `${year}-${month}-${day} ${hhmm}`;
}

/** 完整本地时间，用于悬停 title：YYYY-MM-DD HH:mm:ss */
export function formatFullTime(iso: ISODate): string {
  const d = parseIso(iso);
  if (!d) return '—';

  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${year}-${month}-${day} ${hh}:${mm}:${ss}`;
}

/**
 * 多久以前：
 * - 60 秒内：N 秒前（最小 0 秒前）
 * - 60 分钟内：N 分钟前
 * - 更久：回落到 formatTime
 */
export function formatAgo(iso: ISODate, now?: Date): string {
  const d = parseIso(iso);
  if (!d) return '—';

  const ref = now ?? new Date();
  const diffSec = Math.max(0, Math.floor((ref.getTime() - d.getTime()) / 1000));

  if (diffSec < 60) {
    return `${diffSec} 秒前`;
  }

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟前`;
  }

  return formatTime(iso, ref);
}

/** 正在计时的时长：HH:MM:SS（负数按 0 处理，小时可超过 2 位） */
export function formatElapsed(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  return `${String(hours).padStart(2, '0')}:${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * 描述性时长：
 * - 不足 60 分钟：N 分钟
 * - 满 60 分钟且余数为 0：N 小时
 * - 满 60 分钟且有余数：N 小时 M 分钟
 */
export function formatDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalMin = Math.floor(safeMs / 60000);

  if (totalMin < 60) {
    return `${totalMin} 分钟`;
  }

  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (mins === 0) {
    return `${hours} 小时`;
  }
  return `${hours} 小时 ${mins} 分钟`;
}

/** 格式化锁定/限速倒计时：不足 1 分钟显示「N 秒」，否则显示「M 分 S 秒」 */
export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.ceil(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins === 0) {
    return `${secs} 秒`;
  }
  if (secs === 0) {
    return `${mins} 分钟`;
  }
  return `${mins} 分 ${secs} 秒`;
}

/** 字节大小：KB / MB / GB，保留一位小数 */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  const kb = 1024;
  const mb = 1024 * 1024;
  const gb = 1024 * 1024 * 1024;

  if (safe < mb) {
    return `${(safe / kb).toFixed(1)} KB`;
  }
  if (safe < gb) {
    return `${(safe / mb).toFixed(1)} MB`;
  }
  return `${(safe / gb).toFixed(1)} GB`;
}
