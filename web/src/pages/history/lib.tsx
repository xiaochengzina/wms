// 从 History.tsx 原样搬出（巨页拆分）：导出下载、日期区间换算、抽屉里那张四列详表。
import type { ReactNode } from 'react';
import { Tooltip, Typography } from 'antd';
import dayjs from 'dayjs';
import { downloadFile, fmtDate, fmtDateTime } from '../../api';
import { specLine } from '@shared/spec';
import type { Order } from '../../types';
import { EmptyCell, Money, OrderStatusTag } from '../../ui/Bits';
import { EXPORT_MAX, type DocRow, type MsgApi, type MoveForm } from './types';


/** 调导出接口并按结果提示（truncated 单独警告，成功提示行数） */
export async function downloadSheet(
  opts: { base: string; kind: 'xlsx' | 'csv'; query: Record<string, string | undefined>; filename: string },
  message: MsgApi,
) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query)) {
    if (v !== undefined && v !== '') search.set(k, v);
  }
  const path = opts.kind === 'xlsx' ? `${opts.base}.xlsx` : opts.base;
  const name = `${opts.filename}-${dayjs().format('YYYYMMDD-HHmm')}.${opts.kind}`;
  const { rows, truncated } = await downloadFile(`${path}?${search.toString()}`, name);
  if (truncated) {
    message.warning(`记录超过 ${EXPORT_MAX} 条，本次只导出了最近的 ${EXPORT_MAX} 条 —— 请缩小日期范围分批导出`, 6);
  } else {
    message.success(rows != null ? `已导出 ${rows} 条记录` : '已导出');
  }
}

/** 把表单里的日期范围换成接口要的 from/to 字符串 */
export function rangeQuery(range: MoveForm['range']) {
  const [from, to] = range ?? [];
  return { from: from?.format('YYYY-MM-DD'), to: to?.format('YYYY-MM-DD') };
}

export function docRows(o: Order, typeLabel: string): DocRow[] {
  const kv = (key: string, k1: ReactNode, v1: ReactNode, k2: ReactNode, v2: ReactNode): DocRow => ({ key, kind: 'kv', k1, v1, k2, v2 });
  const rows: DocRow[] = [
    kv('type', '类型', typeLabel, '状态', <OrderStatusTag status={o.status} />),
    kv(
      'date',
      '业务日期',
      <span className="wms-num">{fmtDate(o.bizDate)}</span>,
      '确认时间',
      o.confirmedAt ? <span className="wms-num">{fmtDateTime(o.confirmedAt)}</span> : <EmptyCell />,
    ),
    kv('place', '仓库', o.warehouse?.name ?? <EmptyCell />, '操作人', o.operator?.displayName ?? <EmptyCell />),
    kv('party', '往来单位', o.partner?.name || <EmptyCell />, '参考单号', o.refNo || <EmptyCell />),
    kv('sum', '总数量', <span className="wms-num">{o.totalQty} 台</span>, '总金额', <Money cents={o.totalAmountCents} />),
    kv('who', '入库人', o.handler || <EmptyCell />, '备注', o.remark || <EmptyCell />),
  ];

  const lines = o.lines ?? [];
  lines.forEach((l, i) => {
    if (lines.length > 1) rows.push({ key: `sec${i}`, kind: 'section', text: `明细 ${i + 1} / ${lines.length}` });
    rows.push(
      kv(
        `m${i}`,
        '型号',
        <span>
          {l.product?.name ?? <EmptyCell />}
          {l.product?.sku && (
            <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>
              {l.product.sku}
            </Typography.Text>
          )}
        </span>,
        '配置',
        <Typography.Text ellipsis={{ tooltip: specLine(l.product) }}>{specLine(l.product) || <EmptyCell />}</Typography.Text>,
      ),
      kv(
        `p${i}`,
        '数量',
        <span className="wms-num">{l.qty} 台</span>,
        '单价',
        <Money cents={l.unitPriceCents ?? l.unitCostCents} />,
      ),
      kv(
        `s${i}`,
        '序列号',
        l.sns?.length ? (
          <Tooltip title={l.sns.join('、')}>
            <span className="wms-sn">
              {l.sns.slice(0, 3).join('、')}
              {l.sns.length > 3 && <Typography.Text type="secondary"> 等 {l.sns.length} 台</Typography.Text>}
            </span>
          </Tooltip>
        ) : (
          <EmptyCell />
        ),
        '备注',
        l.remark ? (
          <Tooltip title={l.remark}>
            <span>{l.remark}</span>
          </Tooltip>
        ) : (
          <EmptyCell />
        ),
      ),
    );
  });
  return rows;
}
