/**
 * 解析从 Excel 复制的一行入库数据。
 *
 * 列顺序（以制表符分隔，Excel 复制单元格默认就是制表符）：
 *  1 入库日期   2 型号   3 CPU   4 显卡(可空)   5 内存/硬盘(如 16+512)
 *  6 入库价格   7 SN     8 入库人   9~11 空列   12 备注
 *
 * 前后端共用这一份规则：前端用它即时预览，后端用它落库，保证"看到的"和"存进去的"一致。
 */
import { readLabelCode } from './label-payload.ts';

export interface PastedRow {
  raw: string;
  /** YYYY-MM-DD */
  date: string | null;
  model: string;
  cpu: string;
  gpu: string;
  ram: string;
  disk: string;
  /** 元 */
  costYuan: number | null;
  sn: string;
  handler: string;
  remark: string;
  /** 解析出的问题，前端直接展示 */
  issues: string[];
}

/**
 * 按列切分。
 * 只认制表符：Excel 复制单元格时一定是制表符分隔。
 * 故意不做"连续空格"兜底——空单元格在空格分隔下会消失，整行数据会静默左移，
 * 把别人的名字当成序列号存进库里。宁可报错让人重粘。
 */
function splitCells(raw: string): string[] {
  const text = raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '').trim();
  if (!text) return [];
  return text.split('\t').map((c) => c.trim());
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toDate(y: number, m: number, d: number): string | null {
  if (!y || !m || !d) return null;
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** 支持 2026-11-20 / 2026/11/20 / 2026.11.20 / 2026年11月20日 / 11/20/2026 / Excel 日期序列号 */
export function parseDateCell(input: string): string | null {
  const s = (input ?? '').trim();
  if (!s) return null;

  let m = s.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (m) return toDate(Number(m[1]), Number(m[2]), Number(m[3]));

  m = s.match(/^(\d{1,2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{4})/);
  if (m) return toDate(Number(m[3]), Number(m[1]), Number(m[2]));

  // Excel 内部序列号（万一单元格格式没转成文本）
  if (/^\d{5}$/.test(s)) {
    const ms = (Number(s) - 25569) * 86400000;
    const d = new Date(ms);
    return toDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return toDate(d.getFullYear(), d.getMonth() + 1, d.getDate());
  return null;
}

/** 价格：去掉货币符号、千分位、单位 */
export function parseMoneyCell(input: string): number | null {
  const s = (input ?? '').trim();
  if (!s) return null;
  const cleaned = s.replace(/[¥￥$,\s]/g, '').replace(/元$/, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * 解析"内存/硬盘"这一列。
 *
 *   "16+512"      → { ram: "16G",  disk: "512G" }
 *   "16G+512G"    → { ram: "16G",  disk: "512G" }
 *   "16+512+1T"   → { ram: "16G",  disk: "512G+1T" }   ← 双硬盘，第二块也保留
 *   "32"          → { ram: "32G",  disk: "" }
 *
 * 注意：第三段及以后（第二块硬盘、独立缓存盘之类）**全部并进 disk**，
 * 不能丢 —— 早期版本只取前两段，"16+512+1T" 里的 1T 会被静默吃掉。
 */
export function parseMemoryCell(input: string): { ram: string; disk: string } {
  const s = (input ?? '').replace(/\s/g, '').replace(/＋/g, '+');
  if (!s) return { ram: '', disk: '' };

  // 纯数字补上 G，带单位的原样保留（1T / 512G / 2TB 都不动）
  const norm = (x: string) => (/^\d+$/.test(x) ? `${x}G` : x);
  const parts = s.split('+').filter(Boolean);
  if (parts.length === 0) return { ram: '', disk: '' };

  return {
    // parts 已 filter(Boolean) 且上面挡过 length===0，但类型上仍可能是 undefined；
    // 这里补 `?? ''` 而不是断言，是因为这个函数的契约就是"任何输入都不抛"
    ram: norm(parts[0] ?? ''),
    disk: parts.slice(1).map(norm).join('+'),
  };
}

/**
 * 把整段粘贴文本切成「一行一台」。
 *
 * 必须认双引号：Excel 里用 Alt+Enter 换过行的单元格，复制出来是
 *   "16G+512G↵SSD"
 * 这种带引号的跨行文本。不认引号的话一行会被劈成两行 —— 前半截只有型号/CPU/显卡，
 * 价格与序列号整段跑到下一行去，表现是"除了第一行，后面的行都少半截"，
 * 而且**每一行都会跟着错位**（把上一行别人的名字当成自己的 SN）。
 * 空行与只有空白/制表符的行丢掉，不占行号。
 */
export function splitPastedLines(text: string): string[] {
  const src = (text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\u3000/g, ' ');
  const out: string[] = [];
  let line = '';
  // `cell` 只记"这一格到目前为止有没有实际内容"，用来判断一个双引号是不是"整格被 Excel 加了引号"
  let cell = '';
  let quoted = false;

  const flush = () => {
    if (line.replace(/[\s\t]/g, '')) out.push(line);
    line = '';
    cell = '';
    quoted = false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? '';
    if (ch === '\n' && !quoted) {
      flush();
      continue;
    }
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          line += '"'; // 成对的双引号是转义，落回内容里只留一个
          i++;
        } else quoted = false; // 收尾的那对引号是标记，不进单元格内容
      } else if (ch === '\n') {
        line += ' '; // 格内的换行折成空格，别让它留在单元格里
      } else line += ch;
      continue;
    }
    line += ch;
    if (ch === '"') {
      // 只有"这一格还没有任何实际内容"时的引号才是 Excel 的包裹引号；
      // 出现在内容中间的引号是数据本身，原样留着
      if (cell === '') {
        line = line.slice(0, -1);
        quoted = true;
      } else cell += ch;
    } else if (ch === '\t') cell = '';
    else if (ch.trim()) cell += ch;
  }
  flush();
  return out;
}

/** 一行 = 一台机器；`line` 是**看得见**的行号（空行不占号），预检报错按它点名 */
export function parsePastedRows(text: string): (PastedRow & { line: number })[] {
  return splitPastedLines(text).map((raw, i) => ({ ...parsePastedRow(raw), line: i + 1 }));
}

export function parsePastedRow(raw: string): PastedRow {
  const cells = splitCells(raw ?? '');
  const at = (i: number) => (cells[i] ?? '').trim();
  /** 整行只有一格时先看它是不是自家标签码（扫码枪连扫就是一行一个号 + 回车） */
  const scanned = cells.length === 1 ? readLabelCode(cells[0] ?? '') : null;

  const issues: string[] = [];
  const date = parseDateCell(at(0));
  const model = at(1);
  const cpu = at(2);
  const gpuRaw = at(3);
  const { ram, disk } = parseMemoryCell(at(4));
  const costYuan = parseMoneyCell(at(5));
  const sn = (scanned?.sn ?? at(6)).toUpperCase();
  const handler = at(7);
  const remark = at(11);

  if (cells.length === 0) {
    issues.push('没有内容');
  } else if (scanned?.sn) {
    /**
     * 整行只有一个串、而且解得出自家标签码 —— 这不是"粘错了 Excel 行"，是**扫码枪扫了一台机器**。
     * 说清楚该走哪一条路：标签是我们入库时才打印的，所以扫到自家标签意味着这台机器已有档案，
     * 走批量入库必然被"SN 已存在"拦下；收回请用「连扫收回」。
     */
    issues.push('这是自家标签码（这台机器已在档案里）——收回请用「连扫收回」，新机器请从 Excel 选中整行复制');
  } else if (cells.length === 1) {
    issues.push('没有识别到列分隔符，请从 Excel 里选中整行复制（Ctrl+C），不要手工输入');
  } else if (cells.length < 8) {
    issues.push(`只识别到 ${cells.length} 列，请确认复制的是完整的一行（至少到"入库人"）`);
  }

  if (!date) issues.push('入库日期没识别出来');
  if (!model) issues.push('型号为空');
  if (!sn) issues.push('序列号为空');
  if (costYuan === null && at(5)) issues.push('入库价格不是数字');
  if (sn && !/^[A-Z0-9\-_.]+$/.test(sn)) issues.push('序列号含有异常字符');

  return {
    raw: (raw ?? '').trim(),
    date,
    model,
    cpu,
    // 显卡为空就是核显
    gpu: gpuRaw || '核显',
    ram,
    disk,
    costYuan,
    sn,
    handler,
    remark,
    issues,
  };
}
