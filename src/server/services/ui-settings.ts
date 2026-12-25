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
import { badRequest } from '../lib/http.ts';
import { TX_OPTIONS } from './stock/shared.ts';
import { LABEL_SIZE_DEFAULT, LABEL_SIZE_RANGE, labelSizeError } from '../../shared/label-size.ts';

export interface UiSettings {
  /** 标签纸面印价格 */
  labelPrice: boolean;
  /** 标签纸面印入库人 */
  labelHandler: boolean;
  /** 标签纸面印备注（0.2.1 起默认开：备注里是掉漆/磕碰这类收货时必须看见的信息） */
  labelRemark: boolean;
  /**
   * 标签纸面印一维码（Code 128）。**关掉就是「仅二维码」那一档模板**：
   * 不画一维码，整条短边（内容宽 25.9mm）全给二维码 → 二维码从 20.5 放大到 25.625mm。
   * 2026-12-25 他要的第二张模板，落点就是这个开关（几何代码本来就支持"没条码时槽=整条短边"，
   * 做成两份模板只会让同一件事有两份真相）。
   */
  labelBarcode: boolean;
  /** 入库允许不指定库位（先收货再上架的仓库要开着它） */
  allowNoLocation: boolean;
  /**
   * 标签纸尺寸（毫米）。版式是自适应的，所以换纸只需要改这两个数 ——
   * 前提仍然是打印机驱动里把纸张设成同一个尺寸（README「打印标签」那节）。
   */
  labelWidthMm: number;
  labelHeightMm: number;
}

/** 默认值。**唯一出处**：前端与 seed 都从这里取，别在第二处再写一遍 true/false */
export const UI_DEFAULTS: UiSettings = {
  labelPrice: false,
  labelHandler: false,
  labelRemark: true,
  labelBarcode: true,
  allowNoLocation: false,
  labelWidthMm: LABEL_SIZE_DEFAULT.widthMm,
  labelHeightMm: LABEL_SIZE_DEFAULT.heightMm,
};

const KEY: Record<keyof UiSettings, string> = {
  labelPrice: 'ui.labelShow.price',
  labelHandler: 'ui.labelShow.handler',
  labelRemark: 'ui.labelShow.remark',
  labelBarcode: 'ui.labelShow.barcode',
  allowNoLocation: 'ui.inbound.allowNoLocation',
  labelWidthMm: 'ui.label.size.width',
  labelHeightMm: 'ui.label.size.height',
};

/** 哪些键是数字（其余按布尔读）。写第二份类型判断就会漂，所以列在这里 */
const NUMERIC: (keyof UiSettings)[] = ['labelWidthMm', 'labelHeightMm'];

const KEYS = Object.values(KEY);

function toBool(v: string | undefined, def: boolean): boolean {
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return def;
}

export async function getUiSettings(): Promise<UiSettings> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: KEYS } } });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const out: Record<string, boolean | number> = { ...UI_DEFAULTS };
  for (const name of Object.keys(KEY) as (keyof UiSettings)[]) {
    const raw = byKey.get(KEY[name]);
    if (NUMERIC.includes(name)) {
      const n = Number(raw);
      // 存坏过（有人直接改库）就退回默认值而不是抛 500：这一份是"读设置"，
      // 每个登录用户每次打标签都要读它，读不动等于整套打印停摆
      out[name] = Number.isFinite(n) && n > 0 ? n : UI_DEFAULTS[name];
      continue;
    }
    out[name] = toBool(raw, UI_DEFAULTS[name] as boolean);
  }
  return out as unknown as UiSettings;
}

/**
 * 局部更新：只写传上来的键。
 *
 * 不做"整份覆盖"是有意的 —— 界面上每次只翻一个开关，若把整个对象写回去，
 * 两个人同时改不同开关时后一个会把前一个的改动抹掉（读-改-写之间没有锁）。
 */
export async function saveUiSettings(patch: Partial<UiSettings>): Promise<UiSettings> {
  const entries = Object.entries(patch).filter(([, v]) => typeof v === 'boolean') as [keyof UiSettings, boolean][];
  const numbers = Object.entries(patch).filter(
    ([k, v]) => NUMERIC.includes(k as keyof UiSettings) && typeof v === 'number',
  ) as [keyof UiSettings, number][];
  if (numbers.length) {
    // 尺寸要**成对校验**：只改长边不填短边时，用当前生效的短边配上去一起判，
    // 否则"长边 100 → 45"这种改法能绕过 `长边 > 短边` 这条规则
    const now = await getUiSettings();
    const size = {
      widthMm: numbers.find(([k]) => k === 'labelWidthMm')?.[1] ?? now.labelWidthMm,
      heightMm: numbers.find(([k]) => k === 'labelHeightMm')?.[1] ?? now.labelHeightMm,
    };
    for (const [, v] of numbers) {
      if (!Number.isInteger(v)) throw badRequest('标签纸尺寸填整数毫米即可（热敏纸的刻度到不了小数）');
    }
    const bad = labelSizeError(size);
    if (bad) throw badRequest(bad);
    for (const [k, v] of numbers) {
      const lo = k === 'labelWidthMm' ? LABEL_SIZE_RANGE.widthMm : LABEL_SIZE_RANGE.heightMm;
      if (v < lo.min || v > lo.max) throw badRequest(`只能填 ${lo.min}–${lo.max}mm 之间的整数`);
    }
  }
  const all: [keyof UiSettings, string][] = [
    ...entries.map(([k, v]): [keyof UiSettings, string] => [k, v ? '1' : '0']),
    ...numbers.map(([k, v]): [keyof UiSettings, string] => [k, String(v)]),
  ];
  if (all.length) {
    await writeTx(async (tx) => {
      for (const [name, value] of all) {
        await tx.appSetting.upsert({
          where: { key: KEY[name] },
          create: { key: KEY[name], value },
          update: { value },
        });
      }
    }, TX_OPTIONS);
  }
  return getUiSettings();
}
