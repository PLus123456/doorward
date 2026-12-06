import { useQuery } from '@tanstack/react-query';
import type { Device, DeviceDetail } from '@contract';
import { getApi } from '../api';

export const DEVICES_QUERY_KEY = ['devices'] as const;

export const deviceDetailQueryKey = (id: string) => ['device', id] as const;

/** 按设备名称（中文 locale）排序，返回新数组 */
export function sortDevicesByName(devices: readonly Device[]): Device[] {
  return [...devices].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

/** 轮询设备清单（每 10 秒一次，页面不可见时暂停） */
export function useDevices() {
  return useQuery<Device[]>({
    queryKey: DEVICES_QUERY_KEY,
    queryFn: ({ signal }) => getApi().listDevices({ signal }),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  });
}

/** 查询单台设备详情（可按需配置轮询间隔，页面不可见时暂停） */
export function useDeviceDetail(
  id: string | undefined,
  opts?: { refetchInterval?: number | false },
) {
  return useQuery<DeviceDetail>({
    queryKey: deviceDetailQueryKey(id ?? ''),
    queryFn: ({ signal }) => getApi().getDevice(id!, { signal }),
    enabled: Boolean(id),
    refetchInterval: opts?.refetchInterval ?? false,
    refetchIntervalInBackground: false,
  });
}
