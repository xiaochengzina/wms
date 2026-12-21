/** 统一的后端请求封装 */

export class ApiError extends Error {
  status: number;
  /**
   * 服务端随错误一起回的结构化内容（批量预检的逐行错误清单走这里）。
   * 只有 message 时界面只能弹一句提示，人得一行一行试才知道哪里错。
   */
  data?: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** 401 时统一跳登录页（由 AuthProvider 注册回调） */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function toResult<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    onUnauthorized?.();
    throw new ApiError('请先登录', 401);
  }

  const text = await res.text();
  let data: ParsedBody = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const msg = (typeof data === 'object' && data !== null && (data.message || data.error)) || `请求失败（HTTP ${res.status}）`;
    throw new ApiError(msg, res.status, typeof data === 'object' && data !== null ? (data as { data?: unknown }).data : undefined);
  }
  return data as T;
}

/** 响应体可能的三种样子：JSON 对象、裸文本（服务端没回 JSON 时）、没有体 */
type ParsedBody = { message?: string; error?: string; data?: unknown } | string | null;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return toResult<T>(res);
}

/**
 * 裸字节上传（恢复用的备份文件）。
 *
 * 不走 JSON + base64：那样服务端要一次性把整份文件的编码结果读进内存再复制一遍，
 * 32MB 的库峰值能到 ~60MB，还得让 bodyLimit 跟着膨胀 —— 两层上限一旦各自改数字
 * 就会错位，实测把诚实提示变成过死代码。流式上传的内存与文件多大无关。
 *
 * 原始文件名放 header（URL 会被访问日志整条记下来，不能放），header 只能是字节串，
 * 所以中文文件名先 encodeURIComponent。
 */
async function uploadRaw<T>(path: string, file: File, contentType = 'application/octet-stream'): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      // 每种上传各自绑定一个 Content-Type（服务端按它选解析器与体积上限；
      // 升级包那一种已于 2026-12-01 移除，参数留着是因为选择器与上限这套机制还在用），
      // 所以这里必须能传，不能两条路都写死 octet-stream
      'Content-Type': contentType,
      'X-File-Name': encodeURIComponent(file.name),
    },
    body: file,
  });
  return toResult<T>(res);
}

function qs(params?: Record<string, unknown>): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    search.set(k, String(v));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
}

export const api = {
  get: <T>(path: string, params?: Record<string, unknown>) => request<T>('GET', path + qs(params)),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  del: <T>(path: string) => request<T>('DELETE', path),
  uploadRaw,
};

/**
 * 下载后端生成的文件（Excel / CSV）。
 *
 * 用 fetch 而不是 window.open 的原因：fetch 会带上登录 Cookie，
 * 而且能拿到后端返回的错误信息，不会只弹个空白页。
 * 返回后端放在 X-Total-Rows 里的条数（没有就是 null）。
 */
export async function downloadFile(
  url: string,
  filename: string,
): Promise<{ rows: number | null; truncated: boolean }> {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    let msg = `导出失败（${res.status}）`;
    try {
      const body = await res.json();
      if (body?.message) msg = body.message;
    } catch {
      // 不是 JSON 就用默认提示
    }
    throw new Error(msg);
  }

  const rows = Number(res.headers.get('X-Total-Rows')) || null;
  const truncated = res.headers.get('X-Truncated') === '1';
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 不能同步 revoke：click 只是"发起"下载，Safari 上对象 URL 立刻失效会把下载整个取消掉
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  return { rows, truncated };
}

export const fmtDate = (v?: string | null) => {
  if (!v) return '-';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '-';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * 记录类时间的统一显示口径：**精确到秒**（2026-12-02 定）。
 *
 * 之前只到分，于是"一条记录一台机器"看不出来：同一张单拆出的 50 行、以及紧挨着的另一批单子，
 * 在界面上都是同一个 `14:03`，谁和谁是同一次操作没法判断。要秒的另一个理由是核对流水 ——
 * `StockLedger.occurredAt` 本来就存到毫秒，界面截到分等于把真相砍掉一截。
 *
 * 不要在这一行外面再抄一份格式化：导出侧的同一口径在 `src/server/routes/history/sheets.ts` 的
 * `timeText`，改这里必须一起改（`scripts/e2e-api.mjs` 有一条断言比两边的秒数）。
 */
export const fmtDateTime = (v?: string | null) => {
  if (!v) return '-';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '-';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

export const yuan = (cents?: number | null) =>
  `¥${((cents ?? 0) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * 查询失败的统一兜底：弹一句人话，并把错误继续抛给 react-query（让它保持 isError，
 * 界面才会显示"读不到 + 重试"而不是空列表 —— 把"读不到"显示成空是本轮修过的第二类假绿）。
 */
export const showError = (notify: (content: string) => void) => (err: unknown) => {
  notify((err as ApiError).message);
  throw err;
};
