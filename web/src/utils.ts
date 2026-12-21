/** 前端通用小工具 */
// 这里用相对路径而不是 `@shared/...`：本文件被 `scripts/unit-check.test.mjs` 用 Node 直接 import，
// 而 Node 读不到 tsconfig 的 paths 别名 —— 写成别名会让整套单元测试一个都跑不起来。
import { snFromScan } from '../../src/shared/label-payload.ts';

/**
 * 解析序列号文本：支持扫码枪逐行扫入、Excel 粘贴、逗号/空格/分号分隔。
 * 统一转大写并去重，切分规则与后端 `parseSnList` 一致。
 *
 * 两处**刻意**不一样，别"顺手统一"：自家标签的二维码是混淆串（`src/shared/label-payload.ts`），
 * 这里认得出来就还原成序列号，扫标签和扫机器原厂码在界面上是同一个动作。
 * 后端那份不许还原 —— 它服务的是入库写路径，把一串密文当成序列号建进档案，
 * 等于凭空造出一台永远找不回来的机器。
 *
 * 取不出序列号的那些串会被**丢掉**：要给用户交代的地方用 `parseSnStrict`（它同时回 rejected）。
 */
export function parseSn(text: unknown): string[] {
  return parseSnStrict(text).sns;
}

/** 同上，但把"扫到了却不像序列号"的那几串一并带回来，界面好当场说清楚（而不是发出去拿个 404） */
export function parseSnStrict(text: unknown): { sns: string[]; rejected: string[] } {
  const seen = new Set<string>();
  const sns: string[] = [];
  const rejected: string[] = [];
  if (!text) return { sns, rejected };
  for (const raw of String(text).split(/[\s,;，；、\t]+/)) {
    if (!raw.trim()) continue;
    const sn = snFromScan(raw);
    if (!sn) {
      if (!rejected.includes(raw.trim())) rejected.push(raw.trim());
      continue;
    }
    if (seen.has(sn)) continue;
    seen.add(sn);
    sns.push(sn);
  }
  return { sns, rejected };
}

/**
 * 库位热度色阶：antd 官方蓝 1→6 级，越深机器越多。
 * 大屏、入库选库位、库位管理三处共用同一份，保证同一个数字在任何页面都是同一个颜色。
 */
const L0 = { bg: '#f5faff', border: '#e6f0fa', text: '#8298b8' };
const L1 = { bg: '#e6f4ff', border: '#bae0ff', text: '#0958d9' };
const L2 = { bg: '#bae0ff', border: '#91caff', text: '#0958d9' };
const L3 = { bg: '#91caff', border: '#69b1ff', text: '#002c8c' };
const L4 = { bg: '#69b1ff', border: '#4096ff', text: '#001a52' };
const L5 = { bg: '#1677ff', border: '#0958d9', text: '#ffffff' };

/** 色阶图例用的 5 档实色（不含 0 台空档） */
export const HEAT_LEGEND = [L1, L2, L3, L4, L5];

/** 一批库位台数的热度区间；0 台是空档，不参与归一，否则一个空库位就把整批压到最浅 */
export function heatRange(qtys: number[]): { min: number; max: number } {
  const pos = qtys.filter((q) => q > 0);
  if (!pos.length) return { min: 0, max: 0 };
  return { min: Math.min(...pos), max: Math.max(...pos) };
}

/**
 * 相对归一取色：按这一批库位的 min–max 把台数摊到 1~5 档。
 *
 * 原来用绝对阈值（≤2 / ≤5 / ≤10 / ≤20），是演示数据时代的产物：仓库实际有 1600 台、
 * 每个库位 120~150 台时全部落进最后一档，"颜色越深机器越多"这条编码等于没编码。
 * max === min（比如只有一个库位）时取中间档，避免整批同色又突然跳深。
 */
export function heatColor(qty: number, range: { min: number; max: number }) {
  if (qty <= 0) return L0;
  const { min, max } = range;
  if (max <= min) return L3;
  const ratio = (qty - min) / (max - min);
  // 逐档返回具名色，不写 HEAT_LEVELS[i]：开了 noUncheckedIndexedAccess 之后数组取下标是
  // `Heat | undefined`。更要紧的是旧写法在 qty 落到 [min, max] 之外时真的会取到越界下标
  // （ratio=-0.4 就是 levels[-1] → undefined），而三个调用处直接 `st.bg` —— 那是白屏不是报错。
  // 档位与旧公式 `HEAT_LEVELS[1 + min(4, floor(ratio*5))]` 逐档对齐，
  // 由 scripts/unit-check.test.mjs 的 heatColor 两条钉住。
  const step = 1 + Math.min(4, Math.floor(ratio * 5));
  if (step <= 0) return L0;
  if (step === 1) return L1;
  if (step === 2) return L2;
  if (step === 3) return L3;
  if (step === 4) return L4;
  return L5;
}

/**
 * `form.validateFields()` 的"校验没过就安静返回 null"版本。
 *
 * 直接 await 它，校验失败会变成一条**未处理的 Promise 拒绝**（控制台只报一个 `Object`，
 * 连一句人话都没有）—— 随机漫游在收货入库页点「确认入库」就是这么撞出来的
 * （平时人都是填完整了才点提交，这一下从来没人踩过）。
 *
 * 只接住 antd 的校验拒绝（带 `errorFields`），其它异常照原样抛 ——
 * 静默吞掉错误的 catch 比不接更难查。
 */
export async function validateOrNone<T>(form: { validateFields: () => Promise<T> }): Promise<T | null> {
  try {
    return await form.validateFields();
  } catch (err) {
    if (err && typeof err === 'object' && 'errorFields' in err) return null;
    throw err;
  }
}
