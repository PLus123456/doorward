const LAST_DEVICE_KEY = 'amt.lastDevice';

/** 读取上次打开的设备 id（全站唯一使用 localStorage 的模块） */
export function getLastDevice(): string | null {
  try {
    return localStorage.getItem(LAST_DEVICE_KEY);
  } catch {
    return null;
  }
}

/** 记录上次打开的设备 id */
export function setLastDevice(id: string): void {
  try {
    localStorage.setItem(LAST_DEVICE_KEY, id);
  } catch {
    // 隐私模式或禁用存储时忽略错误
  }
}

/** 清除上次打开的设备 id */
export function clearLastDevice(): void {
  try {
    localStorage.removeItem(LAST_DEVICE_KEY);
  } catch {
    // 隐私模式或禁用存储时忽略错误
  }
}
