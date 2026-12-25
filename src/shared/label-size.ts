/**
 * 标签纸的尺寸：默认值、可改范围、以及"这两个数配不配得上现在的版式"的校验。
 *
 * 单独一份 shared 的理由和 `label-payload.ts` 一样 —— 界面输入框的上下限、服务端
 * 拒绝越界的提示、以及 `web/src/label.ts` 里的默认值必须是**同一处**，
 * 否则就是"界面放行、后端 400"那类错位（本仓库为这件事栽过好几次）。
 *
 * 版式本身是自适应的（`label-print/fit.ts` 的撑满 / 缩小 / 截断三段），
 * 所以换纸不需要改版式；需要守住的只有下面这几条几何底线。
 */

export interface LabelSize {
  /** 长边（毫米）—— 一维码的模块方向走这条边 */
  widthMm: number;
  /** 短边（毫米）—— 文字栈的高度、以及"条带 + 二维码"并排的那条边 */
  heightMm: number;
}

/**
 * 出厂默认：**80×30mm**。
 * 2026-12-25 从 100×30 改过来 —— 仓库实际用的就是 80×30 的纸（他直接要求把默认值改掉，
 * 包括设置页那个「恢复 W×H」按钮，这样新装的机器与点"恢复"都回到现场真正用的尺寸）。
 * 短边没变，所以二维码/黑条那套短边分配（25.9 = 3.5 + 1.9 + 20.5）不受影响；
 * 变的是长边：内容长从 95.9 缩到 75.9，条码能保住推荐密度（2 点）的位数从 30 位降到 23 位。
 */
export const LABEL_SIZE_DEFAULT: LabelSize = { widthMm: 80, heightMm: 30 };

/**
 * 可填范围。取的是市面热敏标签纸的常见跨度：
 * 长边 40–240mm（30×10 的小票纸到 A6 级的物流面单都进得来），
 * 短边 15–120mm（低于 15mm 连两行字加一维码都放不下，高于 120mm 已经不是"标签纸"）。
 */
export const LABEL_SIZE_RANGE = {
  widthMm: { min: 40, max: 240 },
  heightMm: { min: 15, max: 120 },
} as const;

/**
 * 校验一组尺寸。返回 `null` = 可以用；否则返回给用户看的那句话。
 *
 * 三条规则都是**版式的成立条件**，不是保守：
 * 1. 长边必须严格大于短边 —— 一维码转 90° 后模块方向走的是长边，
 *    两者相等（正方形纸）时"长边"这个概念消失，条码会被挤到短边上装不下；
 * 2. 短边至少 15mm —— 条带（条高 3.5 + 两侧空白 2×2）与二维码是**并排**放在短边方向的，
 *    低于这个数二维码只剩几毫米、扫码枪读不出来（它是"还能印"的下限，不是"好用"的下限：
 *    25mm 短边只剩 13.5mm 的二维码，手机能读、枪勉强）；
 * 3. 长边至少 60mm —— 文字栈（型号 / 配置 / SN / 时间）加上条码预算约 35mm，
 *    再短就只能靠截断收尾，标签上会缺序列号，而 SN 是这张标签存在的意义。
 */
export function labelSizeError(size: Partial<LabelSize>): string | null {
  const w = Number(size.widthMm);
  const h = Number(size.heightMm);
  if (!Number.isFinite(w) || !Number.isFinite(h)) return '长边与短边都要填数字（毫米）';
  if (w < LABEL_SIZE_RANGE.widthMm.min || w > LABEL_SIZE_RANGE.widthMm.max) {
    return `长边要在 ${LABEL_SIZE_RANGE.widthMm.min}–${LABEL_SIZE_RANGE.widthMm.max}mm 之间（现在填的是 ${w}mm）`;
  }
  if (h < LABEL_SIZE_RANGE.heightMm.min || h > LABEL_SIZE_RANGE.heightMm.max) {
    return `短边要在 ${LABEL_SIZE_RANGE.heightMm.min}–${LABEL_SIZE_RANGE.heightMm.max}mm 之间（现在填的是 ${h}mm）`;
  }
  if (w < 60) return '长边小于 60mm 时纸面放不下"型号 + 配置 + 序列号"这几行，标签会缺序列号';
  if (w <= h) return `长边（${w}mm）必须大于短边（${h}mm）—— 一维码是沿着长边排的，正方形纸放不下`;
  return null;
}

/** 一句话说明当前尺寸，界面与提示都从这儿取（别在各页各拼一遍 `100×30mm`） */
export function labelSizeText(size: LabelSize): string {
  return `${size.widthMm}×${size.heightMm}mm`;
}
