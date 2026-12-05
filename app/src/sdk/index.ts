import type { AmtSdk } from '@contract';

let currentSdk: AmtSdk | null = null;

/**
 * 获取当前生效的浏览器流 SDK。
 * 联调时从 sdk/ 引入真实 SDK 并通过 setSdk 注入；
 * 开发模式（VITE_MOCK=1）由入口动态引入 sdk/mock.ts 注入。
 */
export function getSdk(): AmtSdk {
  if (!currentSdk) {
    throw new Error('SDK 还没接入');
  }
  return currentSdk;
}

/** 注册 SDK 实例 */
export function setSdk(sdk: AmtSdk): void {
  currentSdk = sdk;
}
