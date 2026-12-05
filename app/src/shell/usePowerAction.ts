import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { Device, PowerAction } from '@contract';
import { getApi } from '../api';
import { isApiError } from '../api/client';
import { deviceStatus } from '../lib/words';
import { useToast } from '../ui';
import type { ToastContextValue } from '../ui';
import { DEVICES_QUERY_KEY, deviceDetailQueryKey } from './devices';

const POLL_INTERVAL_MS = 2000;
const POLL_DURATION_MS = 30_000;

interface PollTask {
  cancelled: boolean;
  pollTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
}

// 模块级轮询任务表：保证路由切换时轮询与结果提示不丢失
const activePolls = new Map<string, PollTask>();

function cancelDevicePoll(deviceId: string, expectedTask?: PollTask): void {
  const current = activePolls.get(deviceId);
  if (!current) return;
  if (expectedTask && current !== expectedTask) return;

  current.cancelled = true;
  if (current.pollTimer !== null) {
    globalThis.clearTimeout(current.pollTimer);
    current.pollTimer = null;
  }
  if (current.deadlineTimer !== null) {
    globalThis.clearTimeout(current.deadlineTimer);
    current.deadlineTimer = null;
  }
  activePolls.delete(deviceId);
}

/** 取消全部在途的电源轮询（退出登录时调用） */
export function cancelAllPowerPolls(): void {
  for (const deviceId of Array.from(activePolls.keys())) {
    cancelDevicePoll(deviceId);
  }
}

function startPowerPoll(
  device: Pick<Device, 'id' | 'name' | 'reachable' | 'power'>,
  queryClient: QueryClient,
  toast: ToastContextValue,
): void {
  // 同一台设备发出新命令时取消旧轮询
  cancelDevicePoll(device.id);

  const initialState = device.power.state;
  const initialReachable = device.reachable;
  let latest: Pick<Device, 'reachable' | 'power'> = {
    reachable: device.reachable,
    power: device.power,
  };
  const startedAt = Date.now();

  const task: PollTask = {
    cancelled: false,
    pollTimer: null,
    deadlineTimer: null,
  };
  activePolls.set(device.id, task);

  const finishTimeout = () => {
    if (task.cancelled || activePolls.get(device.id) !== task) return;
    cancelDevicePoll(device.id, task);
    toast.show({
      message: `30 秒了，${device.name} 还是${deviceStatus(latest).label}，没有变。`,
      tone: 'error',
    });
  };

  const runPoll = async () => {
    if (task.cancelled || activePolls.get(device.id) !== task) return;

    try {
      const fresh = await getApi().getDevice(device.id, { fresh: true });
      if (task.cancelled || activePolls.get(device.id) !== task) return;

      latest = fresh;
      queryClient.setQueryData(deviceDetailQueryKey(device.id), fresh);
      void queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });

      if (
        fresh.power.state !== initialState ||
        fresh.reachable !== initialReachable
      ) {
        cancelDevicePoll(device.id, task);
        void queryClient.invalidateQueries({ queryKey: ['audit', 'recent', device.id] });
        toast.show({
          message: `${device.name} 现在是${deviceStatus(fresh).label}。`,
          tone: 'success',
        });
        return;
      }
    } catch {
      // 单次轮询失败时继续等待下次或直至 30 秒超时
    }

    if (task.cancelled || activePolls.get(device.id) !== task) return;

    const remaining = POLL_DURATION_MS - (Date.now() - startedAt);
    if (remaining <= 0) {
      finishTimeout();
      return;
    }

    task.pollTimer = globalThis.setTimeout(
      () => void runPoll(),
      Math.min(POLL_INTERVAL_MS, remaining),
    );
  };

  task.deadlineTimer = globalThis.setTimeout(finishTimeout, POLL_DURATION_MS);
  task.pollTimer = globalThis.setTimeout(() => void runPoll(), POLL_INTERVAL_MS);
}

export interface UsePowerActionResult {
  executePower: (
    device: Pick<Device, 'id' | 'name' | 'reachable' | 'power'>,
    action: PowerAction,
  ) => Promise<boolean>;
}

/** 电源动作执行与 30 秒状态轮询 Hook */
export function usePowerAction(): UsePowerActionResult {
  const queryClient = useQueryClient();
  const toast = useToast();

  const executePower = useCallback(
    async (
      device: Pick<Device, 'id' | 'name' | 'reachable' | 'power'>,
      action: PowerAction,
    ): Promise<boolean> => {
      try {
        await getApi().sendPower(device.id, action);
      } catch (err) {
        const message = isApiError(err)
          ? err.message
          : err instanceof Error && err.message
            ? err.message
            : '电源命令发送失败，请稍后再试。';
        toast.show({ message, tone: 'error' });
        return false;
      }

      void queryClient.invalidateQueries({ queryKey: ['audit', 'recent', device.id] });
      toast.show({ message: '命令已发出，正在等状态变化。', tone: 'info' });
      startPowerPoll(device, queryClient, toast);
      return true;
    },
    [queryClient, toast],
  );

  return { executePower };
}
