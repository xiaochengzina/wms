/**
 * 标签的纸面开关（价格 / 入库人 / 备注 / 一维码）。
 * 「一维码」关掉就是第二张模板（仅二维码），它的值由 `../ui-settings` 的 `applyLabelPrefs`
 * 直接灌进 `LABEL.show.barcode`（那里还要落纸尺寸，同一份读取层做同一件事）。
 *
 * 0.2.1 起**存在服务器上**（全局一份，见 `src/server/services/ui-settings.ts`）：
 * 它决定的是"这台仓库的标签长什么样"。存在浏览器里的后果是换台电脑一切回默认 ——
 * 同一批机器贴出来的标签有的有备注有的没有，而没人会怀疑到设置上（2026-12-22 他要求移过来）。
 *
 * 这一层只做"服务端偏好 ↔ `LABEL.show`"的映射；缓存与读写都在 `../ui-settings`，
 * 那边才是同步入口（建标签的代码是同步的，见 `label-print/build.ts`）。
 */
import { LABEL } from '../label';
import { getUiSettings, useUiSettings, type UiSettings } from '../ui-settings';

export type UserPrefKey = 'price' | 'handler' | 'remark' | 'barcode';

export interface LabelPrefs {
  price: boolean;
  handler: boolean;
  remark: boolean;
  /** 关掉 = 「仅二维码」那一档：不画一维码，二维码独享整条短边 */
  barcode: boolean;
}

/** 服务端键名与界面键名的对应（就三处，写成表比 `[...]` 拼字符串好读也好查） */
const FIELD: Record<UserPrefKey, keyof UiSettings> = {
  price: 'labelPrice',
  handler: 'labelHandler',
  remark: 'labelRemark',
  barcode: 'labelBarcode',
};

function toPrefs(s: UiSettings): LabelPrefs {
  return { price: s.labelPrice, handler: s.labelHandler, remark: s.labelRemark, barcode: s.labelBarcode };
}

/**
 * 标签与设置页共用。
 *
 * 顺带把值灌进 `LABEL.show` —— 建标签时读的是那份同步配置。
 * 渲染期写模块变量是有意的：预览/打印必须跟着这一份值走，
 * 否则会出现"设置页显示勾着、打出来没有"这种两边不一致的坑（同一概念两份真相）。
 */
export function useLabelPrefs(): [LabelPrefs, (key: UserPrefKey, value: boolean) => Promise<void>] {
  const [s, patch] = useUiSettings();
  const prefs = toPrefs(s);
  LABEL.show.price = prefs.price;
  LABEL.show.handler = prefs.handler;
  LABEL.show.remark = prefs.remark;
  const set = async (key: UserPrefKey, value: boolean) => {
    await patch({ [FIELD[key]]: value } as Partial<UiSettings>);
  };
  return [prefs, set];
}

/** 非组件场合（如打印队列里临时取一次）用的同步读法 */
export function getLabelPrefs(): LabelPrefs {
  return toPrefs(getUiSettings());
}
