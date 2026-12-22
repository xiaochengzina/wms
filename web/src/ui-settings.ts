/**
 * 界面偏好（服务端一份）在前端的读取层。
 *
 * 为什么要有这一层而不是每个组件自己 fetch：
 * 建标签的那段代码是**同步**的（`label-print/build.ts` 在打印/预览的那一刻读 `LABEL.show`），
 * 而偏好来自服务端。所以启动后取一次、缓存进模块，同步读缓存；写的时候乐观更新缓存再发请求。
 *
 * 取不到（离线、500、还没登录）就用 `DEFAULTS` 兜住 —— 宁可标签少印一行备注，
 * 也不要入库页因为一个设置请求失败而白屏。
 */
import { useSyncExternalStore } from 'react';
import { api } from './api';

export interface UiSettings {
  labelPrice: boolean;
  labelHandler: boolean;
  labelRemark: boolean;
  allowNoLocation: boolean;
}

/** 与服务端 `UI_DEFAULTS` 同值；写两份会漂，所以这里注明出处 */
export const UI_DEFAULTS: UiSettings = {
  labelPrice: false,
  labelHandler: false,
  labelRemark: true,
  allowNoLocation: false,
};

let cache: UiSettings = { ...UI_DEFAULTS };
let loaded = false;
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

export function getUiSettings(): UiSettings {
  return cache;
}

/** 偏好是否已经从服务端取回来过（设置页据此显示"还在读服务器"而不是先闪默认值） */
export function uiSettingsLoaded(): boolean {
  return loaded;
}

export function subscribeUiSettings(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 登录后拉一次；失败保持默认并留着 `loaded=false`，下一次进设置页会再试 */
export async function hydrateUiSettings(): Promise<UiSettings> {
  try {
    const data = await api.get<UiSettings>('/system/ui-settings');
    cache = { ...UI_DEFAULTS, ...data };
    loaded = true;
  } catch {
    loaded = false;
  }
  emit();
  return cache;
}

/**
 * 改一项：先乐观更新缓存（标签预览要立刻跟着变），再发给服务端。
 * 发失败就把缓存退回原值并抛出，让调用方给出人话提示 —— 静默失败的结果是
 * "我明明关掉了，换台电脑又回来了"，那正是这次要消灭的体验。
 */
export async function patchUiSettings(patch: Partial<UiSettings>): Promise<UiSettings> {
  const prev = cache;
  cache = { ...cache, ...patch };
  emit();
  try {
    const after = await api.post<UiSettings>('/system/ui-settings', patch);
    cache = { ...UI_DEFAULTS, ...after };
    loaded = true;
    emit();
    return cache;
  } catch (err) {
    cache = prev;
    emit();
    throw err;
  }
}

export function useUiSettings(): [UiSettings, (patch: Partial<UiSettings>) => Promise<UiSettings>, boolean] {
  const value = useSyncExternalStore(subscribeUiSettings, getUiSettings, getUiSettings);
  const ready = useSyncExternalStore(subscribeUiSettings, uiSettingsLoaded, uiSettingsLoaded);
  return [value, patchUiSettings, ready];
}
