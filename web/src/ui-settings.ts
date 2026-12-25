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
import { LABEL } from './label';
import { LABEL_SIZE_DEFAULT } from '@shared/label-size';

export interface UiSettings {
  labelPrice: boolean;
  labelHandler: boolean;
  labelRemark: boolean;
  /**
   * 纸面印一维码。**关掉 = 「仅二维码」那一档标签**：整条短边都归二维码
   * （20.5 → 25.625mm），一维码那一格不画。2026-12-25 他要的第二张模板就是这个开关。
   */
  labelBarcode: boolean;
  allowNoLocation: boolean;
  /**
   * 标签纸尺寸（毫米）。版式是自适应的，所以换纸只需要改这两个数 ——
   * 它们会被写进 `LABEL.widthMm/heightMm`（见 `applyLabelPrefs`），
   * 于是建标签、纸面文案、打印页 `@page`、预览缩放全部跟着走，不用改代码。
   */
  labelWidthMm: number;
  labelHeightMm: number;
}

/** 与服务端 `UI_DEFAULTS` 同值；写两份会漂，所以这里注明出处 */
export const UI_DEFAULTS: UiSettings = {
  labelPrice: false,
  labelHandler: false,
  labelRemark: true,
  labelBarcode: true,
  allowNoLocation: false,
  labelWidthMm: LABEL_SIZE_DEFAULT.widthMm,
  labelHeightMm: LABEL_SIZE_DEFAULT.heightMm,
};

/**
 * 把服务端那份尺寸与「印不印一维码」落到 `LABEL` 上。
 *
 * 为什么在读取层做而不是让建标签的代码去 await：建标签是同步的
 * （`label-print/build.ts` 在打印/预览那一刻算几何），而这些值来自一次 HTTP。
 * 所以"取回来就写进模块级对象"，同步读的人永远拿到当前值。
 * 漏掉这里的任何一项，表现都是"设置页显示的是新值、打出来是旧值"（两份真相）。
 */
function applyLabelPrefs(s: UiSettings) {
  if (s.labelWidthMm > 0 && s.labelHeightMm > 0) {
    LABEL.widthMm = s.labelWidthMm;
    LABEL.heightMm = s.labelHeightMm;
  }
  LABEL.show.barcode = s.labelBarcode;
}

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
    applyLabelPrefs(cache);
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
  // 尺寸是"改了就要立刻能在预览里看到"的那类，乐观更新时也落一次；
  // 失败时下面 catch 里连同 cache 一起退回旧值
  applyLabelPrefs(cache);
  emit();
  try {
    const after = await api.post<UiSettings>('/system/ui-settings', patch);
    cache = { ...UI_DEFAULTS, ...after };
    applyLabelPrefs(cache);
    loaded = true;
    emit();
    return cache;
  } catch (err) {
    cache = prev;
    applyLabelPrefs(cache);
    emit();
    throw err;
  }
}

export function useUiSettings(): [UiSettings, (patch: Partial<UiSettings>) => Promise<UiSettings>, boolean] {
  const value = useSyncExternalStore(subscribeUiSettings, getUiSettings, getUiSettings);
  const ready = useSyncExternalStore(subscribeUiSettings, uiSettingsLoaded, uiSettingsLoaded);
  return [value, patchUiSettings, ready];
}
