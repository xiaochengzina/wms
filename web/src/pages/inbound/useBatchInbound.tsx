/**
 * 批量入库的状态层（一行一台 → 一张单 N 台）。
 *
 * 与单机入库（`quick`）共用粘贴框：粘一行还是走原来的"核对 → 确认"，
 * 粘到两行以上才切到这里。**判定只看行数**，不看内容 —— 让人猜哪条路径生效是界面最坏的事。
 *
 * 失败处理是"先预检、一行错整批不入库"：服务端 400 的 `data.rows` 带逐行原因，
 * 这里原样摊开按行号点名，不出现"入了 87 台、剩 13 台不知道去哪"。
 */
import { useEffect, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import { api, ApiError } from '../../api';
import { parsePastedRows } from '@shared/pastedRow';
import { LIMITS } from '@shared/constants';
import { getBatchPrint } from '../../label-print/prefs';
import type { LabelData } from '../../label';

export interface BatchRowError {
  line: number;
  sn: string;
  reason: string;
}

export interface BatchResult {
  id: string;
  orderNo: string;
  qty: number;
  lineCount: number;
  createdProducts: number;
  bizDate: string;
  handler: string | null;
  /** 未归位入库时为 null */
  location: { id: string; code: string; name: string } | null;
  serials: { sn: string; model: string; cpu: string; gpu: string; ram: string; disk: string; priceYuan: number; remark: string | null }[];
}

interface Deps {
  rawText: string;
  warehouseId: string | null;
  locationId: string | undefined;
  /** 「允许不指定库位」开关（默认关）：关着时必须选一格，开着才允许整批未归位 */
  allowNoLocation: boolean;
  notify: (msg: string) => void;
  /** 入库成功后的收尾：刷新库存视图 + 按开关决定是否自动打印 */
  onDone: (r: BatchResult) => void;
}

export function useBatchInbound({ rawText, warehouseId, locationId, allowNoLocation, notify, onDone }: Deps) {
  const [biz, setBiz] = useState(() => dayjs());
  /** DatePicker 的回调类型允许 null（清空），但这一格 `allowClear={false}`：落回今天，不让整批没有日期 */
  const setBizDate = (d: dayjs.Dayjs | null) => setBiz(d ?? dayjs());
  const [busy, setBusy] = useState(false);
  const [rowErrors, setRowErrors] = useState<BatchRowError[] | null>(null);
  const [result, setResult] = useState<BatchResult | null>(null);

  const rows = useMemo(() => parsePastedRows(rawText), [rawText]);
  const batchMode = rows.length >= 2;
  const tooMany = rows.length > LIMITS.batchInbound;

  /**
   * 粘贴内容一变，上一批的服务端预检结果就作废。
   *
   * 不这么做会留下一个很难看的行为：第一批因为 SN 重复被拦下 → 点「清空」→ 粘一批完全不同的
   * 新数据，界面上还挂着"第 1 行「ZQ83D」已在系统里"（那台机器根本不在新表里），
   * 而提交按钮的禁用条件包含 rowErrors —— 于是新数据看着"不能录入"。
   * 他实机报的就是这条。
   */
  useEffect(() => {
    setRowErrors(null);
  }, [rawText]);

  /** 客户端先算一遍"明显的问题"（缺列、空 SN、异常字符、批内重复），提交前就能看见 */
  const preview = useMemo(() => {
    const seen = new Map<string, number>();
    const out: BatchRowError[] = [];
    for (const r of rows) {
      if (r.issues.length) out.push({ line: r.line, sn: r.sn, reason: r.issues.join('；') });
      else if (seen.has(r.sn)) out.push({ line: r.line, sn: r.sn, reason: `与第 ${seen.get(r.sn)} 行重复` });
      else seen.set(r.sn, r.line);
    }
    return out;
  }, [rows]);

  const submit = async () => {
    if (!warehouseId) return notify('请先选择仓库');
    if (!locationId && !allowNoLocation) return notify('请先选择这批要放进的库位；确实要先收货再上架，请打开「允许不指定库位」');
    if (tooMany) return notify(`一次最多 ${LIMITS.batchInbound} 台，这次粘了 ${rows.length} 行，请分几次提交`);
    setBusy(true);
    setRowErrors(null);
    try {
      const r = await api.post<BatchResult>('/inbound/batch', {
        raw: rawText,
        warehouseId,
        locationId: locationId ?? null,
        allowNoLocation,
        bizDate: biz.format('YYYY-MM-DD'),
      });
      setResult(r);
      onDone(r);
    } catch (err) {
      const rowsFromServer = (err as ApiError).data as { rows?: BatchRowError[] } | undefined;
      if (rowsFromServer?.rows?.length) setRowErrors(rowsFromServer.rows);
      else notify((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  /** 结果卡上的「打印这 N 张标签」；自动打印走同一份数据，受设置里那只开关控制 */
  const labelDataOf = (r: BatchResult): LabelData[] => {
    const isToday = !r.bizDate || dayjs(r.bizDate).isSame(dayjs(), 'day');
    return r.serials.map((s) => ({
      sn: s.sn,
      model: s.model,
      cpu: s.cpu,
      gpu: s.gpu,
      ram: s.ram,
      disk: s.disk,
      handler: r.handler,
      priceYuan: s.priceYuan,
      remark: s.remark,
      inboundAt: isToday ? new Date().toISOString() : r.bizDate,
    }));
  };

  return {
    rows,
    batchMode,
    tooMany,
    limit: LIMITS.batchInbound,
    preview,
    rowErrors,
    result,
    busy,
    bizDate: biz,
    setBizDate,
    submit,
    labelDataOf,
    autoPrint: getBatchPrint,
    clearResult: () => setResult(null),
  };
}

export type BatchState = ReturnType<typeof useBatchInbound>;
