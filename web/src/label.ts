/**
 * 标签版式配置 —— 以后换纸张、改版式，基本只需要改这里。
 *
 * 版式来自桌面皮肤 `wms-label-print` 1.1.0，出厂纸 **80×30mm**（2026-12-25 从 100×30 改成现场实际用的尺寸；
 * 尺寸本身在设置页可改，见 `@shared/label-size`）。排版用的画布是竖版 **短边×长边**（80 纸就是 30×80），
 * 排完整体旋转 90° 折进纸里**（所以标签上的字相对纸边是横躺的）。
 * 行与行是流式排列 + `label-print/fit.ts` 的「撑满 / 缩小 / 截断」三段自适应，
 * 内容再多也不会顶出纸外。
 *
 * 【热敏纸注意事项】
 * 1. 热敏打印只有黑/白两色，不能用灰色文字、浅色底纹、细边框——会糊成一片或干脆打不出来。
 *    所以所有内容都是纯黑 #000，靠字号和粗细区分层次。
 * 2. 普通热敏打印机是 203dpi（约 8 点/毫米），1pt 的字大约 3 个点高。字号小于 5pt
 *    笔画会断；`LINES[].floor` 就是这条下限，fit 缩到 floor 仍放不下才截断。
 * 3. 一维码是**自身转 90°** 排的（2026-12-22 从横放改过来的，别再改回去）：模块方向走纸的长边
 *    （内容长 99.9 − 2×2 = 95.9mm，画布按打印盒子排），短边只吃 7.4mm —— 那是 `.bar-rot` 盒子给的
 *    「条高 3.5 + 两侧空白 2×1.9」，SVG 本身只画 3.5mm 高的条（ANSI 的静区要求只在条码
 *    两端的扫描方向，条高那两个方向不需要；空白是给旁边文字与二维码的呼吸位）。
 *    横放时模块方向落在 26mm 的短边上：Code 93 每字符 9 模块、起停 + 双校验符再占 46 模块，
 *    2 点（0.25mm）下 **26mm 只装得下 6 个字符**（含静区已是 27.75mm，早就超了）——
 *    旧版 `maxLen: 6` 就是这么来的，它是几何上限，不是保守策略。
 *    现在能放多少位**不写死**，也不跟文字抢同一段长度（他 2026-12-25 把算法讲了一遍：
 *    "先当条形码没有一样先排版，然后插入条形码，只挤占会影响的元素文字排版空间"）：
 *    条码**绝对定位钉在纸的远端那一条带**里，长度几乎可以给到整条长边 —— 文字不是必须通宽，
 *    与带子相交的行会让宽到二维码那一栏、跟条码并排站着（他同一天又指出"此时长度空间还没有
 *    用完，还可以继续挤占"，上一版写死的"至少留 25mm 通宽文字"因此删掉了：正是它让
 *    22 位白白从 2 点掉到 1 点）。所以点宽只看纸（Code 128 = 固定 35 模块 + 每字符 11 模块）：
 *    2 点（0.25mm）装得进长边就给 2 点，**实测出厂的 80×30 上到 23 位仍是 2 点**（74.5mm）、
 *    100×30 上是 30 位、60×30 上是 15 位 —— 上限是现算的（长边 − 行距 − 文字**能缩到**多小
 *    之后仍塞不进的那段），不是写死的位数表；连 1 点都装不进长边、或超过 `barcode.maxLen`
 *    （30 = 实际最长 18 位 + 余量）时，退化成一行提示文字 —— 这条路径必须有，别删。
 *    黑条**末端静区取消**（`barcode-svg.ts` 的 `endQuietMm: 0`）：那一头本来就是 2mm 空白纸边，
 *    留着只会把黑条往回顶、与二维码尾边对不齐（他 2026-12-25 要的"右静区取消，对齐到二维码
 *    一条线上"）；首端静区保留（2 点 2.5mm / 1 点 1.25mm），那一头挨着文字、也是激光进枪的一侧。
 *    默认码制选 Code 128 是因为**很多廉价激光枪默认不开 Code 93**，而 128 默认就开。
 *    二维码与条码**共用短边那一段**（25.9 = 黑条 3.5 + 间距 1.9 + 槽 20.5，正好分完）：
 *    版本锁在 `LABEL.qr.fixedVersion` = v6（41 模块 × 0.5mm）→ **恒定 20.5mm**，
 *    既不随 SN 长短跳、也不随点宽降（黑条占宽就是条高，与点宽无关）。
 *    他这条是先要"最大的固定尺寸（小了就扩大，大了就缩小）"，再要"黑条贴到内容边上、
 *    多出来的空间给二维码，间距不变" —— 两句合起来正好是 20.5。关掉「纸面印条形码」
 *    那一档模板时没有黑条，槽 = 整条内容宽 → 二维码 25.625mm。
 *    载荷超过 v6-Q 的 74 字节（约 32 位以上的 SN）时自动升版本，码跟着缩小。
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
  /** 标签纸长边（毫米）—— 出厂默认 80（真值在设置页，`@shared/label-size` 的 `LABEL_SIZE_DEFAULT`） */
  widthMm: 80,
  /** 标签纸短边（毫米） */
  heightMm: 30,
  /**
   * 打印页面盒子比纸小的量（毫米）。防 Chrome 把边缘压线当成"还有内容"挤到下一页，
   * 见 `label-print/label.css`。它同时是**内容框尺寸的一部分**（`build.ts` 用它算二维码槽），
   * 所以只许有这一份。
   */
  pageShrinkMm: 0.1,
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
    /** 价格 / 入库人：默认不印，勾了才进版式；备注 0.2.1 起默认开 */
    price: false,
    handler: false,
    remark: true,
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
    /**
     * **固定版本 = 6（41×41 模块）→ 恒定 20.5mm**，不是"能装下的最小版本"。
     *
     * 2026-12-25 他要二维码给一个**最大的固定尺寸**（"小了就扩大，大了就缩小"）：
     * 按载荷选版本时，8 位 SN 是 v3 → 18.125mm、18 位是 v4 → 16.5mm，同一摞标签上的码
     * 大小不一，贴出来一眼就看得到。锁版本之后模块宽 0.5mm（= 4 个点，仍在 203dpi 栅格上）
     * → 尺寸恒定，而且**正好等于槽宽**（短边 25.9 = 黑条 3.5 + 间距 1.9 + 槽 20.5）。
     *
     * 中间试过锁 v5（18.5mm）来换更宽的间距，但他随后指出"黑条离内容区还有距离，
     * 贴上去把空间给二维码、间距不变" —— 三段正好分完，就不必再牺牲尺寸。
     * 载荷超过 v6-Q 的 74 字节（约 32 位以上的 SN）时循环自动往上找版本，码跟着缩小。
     */
    fixedVersion: 6,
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

export interface BarcodeCfg {
  /**
   * 码制固定 Code 128：**很多廉价激光枪默认不开 Code 93**（要扫说明书上的设置码才启用），
   * 而 Code 128 几乎总是默认开启 —— 这是客户反馈"扫不出来"的直接结论。
   */
  symbology: 'code128';
  /** 超过这个位数就不生成一维码，只印一行提示。30 = 实际最长 18 位 + 余量 */
  maxLen: number;
  /** 首选模块宽 = 几个点（2 点 = 0.25mm，203dpi 下能稳定识读的推荐值） */
  moduleDots: number;
  /** 2 点腾不出长度时降到它（1 点 = 0.125mm，低于 ANSI 的 0.191mm 建议但印得出来） */
  minModuleDots: number;
  /** 条高（毫米）。3.5mm 按"激光是一条线扫过去"定的；ANSI 建议手持枪最低 6.35mm，偏矮 */
  heightMm: number;
  /** 一维码自身转 90°，长度沿纸长边（旧版横放档已在 0.2.1 删除） */
  alongLongEdge: true;
  /**
   * 黑条与二维码（以及**文字块与码组**）之间留多少：**1.9mm**。
   * 后者由 `fit.ts` 的撑满逻辑保证：空白只摊在行与行之间，最后一个间隔固定成这个数
   * （否则两档模板的"文字→二维码"距离会随剩余空白浮动，实测差 0.8mm）。
   * 黑条**靠纸边那一侧不留空白**，直接贴到内容边上 —— 他 2026-12-25："应该贴到内容区边上去，
   * 把多出来的空间给二维码（条形码与二维码间距不变，两个码都正好有一边贴在内容区边上，
   * 空间就不浪费了）"。于是短边 25.9 被正好分光：黑条 3.5 + 间距 1.9 + 二维码槽 20.5。
   */
  gapToQrMm: number;
}

/**
 * 唯一的**几何**版式（2026-12-22 定，随 0.2.1）。
 *
 * 曾经有第二档「旧版（横放）」：一维码沿短边横放，2 点下最多 6 位。删它的理由是 ——
 * 那一档唯一价值是"和已贴出去的旧标签一致"，而**旧标签照样能扫**：相机候选里仍含
 * CODE_93，二维码的解码也与打印档无关。留着只是让设置页多一个没人该选的分支。
 *
 * 2026-12-25 他加了第二张模板，但它**不是第二个几何档**：设置里把「纸面印条形码」关掉，
 * 就是同一套排版少画一个元素 —— `show.barcode=false` 时 `layoutCodes` 不建条码，
 * 二维码槽自动变成整条内容宽（25.9 → 二维码 25.625mm，v6 的模块宽从 0.5 涨到 0.625）。
 * 之所以做成开关而不是两份模板代码：同一件事（内边距、字号自适应、纸尺寸、载荷）
 * 有第二份实现就一定会漂 —— 与上面删掉"横放档"是同一条理由。
 */
export const LABEL_LAYOUT: { paddingMm: number; barcode: BarcodeCfg } = {
  /**
   * 2mm 安全边距（他 2026-12-25 定为**强制要求**：热敏纸边缘容易卷、也容易打不到）。
   * 短边 30 − 2×2 = 25.9（再减画布与打印盒子的 0.1mm 取整）正好被分完：
   * 黑条 3.5 + 间距 1.9 + 二维码槽 20.5，两个码各有一边贴在内容边上，没有白留。
   */
  paddingMm: 2,
  barcode: {
    symbology: 'code128',
    maxLen: 30,
    moduleDots: 2,
    minModuleDots: 1,
    heightMm: 3.5,
    alongLongEdge: true,
    gapToQrMm: 1.9,
  },
};

/** 取当前版式（函数形式保留，是为了让 build.ts 与自检只读一个入口） */
export function labelTemplate(): { paddingMm: number; barcode: BarcodeCfg } {
  return LABEL_LAYOUT;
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
 * 标签上的一行（竖版画布坐标：短边为宽、长边为高，自上而下流式排列）。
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
 * 一维码在**短边方向**吃掉多宽 = **条高 3.5mm**，不含任何空白。
 *
 * 黑条靠纸边那一侧**贴着内容边**（安全边距之外不再白留），另一侧与二维码/文字之间留
 * `gapToQrMm` = 1.9mm。这两条都是他 2026-12-25 提的："应该贴到内容区边上去，把多出来的
 * 空间给二维码（间距不变，两个码都正好有一边贴在内容区边上，空间就不浪费了）"。
 * 于是短边 25.9 正好分光：黑条 3.5 + 间距 1.9 + 二维码槽 20.5。
 *
 * 历史上这里还算过"两侧各 2.5 / 各 2 / 各 1.9 的呼吸位"（把 ANSI 静区错加在条高方向），
 * 那些都是白留 —— ANSI 的静区在条码**两端**，已经算进 `totalMm`。
 * `label-print/build.ts` 用它算二维码槽宽与让宽元素的可用宽，
 * `scripts/label-shot.mjs` 用它算"短边装不装得下"—— 同一件事不许有第二份算法。
 */
export function barcodeBandMm(cfg: BarcodeCfg = labelTemplate().barcode): number {
  return cfg.heightMm;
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
