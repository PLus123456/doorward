import { useCallback, useEffect, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { getApi } from '../../api';

export function useTotpSetup(enabled: boolean) {
  const active = useRef(false);
  const started = useRef(false);
  const starting = useRef(false);
  const { mutateAsync, data, error, isIdle, isPending, reset } = useMutation({
    // 旧弹窗的请求即使已送达服务器，也要等它结束后才生成新弹窗的密钥。
    scope: { id: 'totp-setup' },
    networkMode: 'always',
    retry: false,
    gcTime: 0,
    mutationFn: () => {
      if (!active.current) throw new Error('两步验证设置已关闭。');
      return getApi().setupTotp();
    },
  });

  const start = useCallback(() => {
    if (!active.current || starting.current) return;
    starting.current = true;
    void mutateAsync().catch(() => {}).finally(() => {
      starting.current = false;
    });
  }, [mutateAsync]);

  useEffect(() => {
    active.current = enabled;
    // StrictMode 会重跑 effect，同一次设置只发送一次请求。
    if (enabled && !started.current) {
      started.current = true;
      start();
    }
    return () => {
      active.current = false;
    };
  }, [enabled, start]);

  return { data, error, isPending: isIdle || isPending, start, reset };
}
