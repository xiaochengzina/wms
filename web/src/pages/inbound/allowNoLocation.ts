/**
 * 「允许不指定库位入库」这个开关 —— 存在这台浏览器，默认关。
 *
 * 为什么放客户端而不是服务端：它是一条**操作习惯**（有的仓库每台都要立刻上架，
 * 有的仓库先收货再摆架），不是权限，也不是业务事实；存服务端要加表、加端点、进接口清单，
 * 换来的只是换台电脑少勾一次。与标签纸面那几项同一个机制。
 *
 * 服务端仍然不认识这个开关：它只认请求里的 `allowNoLocation`。
 * 所以"没选库位也没声明"的请求照样被 400 拒掉 —— 界面出 bug 不会静默造出一堆未归位机器。
 *
 * 读写都要兜住：浏览器禁止站点数据时 localStorage 直接抛 SecurityError，
 * 裸调会让入库页第一个渲染就炸。
 */
import { useSyncExternalStore } from 'react';

const KEY = 'wms.inbound.allowNoLocation';
const listeners = new Set<() => void>();
let snapshot: boolean | null = null;

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function getAllowNoLocation(): boolean {
  if (snapshot === null) snapshot = read();
  return snapshot;
}

export function setAllowNoLocation(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {
    /* 记不住而已，本次会话内照样生效 */
  }
  snapshot = on;
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAllowNoLocation(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, getAllowNoLocation, getAllowNoLocation);
  return [on, setAllowNoLocation];
}
