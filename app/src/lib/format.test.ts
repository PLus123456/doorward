import { describe, expect, it } from 'vitest';
import {
  formatAgo,
  formatBytes,
  formatCountdown,
  formatDuration,
  formatElapsed,
  formatFullTime,
  formatTime,
} from './format';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

describe('formatTime', () => {
  const now = new Date(2026, 11, 5, 20, 0, 0); // 2026-12-05 20:00:00 本地时间

  it('今天显示「今天 HH:mm」', () => {
    const target = new Date(2026, 11, 5, 9, 5, 12);
    expect(formatTime(target.toISOString(), now)).toBe('今天 09:05');
  });

  it('今年其他日期显示「MM-DD HH:mm」', () => {
    const target = new Date(2026, 2, 8, 14, 30, 0);
    expect(formatTime(target.toISOString(), now)).toBe('03-08 14:30');
  });

  it('往年显示「YYYY-MM-DD HH:mm」', () => {
    const target = new Date(2025, 10, 19, 7, 45, 0);
    expect(formatTime(target.toISOString(), now)).toBe('2025-11-19 07:45');
  });

  it('将 UTC ISO 字符串转换为浏览器本地时间', () => {
    const iso = '2026-12-05T11:02:18Z';
    const local = new Date(iso);
    const localNow = new Date(local.getFullYear(), local.getMonth(), local.getDate(), 23, 59, 0);
    expect(formatTime(iso, localNow)).toBe(
      `今天 ${pad2(local.getHours())}:${pad2(local.getMinutes())}`,
    );
  });

  it('无效日期返回占位符', () => {
    expect(formatTime('not-a-date', now)).toBe('—');
  });
});

describe('formatFullTime', () => {
  it('返回完整本地时间 YYYY-MM-DD HH:mm:ss', () => {
    const target = new Date(2026, 0, 9, 4, 5, 6);
    expect(formatFullTime(target.toISOString())).toBe('2026-01-09 04:05:06');
  });

  it('无效日期返回占位符', () => {
    expect(formatFullTime('')).toBe('—');
  });
});

describe('formatAgo', () => {
  const now = new Date(2026, 11, 5, 20, 0, 0);

  it('60 秒内显示「N 秒前」且最小为 0 秒前', () => {
    const future = new Date(now.getTime() + 5000);
    expect(formatAgo(future.toISOString(), now)).toBe('0 秒前');

    const exact = new Date(now.getTime());
    expect(formatAgo(exact.toISOString(), now)).toBe('0 秒前');

    const sec42 = new Date(now.getTime() - 42 * 1000);
    expect(formatAgo(sec42.toISOString(), now)).toBe('42 秒前');

    const sec59 = new Date(now.getTime() - 59 * 1000);
    expect(formatAgo(sec59.toISOString(), now)).toBe('59 秒前');
  });

  it('60 分钟内显示「N 分钟前」', () => {
    const min1 = new Date(now.getTime() - 60 * 1000);
    expect(formatAgo(min1.toISOString(), now)).toBe('1 分钟前');

    const min12 = new Date(now.getTime() - 12 * 60 * 1000 - 20 * 1000);
    expect(formatAgo(min12.toISOString(), now)).toBe('12 分钟前');

    const min59 = new Date(now.getTime() - 59 * 60 * 1000 - 59 * 1000);
    expect(formatAgo(min59.toISOString(), now)).toBe('59 分钟前');
  });

  it('满 60 分钟及以上回落到 formatTime', () => {
    const hour1 = new Date(now.getTime() - 60 * 60 * 1000);
    expect(formatAgo(hour1.toISOString(), now)).toBe('今天 19:00');

    const earlierYear = new Date(2025, 11, 5, 19, 0, 0);
    expect(formatAgo(earlierYear.toISOString(), now)).toBe('2025-12-05 19:00');
  });
});

describe('formatElapsed', () => {
  it('按 HH:MM:SS 格式化并处理 0、负数和超两位小时', () => {
    expect(formatElapsed(-5000)).toBe('00:00:00');
    expect(formatElapsed(0)).toBe('00:00:00');
    expect(formatElapsed(192 * 1000)).toBe('00:03:12');
    expect(formatElapsed((2 * 3600 + 15 * 60 + 8) * 1000)).toBe('02:15:08');
    expect(formatElapsed(100 * 3600 * 1000)).toBe('100:00:00');
  });
});

describe('formatDuration', () => {
  it('不足 60 分钟显示「N 分钟」', () => {
    expect(formatDuration(-1000)).toBe('0 分钟');
    expect(formatDuration(45 * 1000)).toBe('0 分钟');
    expect(formatDuration(12 * 60 * 1000)).toBe('12 分钟');
    expect(formatDuration(59 * 60 * 1000)).toBe('59 分钟');
  });

  it('满 60 分钟显示「N 小时」或「N 小时 M 分钟」', () => {
    expect(formatDuration(60 * 60 * 1000)).toBe('1 小时');
    expect(formatDuration(120 * 60 * 1000)).toBe('2 小时');
    expect(formatDuration((1 * 60 + 25) * 60 * 1000)).toBe('1 小时 25 分钟');
  });
});

describe('formatBytes', () => {
  it('小于 1 MB 用 KB，保留一位小数', () => {
    expect(formatBytes(-10)).toBe('0.0 KB');
    expect(formatBytes(0)).toBe('0.0 KB');
    expect(formatBytes(307)).toBe('0.3 KB');
    expect(formatBytes(14541)).toBe('14.2 KB');
  });

  it('小于 1 GB 用 MB，保留一位小数', () => {
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(Math.round(48.2 * 1024 * 1024))).toBe('48.2 MB');
  });

  it('大于等于 1 GB 用 GB，保留一位小数', () => {
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB');
    expect(formatBytes(Math.round(1.5 * 1024 * 1024 * 1024))).toBe('1.5 GB');
  });
});

describe('formatCountdown', () => {
  it('不足 60 秒显示「N 秒」，整分钟显示「M 分钟」，其余显示「M 分 S 秒」', () => {
    expect(formatCountdown(0)).toBe('0 秒');
    expect(formatCountdown(15)).toBe('15 秒');
    expect(formatCountdown(60)).toBe('1 分钟');
    expect(formatCountdown(75)).toBe('1 分 15 秒');
  });
});
