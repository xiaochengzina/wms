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
import { LABEL, LABEL_TEMPLATES, setLabelTemplate, type LabelTemplateId } from '../label';

export type UserPrefKey = 'price' | 'handler' | 'remark';

export interface LabelPrefs {
  price: boolean;
  handler: boolean;
  remark: boolean;
  /** 版式档：完整 SN（一维码转 90°）/ 旧版（横放） */
  template: LabelTemplateId;
}

/** 默认值取自 label.ts 的 LABEL —— 不在这里再抄一份 true/false */
const DEFAULTS: LabelPrefs = {
  price: LABEL.show.price,
  handler: LABEL.show.handler,
  remark: LABEL.show.remark,
  template: LABEL.template,
};

const KEY: Record<UserPrefKey, string> = {
  price: 'wms.label.price',
  handler: 'wms.label.handler',
  remark: 'wms.label.remark',
};

const TEMPLATE_KEY = 'wms.label.template';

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
  try {
    const t = localStorage.getItem(TEMPLATE_KEY);
    // 只认存在的档名：手改 localStorage 或以后删档时不会让版式变成 undefined
    if (t && t in LABEL_TEMPLATES) out.template = t as LabelTemplateId;
  } catch {
    /* 同上 */
  }
  // 灌进 label.ts，让 build.ts / 自检只读一个地方
  setLabelTemplate(out.template);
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

/** 换版式档：写 localStorage + 灌进 label.ts + 通知订阅者（预览要立刻跟着变） */
export function setLabelTemplatePref(id: LabelTemplateId): void {
  try {
    localStorage.setItem(TEMPLATE_KEY, id);
  } catch {
    /* 记不住而已，本次会话内照样生效 */
  }
  setLabelTemplate(id);
  snapshot = { ...getLabelPrefs(), template: id };
  for (const fn of listeners) fn();
}

/** 标签与设置页共用：返回当前开关与单项写入函数 */
export function useLabelPrefs(): [LabelPrefs, (key: UserPrefKey, value: boolean) => void] {
  const prefs = useSyncExternalStore(subscribe, getLabelPrefs, getLabelPrefs);
  return [prefs, setLabelPref];
}
