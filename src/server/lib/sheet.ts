import writeXlsxFile, { type Cell } from 'write-excel-file/node';
import type { FastifyReply } from 'fastify';


/**
 * 导出表格的统一工具：一份数据结构，同时能出 CSV 和 Excel。
 *
 * 历史记录、在库机型统计等页面都用它，保证导出的表头样式、列宽、编码处理一致。
 */

export interface Sheet {
  header: string[];
  rows: (string | number)[][];
  /** 每列宽度（Excel 用，单位约等于字符数） */
  widths: number[];
  /** 工作表名，也用作导出文件名前缀 */
  name: string;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 生成 "20261125-1420" 形式的时间戳（文件名用） */
export function stamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** CSV 单元格转义：含逗号、引号、换行的用引号包起来，并防公式注入 */
function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v);
  // 以 = + - @ 开头的单元格前面加单引号，Excel 就不会当公式执行
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** 生成 CSV 文本（带 UTF-8 BOM，Excel 打开不乱码） */
export function sheetToCsv(sheet: Sheet): string {
  const lines = [sheet.header, ...sheet.rows].map((r) => r.map(csvCell).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** 生成真正的 .xlsx（表头加粗灰底、冻结首行、列宽预设、数字保持数字） */
export async function sheetToXlsx(sheet: Sheet): Promise<Buffer> {
  const data: Cell[][] = [
    sheet.header.map((h) => ({ value: h, fontWeight: 'bold', backgroundColor: '#F2F2F2' })),
    ...sheet.rows,
  ];
  const file = writeXlsxFile(data, {
    columns: sheet.widths.map((w) => ({ width: w })),
    stickyRowsCount: 1,
  });
  return file.toBuffer();
}

/**
 * 把表格作为文件返回。
 * 中文文件名用 RFC 5987 的 filename* 编码，兼容各浏览器；同时给个 ASCII 的兜底名。
 *
 * truncated：数据超过导出上限被截断时传 true，前端据此提示用户缩小范围。
 */
export function sendSheet(reply: FastifyReply, sheet: Sheet, ext: 'csv' | 'xlsx', truncated = false) {
  const mime =
    ext === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'text/csv; charset=utf-8';
  const ascii = `export-${stamp()}.${ext}`;
  reply
    .type(mime)
    .header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(`${sheet.name}-${stamp()}.${ext}`)}`)
    .header('X-Total-Rows', String(sheet.rows.length))
    .header('X-Truncated', truncated ? '1' : '0');
}
