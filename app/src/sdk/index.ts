import type { AmtSdk } from '@contract';
import realAmtSdk from '../../../sdk/index.js';

let currentSdk: AmtSdk = realAmtSdk;
let legacyPlaceholderText: string | null = null;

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

/** 获取高级原版子页的 mock 占位提示（正式构建中始终为 null） */
export function getLegacyPlaceholder(): string | null {
  return legacyPlaceholderText;
}

/** 仅由 mock 模式入口设置高级原版子页占位提示 */
export function setLegacyPlaceholder(text: string | null): void {
  legacyPlaceholderText = text;
}
