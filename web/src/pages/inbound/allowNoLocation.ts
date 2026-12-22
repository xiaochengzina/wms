/**
 * 「允许不指定库位入库」这个开关。
 *
 * 0.2.1 起存在服务器上（全局一份，见 `src/server/services/ui-settings.ts`）：
 * 它决定的是"这个仓库先收货还是先上架"，是**作业流程**而不是某台电脑的习惯 ——
 * 存 localStorage 时换台电脑就回到"必须先选一格"，同一批人能收到两种结果。
 *
 * 服务端仍然不认识这个开关本身：它只认请求里的 `allowNoLocation` 字段。
 * 所以"没选库位也没声明"的请求照样被 400 拒掉 —— 界面出 bug 不会静默造出一堆未归位机器。
 */
import { getUiSettings, patchUiSettings, useUiSettings } from '../../ui-settings';

export function getAllowNoLocation(): boolean {
  return getUiSettings().allowNoLocation;
}

/** 写服务器；失败会抛（调用方给提示），缓存由 ui-settings 负责回滚 */
export async function setAllowNoLocation(on: boolean): Promise<void> {
  await patchUiSettings({ allowNoLocation: on });
}

export function useAllowNoLocation(): [boolean, (on: boolean) => Promise<void>] {
  const [s, patch] = useUiSettings();
  return [s.allowNoLocation, async (on) => { await patch({ allowNoLocation: on }); }];
}
