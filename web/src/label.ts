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
 * 3. 一维码能放多少位，取决于**它的模块方向落在纸的哪条边**（2026-12-22 改过一次，别再改回去）：
 *    - 横着排（模块方向 = 短边，内容宽 30 − 2×1.5 = 27mm）：Code 93 每字符 9 模块、起停+双校验符
 *      再占 46 模块，2 点（0.25mm）模块宽下 **27mm 只装得下 6 个字符**（含静区已是 27.75mm，
 *      靠安全边距吸收）。这就是旧版 `maxLen: 6` 的由来 —— 它是几何上限，不是保守策略。
 *    - 现在：一维码**自身转 90°**，模块方向改走长边（内容长 100 − 2×1.5 = 97mm），
 *      短边方向只吃「条高 + 上下静区」= 3.5 + 2×2.5 = 8.5mm，与二维码相加仍在 27mm 内。
 *      长边能放多少位由 `barcodeMaxLen(cfg, 预算)` 反解：给一维码留 62mm（97 减掉文字栈约 35）
 *      → **Code 128 = 17 位**（每字符 11 模块）、Code 93 = 20 位（每字符 9 模块）。
 *      默认档选 Code 128 是因为**很多廉价激光枪默认不开 Code 93**，而 128 默认就开。
 *      再长就退化成一行提示文字（见 `barcode.maxLen`）——那条路径仍然必须有，别删。
 *      `label-check` 用 17 位与 18 位各跑一遍钉住这个数：17 必须画得出、18 必须退化。
 *    二维码大小由短边剩余决定：27 − 8.5 = 18.5mm 的槽，按 0.125mm 栅格取整后 **18.125mm**
 *    （真 payload 是 v3 = 29 模块 → 模块宽 0.625mm = 5 点，手机与扫码枪都够）。
 *    下一档要 21.75mm 的槽，等于把条高压到 0.25mm —— 所以 18.125mm 是这条布局的上限。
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
  /**
   * 一维码与二维码的版式档。**纸的长/短边不变、文字方向不变**，变的是一维码怎么摆、
   * 由此腾出多少短边给二维码。设置页「标签打印」里可切，选择存在这台浏览器
   * （`label-print/prefs.ts`）—— 它属于"我这台打印机/这把枪"的偏好，不是业务事实。
   * 两档的数字见下面 `LABEL_TEMPLATES`。
   */
  template: 'full' as LabelTemplateId,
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

/** 一维码的几何参数（每档一份，见 `LABEL_TEMPLATES`） */
export interface BarcodeCfg {
  /**
   * 码制。`code128` 是默认：**很多廉价激光枪默认不开 Code 93**（要在说明书里扫设置码才启用），
   * 而 Code 128 几乎总是默认开启 —— 客户反馈"扫不出来"最常见的原因就是这个，与打印质量无关。
   * 代价：Code 128 每字符 11 模块（Code 93 是 9），同宽度下少放约 3 个字符。
   */
  symbology: 'code93' | 'code128';
  /**
   * 超过这个位数就不生成一维码，只印一行提示。
   * 叠放档 = 30（他 2026-12-22 要的余量；实际最长 18 位）。
   */
  maxLen: number;
  /** 首选模块宽 = 几个点（2 点 = 0.25mm，203dpi 下能稳定识读的推荐值） */
  moduleDots: number;
  /**
   * 位数多到首选宽度放不下时降到的模块宽（1 点 = 0.125mm）。
   * 低于 ANSI 对 203dpi 的 0.191mm 建议，所以只在"否则整条码都印不出来"时才用 ——
   * 宁可给一条难扫一点的码，也不要一行"未生成条码"的提示。
   */
  minModuleDots?: number;
  /** 首选宽度能容纳的最大位数（超过就降到 `minModuleDots`），由 `barcodeMaxLen` 按预算算 */
  denseLenLimit?: number;
  /** 条高（毫米） */
  heightMm: number;
  /** true = 一维码自身转 90°，长度沿纸长边；false = 旧版横放（模块方向落在短边上） */
  alongLongEdge: boolean;
  /** 与二维码之间的额外间距（毫米）。0 是有意的：静区本身就是间隔 */
  gapToQrMm: number;
}

export interface LabelTemplate {
  id: LabelTemplateId;
  /** 设置页与自检都直接显示这两句，别再抄第二份 */
  name: string;
  desc: string;
  /** 画布四边安全边距（毫米）——热敏纸边缘容易卷、也容易打不到 */
  paddingMm: number;
  barcode: BarcodeCfg;
}

/** 档名是死的（设置页与 localStorage 里存的就是它），别用 keyof 反推——那会和下面的 satisfies 成环 */
export type LabelTemplateId = 'full' | 'classic';

/**
 * 两档版式。**纸 100×30 与文字方向都不变**，差别只在一维码怎么摆，
 * 以及由此腾出多少短边给二维码（几何账见文件头注意事项 3）。
 */
export const LABEL_TEMPLATES = {
  /**
   * 完整 SN 档（2026-12-22 起为默认）：一维码转 90° 走长边，短边只吃「条高 + 上下静区」，
   * 于是 17 位 SN 与 18.125mm 的二维码能同张共存。
   * 条高 3.5mm 是按"激光是一条线扫过去，条短也读得出"定的；
   * 但客户反馈不好扫之后要记住：ANSI 对手持枪的建议最低条高是 6.35mm，3.5mm 偏矮。
   */
  full: {
    id: 'full',
    name: '完整 SN（转 90°）',
    desc: '一维码横躺在长边方向，Code 128 最多 20 位；二维码约 18mm。枪默认就能读',
    paddingMm: 1.5,
    /**
     * `symbology: 'code128'` 是客户反馈"扫不出来"的直接结论：**很多廉价激光枪默认不开 Code 93**
     * （要扫说明书上的设置码才启用），而 Code 128 几乎总是默认开启。
     * 20 而不是公式给的 17：公式按"文字栈 35mm"算，但 `fit.ts` 会把文字缩到
     * 下限（6pt）来给条码让路，实测 20 位（含静区 71mm）仍然放得下且不截断。
     * `label-check` 用他实际最长的两个号（18 位、15 位）+ 21 位各跑一遍钉住这个数。
     */
    barcode: {
      symbology: 'code128',
      /**
       * 30 = 他 2026-12-22 要的余量（实际最长 18 位）。
       * ≤20 位用 2 点（0.25mm，推荐密度，实测不截断文字）；
       * 21~30 位自动降到 1 点（0.125mm，低于 ANSI 建议但印得出来）；
       * >30 位才退化成一行提示。`label-check` 用 18 / 20 / 25 / 30 / 31 位各跑一遍钉住这套边界。
       */
      maxLen: 30,
      moduleDots: 2,
      minModuleDots: 1,
      denseLenLimit: 20,
      heightMm: 3.5,
      alongLongEdge: true,
      gapToQrMm: 0,
    },
  },
  /**
   * 旧版档：一维码横放（模块方向落在 30mm 短边上），2 点模块宽最多 6 位，超了只剩一行提示。
   * 保留它有两个真实用途：拿旧纸/旧模板对版，以及**不勾一维码时二维码能占满短边（26mm）**。
   * 码制仍是 Code 93 —— 这一档存在的意义就是"和已经贴出去的旧标签一致"，换码制就没意义了。
   */
  classic: {
    id: 'classic',
    name: '旧版（横放）',
    desc: '一维码沿短边横放（Code 93），SN 超过 6 位只印提示；关掉一维码时二维码最大',
    paddingMm: 2,
    barcode: { symbology: 'code93', maxLen: 6, moduleDots: 2, heightMm: 6.5, alongLongEdge: false, gapToQrMm: 2.5 },
  },
} as const satisfies Record<LabelTemplateId, LabelTemplate>;

/**
 * 当前生效的版式档。
 *
 * 状态放在这里而不是 prefs.ts：`build.ts` 与自检都只读它，而 prefs 要负责持久化，
 * 让 label.ts 反过来 import prefs 会成环。所以 prefs 在启动与改动时调 `setLabelTemplate`
 * 把选择灌进来（`label-print/prefs.ts`）。
 */
let activeTemplate: LabelTemplateId = LABEL.template;

export function labelTemplate(): LabelTemplate {
  return LABEL_TEMPLATES[activeTemplate];
}

export function setLabelTemplate(id: LabelTemplateId): void {
  if (!LABEL_TEMPLATES[id]) return;
  activeTemplate = id;
}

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
 * 一维码在**短边方向**吃掉多宽 = 条高 + 上下静区。
 * 静区按 ANSI 的 max(10X, 25% 条高)：2 点模块宽下 10X = 2.5mm，比 25% 条高（0.875mm）大，
 * 所以 `full` 档是 3.5 + 2×2.5 = 8.5mm。`label-print/build.ts` 用它算二维码槽宽，
 * `scripts/label-shot.mjs` 用它算"短边装不装得下"—— 同一件事不许有第二份算法。
 */
export function barcodeBandMm(cfg: BarcodeCfg = labelTemplate().barcode): number {
  return +(cfg.heightMm + 2 * barcodeQuietMm(cfg)).toFixed(3);
}

/**
 * 一维码两端的静区（毫米）= ANSI 的 max(10X, 25% 条高)。
 * 叠放档里二维码要**让开这一段**才能和第一条黑条起笔齐平
 * （他 2026-12-22 实机看图提的就是这个：两者各贴各的边，看着是歪的）。
 */
export function barcodeQuietMm(cfg: BarcodeCfg = labelTemplate().barcode): number {
  return Math.max(10 * cfg.moduleDots * LABEL.dotMm, 0.25 * cfg.heightMm);
}

/**
 * 按位数选模块宽：≤ `denseLenLimit` 用首选宽度（2 点，好扫），
 * 更长的降到 `minModuleDots`（1 点，能印但更难扫），再长就交给调用方退化。
 *
 * 为什么这样切：Code 128 的 30 位在 2 点下要 96.25mm，等于把整条 100mm 长边全给条码，
 * 文字与二维码无处安放；降到 1 点只要 50.6mm。真实序列号最长 18 位（2 点区，63.25mm），
 * 所以**这台机器实际打出来的码仍然是好扫的 2 点**，30 位只是"再长也不至于印不出"的兜底。
 */
export function barcodeDotsFor(cfg: BarcodeCfg, len: number): number {
  if (cfg.minModuleDots && cfg.denseLenLimit && len > cfg.denseLenLimit) return cfg.minModuleDots;
  return cfg.moduleDots;
}

/**
 * 一维码最多能编几个字符 —— 由几何反解，不是拍脑袋：
 * - Code 93：总模块 = 46（起停 + 双校验符）+ 9 × 位数
 * - Code 128：总模块 = 35（起始 + 校验 + 终止 13）+ 11 × 位数
 * 占宽 = 总模块 × 模块宽 + 两端静区，反解 `n = (⌊(预算 − 2×静区)/模块宽⌋ − 常数) / 每字符模块`。
 *
 * 叠放档给一维码的预算是 **62mm**（长边 97 减掉文字栈约 35）→ Code 128 得 **17 位**、
 * Code 93 得 20 位。旧版横放档按公式只有 4 位，但实测 6 位（27.75mm）能被两侧安全边距吸收，
 * 所以那一档保留经验值 6 —— 它本来就不是给人装长 SN 用的。
 */
export function barcodeMaxLen(cfg: BarcodeCfg, budgetMm: number): number {
  const x = cfg.moduleDots * LABEL.dotMm;
  const quiet = barcodeQuietMm(cfg);
  const usable = Math.floor((budgetMm - 2 * quiet) / x);
  const [fixed, perChar] = cfg.symbology === 'code128' ? [35, 11] : [46, 9];
  return Math.max(1, Math.floor((usable - fixed) / perChar));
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
