/**
 * 标签的三项纸面开关（价格 / 入库人 / 备注）—— 存在**这台浏览器**的 localStorage 里。
 *
 * 为什么不进数据库、不进用户档案：这是"我这台打印机的纸放得下几行"级别的偏好，
 * 和侧栏折叠态同一类。存服务端要加表、加迁移、加端点，还要进接口清单，
 * 换来的只是换台电脑后少勾一次。
 *
 * 读写都必须兜住：浏览器设成"阻止所有站点数据"时访问 localStorage 直接抛
 * SecurityError（不是返回 null），裸调会让标签整块白屏。读失败当没存过，写失败当没必要存。
 */
import { useSyncExternalStore } from 'react';
import { LABEL } from '../label';

export type UserPrefKey = 'price' | 'handler' | 'remark';

export interface LabelPrefs {
  price: boolean;
  handler: boolean;
  remark: boolean;
}

/** 默认值取自 label.ts 的 LABEL.show —— 不在这里再抄一份 true/false */
const DEFAULTS: LabelPrefs = {
  price: LABEL.show.price,
  handler: LABEL.show.handler,
  remark: LABEL.show.remark,
};

const KEY: Record<UserPrefKey, string> = {
  price: 'wms.label.price',
  handler: 'wms.label.handler',
  remark: 'wms.label.remark',
};

function read(): LabelPrefs {
  const out = { ...DEFAULTS };
  for (const k of Object.keys(KEY) as UserPrefKey[]) {
    try {
      const v = localStorage.getItem(KEY[k]);
      if (v === '1' || v === '0') out[k] = v === '1';
    } catch {
      /* 隐私模式：当没存过 */
    }
  }
  return out;
}

// useSyncExternalStore 要求快照引用稳定，所以缓存一份、写完再换对象
let snapshot: LabelPrefs | null = null;
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getLabelPrefs(): LabelPrefs {
  if (!snapshot) snapshot = read();
  return snapshot;
}

export function setLabelPref(key: UserPrefKey, value: boolean): void {
  try {
    localStorage.setItem(KEY[key], value ? '1' : '0');
  } catch {
    /* 记不住而已，本次会话内照样生效 */
  }
  snapshot = { ...getLabelPrefs(), [key]: value };
  for (const fn of listeners) fn();
}

/** 标签与设置页共用：返回当前开关与单项写入函数 */
export function useLabelPrefs(): [LabelPrefs, (key: UserPrefKey, value: boolean) => void] {
  const prefs = useSyncExternalStore(subscribe, getLabelPrefs, getLabelPrefs);
  return [prefs, setLabelPref];
}

/**
 * 「批量入库后自动打印标签」单独一只开关。
 *
 * 默认**关**：批量一次可能上 500 台，自动打印就是直接出 500 张纸（接了
 * `--kiosk-printing` 的机器连对话框都没有）。单机入库仍然照 `label.ts` 的 `autoPrint` 自动打。
 */
const BATCH_PRINT_KEY = 'wms.label.batchPrint';

export function getBatchPrint(): boolean {
  try {
    return localStorage.getItem(BATCH_PRINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function setBatchPrint(on: boolean): void {
  try {
    localStorage.setItem(BATCH_PRINT_KEY, on ? '1' : '0');
  } catch {
    /* 记不住而已，本次会话内照样生效 */
  }
  for (const fn of listeners) fn();
}

export function useBatchPrint(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, getBatchPrint, getBatchPrint);
  return [on, setBatchPrint];
}
