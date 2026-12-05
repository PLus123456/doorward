import type { AmtSdk } from '@contract';
import realAmtSdk from '../../../sdk/index.js';

let currentSdk: AmtSdk = realAmtSdk;

/**
 * 获取当前生效的浏览器流 SDK。
 * 默认使用后端构建产物 amt-console/sdk/index.js；
 * 开发模式启用 VITE_MOCK=1 时由入口动态引入 sdk/mock.ts 覆盖。
 */
export function getSdk(): AmtSdk {
  return currentSdk;
}

/** 注册自定义或 mock SDK 实例 */
export function setSdk(sdk: AmtSdk): void {
  currentSdk = sdk;
}
