/**
 * 界面偏好（服务端一份，跟着系统走而不是跟着某台电脑走）。
 *
 * 为什么放服务端而不是浏览器 localStorage：这几项决定的是**这台仓库怎么作业**
 * （标签上多印哪几行、收货时允不允许先不入架），不是某个人的口味。
 * 存在浏览器里的后果是"换台电脑一切回到默认"—— 同一批标签在一台机器上印得出备注、
 * 在另一台上印不出，而这种差异没人会怀疑到设置上（2026-12-22 他要求移过来）。
 *
 * 存的是 `AppSetting`（key/value），与备份/审计那些设置同一张表 —— 不需要新迁移。
 * 值一律存 `'1'` / `'0'`：这一列是字符串，写成 `true` 再 JSON.parse 会得到另一套真值语义。
 *
 * 读：登录即可（打标签、入库页每个人都要读它）；写：`setting:write`（管理员 / 主管）。
 * 也就是说这是**全局一份**，不是每人一份 —— 与"这台仓库怎么作业"的语义一致，
 * 代价是仓管自己改不了（他 2026-12-22 的取舍）。
 */
import { prisma, writeTx } from '../db.ts';
import { TX_OPTIONS } from './stock/shared.ts';

export interface UiSettings {
  /** 标签纸面印价格 */
  labelPrice: boolean;
  /** 标签纸面印入库人 */
  labelHandler: boolean;
  /** 标签纸面印备注（0.2.1 起默认开：备注里是掉漆/磕碰这类收货时必须看见的信息） */
  labelRemark: boolean;
  /** 入库允许不指定库位（先收货再上架的仓库要开着它） */
  allowNoLocation: boolean;
}

/** 默认值。**唯一出处**：前端与 seed 都从这里取，别在第二处再写一遍 true/false */
export const UI_DEFAULTS: UiSettings = {
  labelPrice: false,
  labelHandler: false,
  labelRemark: true,
  allowNoLocation: false,
};

const KEY: Record<keyof UiSettings, string> = {
  labelPrice: 'ui.labelShow.price',
  labelHandler: 'ui.labelShow.handler',
  labelRemark: 'ui.labelShow.remark',
  allowNoLocation: 'ui.inbound.allowNoLocation',
};

const KEYS = Object.values(KEY);

function toBool(v: string | undefined, def: boolean): boolean {
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return def;
}

export async function getUiSettings(): Promise<UiSettings> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: KEYS } } });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const out = { ...UI_DEFAULTS };
  for (const name of Object.keys(KEY) as (keyof UiSettings)[]) {
    out[name] = toBool(byKey.get(KEY[name]), UI_DEFAULTS[name]);
  }
  return out;
}

/**
 * 局部更新：只写传上来的键。
 *
 * 不做"整份覆盖"是有意的 —— 界面上每次只翻一个开关，若把整个对象写回去，
 * 两个人同时改不同开关时后一个会把前一个的改动抹掉（读-改-写之间没有锁）。
 */
export async function saveUiSettings(patch: Partial<UiSettings>): Promise<UiSettings> {
  const entries = Object.entries(patch).filter(([, v]) => typeof v === 'boolean') as [keyof UiSettings, boolean][];
  if (entries.length) {
    await writeTx(async (tx) => {
      for (const [name, value] of entries) {
        await tx.appSetting.upsert({
          where: { key: KEY[name] },
          create: { key: KEY[name], value: value ? '1' : '0' },
          update: { value: value ? '1' : '0' },
        });
      }
    }, TX_OPTIONS);
  }
  return getUiSettings();
}
