/**
 * 「出入库记录」这一页隐藏了哪些列 —— 存在这台浏览器，默认全显示。
 *
 * 为什么存客户端而不是服务端：这是一条**看表的习惯**（有人天天对金额、有人只看单号），
 * 不是权限也不是业务事实；存服务端要加表、加端点、进接口清单，换来的只是换台电脑少勾一次。
 * 与标签纸面那几项、「允许不指定库位」同一个机制（`useSyncExternalStore` + 兜住 localStorage 抛错）。
 *
 * 这个选择**同时决定导出的形状**：`FlowTab` 把它拼成导出请求里的 `hidden=`，
 * 服务端按 `src/shared/history-columns.ts` 那份清单裁列 —— 界面上藏掉的，Excel 里也没有。
 */
import { useSyncExternalStore } from 'react';
import { LOCKED_COLUMN_KEYS } from '@shared/history-columns';

const KEY = 'wms.history.hiddenColumns';
const listeners = new Set<() => void>();
let snapshot: string[] | null = null;

function read(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    // 只认现在还存在、且允许隐藏的键：改过清单之后旧记录里的键会被丢掉，
    // 而不是让一个已经不存在的列名卡在导出参数里（那会被后端当"未知的列"拒掉）
    return arr.filter((k) => typeof k === 'string' && !LOCKED_COLUMN_KEYS.includes(k)) as string[];
  } catch {
    // 浏览器禁止站点数据时 localStorage 直接抛 SecurityError
    return [];
  }
}

export function getHiddenColumns(): string[] {
  if (snapshot === null) snapshot = read();
  return snapshot;
}

export function setHiddenColumns(keys: string[]): void {
  // 必须换一个新数组身份：`useSyncExternalStore` 靠引用比较判断要不要重渲染，
  // 原地改 snapshot 会让勾了没反应
  snapshot = [...new Set(keys)].filter((k) => !LOCKED_COLUMN_KEYS.includes(k));
  try {
    localStorage.setItem(KEY, JSON.stringify(snapshot));
  } catch {
    /* 记不住而已，本次会话内照样生效 */
  }
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useHiddenColumns(): [string[], (keys: string[]) => void] {
  const hidden = useSyncExternalStore(subscribe, getHiddenColumns, getHiddenColumns);
  return [hidden, setHiddenColumns];
}
