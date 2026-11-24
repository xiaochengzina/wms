/**
 * 标签版式配置 —— 以后换纸张、改版式，基本只需要改这里。
 *
 * 【热敏纸注意事项】
 * 1. 热敏打印只有黑/白两色，不能用灰色文字、浅色底纹、细边框——它们会糊成一片或干脆打不出来。
 *    所以这里所有内容都是纯黑 #000，靠字号和粗细区分层次。
 * 2. 普通热敏打印机是 203dpi（约 8 点/毫米），1pt 的字大约 3 个点高。
 *    字号小于 5pt 时笔画会断，所以最小字号给到 6pt。
 * 3. 条码密度受标签宽度限制：50mm 宽打 12 位 SN 的 CODE128，每个模块约 0.28mm（约 2 个点），
 *    这已经接近能稳定识读的下限。以后换更长的 SN 或更窄的纸，优先把条码区域留宽一些。
 *
 * 【安全边距】
 * 标签纸边缘容易卷、也容易打不到，所以内容不贴边：
 * paddingMm 是四边的安全边距，条码再额外缩到内容宽度的 barcodeWidthPct，
 * 保证条码左右都不会顶到纸边。
 *
 * 换纸张尺寸：改 widthMm / heightMm（比如换成 60×40 就改 60 和 40）。
 * 改印什么内容：改 show 里的开关。
 * 觉得字太大/太小：改 fontPt。
 *
 * 注意：实际能不能对准，还要在打印机驱动里把纸张设成同样的尺寸（见 README「打印标签」一节）。
 */
export const LABEL = {
  /** 标签纸宽度（毫米） */
  widthMm: 50,
  /** 标签纸高度（毫米） */
  heightMm: 30,
  /** 四边安全边距（毫米）——热敏纸边缘容易卷，留 1.5mm 以上 */
  paddingMm: 1.6,
  /** 打印时的页边距，标签纸一般设 0 */
  pageMarginMm: 0,

  /** 印哪些内容 */
  show: {
    /** 型号（大字，一行，超长省略） */
    model: true,
    /** CPU */
    cpu: true,
    /** 显卡（没独立显卡时显示"核显"） */
    gpu: true,
    /** 内存/硬盘 */
    memory: true,
    /** 入库价 */
    price: true,
    /** 入库时间 */
    date: true,
    /** 入库人 */
    handler: true,
    /** 序列号条码 */
    barcode: true,
    /** 序列号文字（条码扫不出来时的兜底） */
    sn: true,
  },

  /** 字号（pt，1pt ≈ 0.35mm）。热敏纸最小别低于 6pt */
  fontPt: {
    model: 7,
    spec: 6,
    meta: 6,
    sn: 9,
  },

  barcode: {
    /** SN 是字母数字，CODE128 最通用，仓库手持扫码枪基本都认 */
    format: 'CODE128' as const,
    /** 条码宽度占内容宽度的百分比，居中摆放，避免顶到纸边 */
    widthPct: 96,
  },

  /** 确认入库后自动调起打印。调试阶段想手动点，改成 false */
  autoPrint: true,
};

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
