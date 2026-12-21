/**
 * 标签版式配置 —— 以后换纸张、改版式，基本只需要改这里。
 *
 * 版式来自桌面皮肤 `wms-label-print` 1.1.0：**100×30mm 纸，排版用的画布是竖版
 * 30×100，排完整体旋转 90° 折进纸里**（所以标签上的字相对纸边是横躺的）。
 * 行与行是流式排列 + `label-print/fit.ts` 的「撑满 / 缩小 / 截断」三段自适应，
 * 内容再多也不会顶出纸外。
 *
 * 【热敏纸注意事项】
 * 1. 热敏打印只有黑/白两色，不能用灰色文字、浅色底纹、细边框——会糊成一片或干脆打不出来。
 *    所以所有内容都是纯黑 #000，靠字号和粗细区分层次。
 * 2. 普通热敏打印机是 203dpi（约 8 点/毫米），1pt 的字大约 3 个点高。字号小于 5pt
 *    笔画会断；`LINES[].floor` 就是这条下限，fit 缩到 floor 仍放不下才截断。
 * 3. 条码密度受**纸短边**限制：旋转之后，一维码的模块方向落在 30mm 那条边上
 *    （内容宽 = 30 − 2×2 = 26mm）。Code 93 每字符 9 模块 + 起停校验 37 模块，
 *    26mm 里按 2 点（0.25mm）模块宽最多放 6 个字符。超过就退化成一行提示文字，
 *    见 `barcode.maxLen`。换更窄的纸要跟着调这个数。
 *
 * 【mm 数只有一处事实源】
 * 这里的数字会在建标签时写进 `:root` 的 CSS 变量（见 `label-print/build.ts` 的
 * `applyPaper`），`label.css` 里同名变量只是兜底；`@page` 也从这里生成。
 * 换纸 = 改 widthMm / heightMm 两个数字，别去 label.css 里再写一份。
 *
 * 注意：实际能不能对准，还要在打印机驱动里把纸张设成同样的尺寸（见 README「打印标签」一节）。
 */
import { encryptLabelPayload, labelPayloadText } from '@shared/label-payload';

export const LABEL = {
  /** 标签纸长边（毫米） */
  widthMm: 100,
  /** 标签纸短边（毫米） */
  heightMm: 30,
  /** 画布四边安全边距（毫米）——热敏纸边缘容易卷、也容易打不到 */
  paddingMm: 2,
  /** 行间距基准（毫米）；fit 会随整体缩放系数一起缩 */
  gapMm: 0.9,
  /** 打印时的页边距，标签纸一般设 0 */
  pageMarginMm: 0,
  /** 203dpi 的物理栅格：条码与二维码的模块宽必须是它的整数倍 */
  dotMm: 0.125,

  /**
   * 阅读方向：文字相对纸边旋转 90°，这里选往哪边转。
   * 270 = 顺时针转 90°（长边在左、字往上读），90 = 逆时针。
   * 打出来方向反了 / 上下倒了就换这一档，不用改版式。
   */
  dir: 270 as 90 | 270,

  /** 印哪些内容。型号/CPU/显卡/配置/分隔线/SN/入库时间 恒印，其余三项是设置页开关 */
  show: {
    model: true,
    cpu: true,
    /** 显卡（没独立显卡时显示"核显"） */
    gpu: true,
    /** 配置（内存/硬盘） */
    memory: true,
    sn: true,
    date: true,
    /** 价格 / 入库人 / 备注：默认不印，勾了才进版式 */
    price: false,
    handler: false,
    remark: false,
    /** 一维条码（普通扫码枪读它） */
    barcode: true,
    /** 二维码（手机扫它，内容是混淆过的序列号+价格） */
    qr: true,
    /** 二维码走混淆；关掉就是明文 `S:序列号|P:价格` */
    qrEncrypt: true,
  },

  qr: {
    /** 纠错等级：Q = 30% 损坏仍可解，热敏纸打糊了也不容易扫不出 */
    ec: 'Q' as const,
  },

  barcode: {
    /** 超过这个长度就不再生成一维码（见上面注意事项 3），改纸宽要一起改 */
    maxLen: 6,
    /** 模块宽 = 2 点 = 0.25mm，203dpi 下能稳定识读的最低值 */
    moduleDots: 2,
    /** 条高（毫米） */
    heightMm: 6.5,
  },

  /** 确认入库后自动调起打印。调试阶段想手动点，改成 false */
  autoPrint: true,

  /**
   * 一次打印作业最多塞几张标签。
   *
   * 批量入库一次可能上百台，**每张标签都要弹一次打印确认框**是旧引擎（一张一次
   * `window.print()`）留下的毛病；现在整批进一个作业、只弹一次。但一个作业也不能无限大：
   * 一张标签约 700 个 SVG 节点（二维码 ~420 + 条码 ~90 + 文本行），几百张就是几十万节点，
   * 浏览器在"生成打印流"那一步会卡住甚至丢页 —— 丢页的表现是"打了 100 张出来 87 张"，
   * 比多弹几个框严重得多。所以超过这个数就分批，每批一个作业。
   * 数字由 `.artifacts/print-chunk` 那轮实测定，改之前先重测。
   */
  printChunkMax: 50,
};

export type LabelShow = typeof LABEL.show;

export interface LabelData {
  sn: string;
  /** 型号（商品名称） */
  model: string;
  /** CPU */
  cpu?: string | null;
  /** 显卡；空 = 核显 */
  gpu?: string | null;
  /** 内存，如 16G */
  ram?: string | null;
  /** 硬盘，如 512G */
  disk?: string | null;
  /** 入库时间（ISO 或 Date），显示规则见 formatLabelTime */
  inboundAt?: string | Date | null;
  /** 入库人 */
  handler?: string | null;
  /** 入库价（元） */
  priceYuan?: number | null;
  /** 备注（跟着机器走），勾了「纸面印备注」才上纸 */
  remark?: string | null;
}

export interface LabelLine {
  key: string;
  /** 基准字号 pt */
  base: number;
  /** 自动撑满时长到多大为止 */
  max: number;
  /** 单行放不下时，缩到这个字号就改为换行 */
  wrap: number;
  /** 最小字号 */
  floor: number;
  bold: boolean;
  /** 受设置开关控制，关掉的整行不进版式 */
  optional?: 'price' | 'handler' | 'remark';
}

/**
 * 标签上的一行（竖版 30×100 坐标，自上而下流式排列）。
 * 加字段只动这个数组 + LabelData 的取数，fit 会自动把新行纳入缩放与截断。
 */
export const LINES: (LabelLine | { divider: true })[] = [
  { key: 'model', base: 12, max: 20, wrap: 8, floor: 6, bold: true },
  { key: 'cpu', base: 10, max: 16, wrap: 7.5, floor: 6, bold: true },
  { key: 'gpu', base: 10, max: 16, wrap: 7.5, floor: 6, bold: true },
  { key: 'memory', base: 11.5, max: 18, wrap: 8, floor: 6, bold: true },
  { divider: true },
  { key: 'sn', base: 10.5, max: 15, wrap: 7.5, floor: 6, bold: false },
  { key: 'price', base: 10.5, max: 15, wrap: 7.5, floor: 6, bold: false, optional: 'price' },
  { key: 'date', base: 9, max: 13, wrap: 7, floor: 5.5, bold: false },
  { key: 'handler', base: 9, max: 13, wrap: 7, floor: 5.5, bold: false, optional: 'handler' },
  { key: 'remark', base: 9, max: 13, wrap: 7, floor: 5.5, bold: false, optional: 'remark' },
];

export const FONT_SANS = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif';
export const FONT_MONO = '"Cascadia Mono", Consolas, "Courier New", monospace';

/** 一维码内容 = 序列号本身（只做大小写与字符集归一，不截位、不拼前缀） */
export function barcodeText(sn: string): string {
  return String(sn || '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}

/**
 * 二维码内容：只放序列号与价格，自描述键值格式（见 `src/shared/label-payload.ts`）。
 * 价格在这里放**数字原文**（不带 ¥ 与千分位），纸面那一行才用 formatMoney 显示。
 */
export function qrText(sn: string, priceYuan?: number | null): string {
  const plain = labelPayloadText(sn, priceYuan == null ? '' : String(priceYuan));
  return LABEL.show.qrEncrypt ? encryptLabelPayload(plain) : plain;
}

/**
 * 统一的"入库时间"显示：
 * - 今天的单子显示到分钟（2026-11-24 15:32）
 * - 补录的历史单只显示日期（2026-11-20），不编造时间
 */
export function formatLabelTime(input?: string | Date | null): string {
  if (!input) return '';
  // "2026-11-20" 这种纯日期按本地零点解析，避免被当成 UTC 而错一天
  const d =
    typeof input === 'string'
      ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(input) ? `${input}T00:00:00` : input)
      : input;
  if (Number.isNaN(d.getTime())) return '';

  const p = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const isToday = d.toDateString() === new Date().toDateString();
  return isToday ? `${date} ${p(d.getHours())}:${p(d.getMinutes())}` : date;
}

/** 金额显示：3800 → ¥3,800；3800.5 → ¥3,800.50 */
export function formatMoney(yuan?: number | null): string {
  if (yuan == null || !Number.isFinite(Number(yuan))) return '';
  return (
    '¥' +
    Number(yuan).toLocaleString('zh-CN', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    })
  );
}
