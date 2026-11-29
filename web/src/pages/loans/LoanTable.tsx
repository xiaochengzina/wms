/**
 * 待还机器那张表（从 `Loans.tsx` 原样搬出，列宽、列序、文案一字未改）。
 *
 * 列集合按窄屏裁剪（配置 / 借出仓库 / 入库价三列只在桌面出现），`scroll.x` 也随之换值 ——
 * 这两处数字受 `test:mobile` 的 390px 溢出检查与 1080p 列宽门禁守着，改之前先看那两条。
 */
import { Button, Card, Empty, Flex, Table, Tag, Tooltip, Typography } from 'antd';
import { CalendarOutlined, UndoOutlined } from '@ant-design/icons';
import { fmtDate } from '../../api';
import { specLine } from '@shared/spec';
import { useIsMobile } from '../../hooks/useIsMobile';
import { EmptyCell, LoadError, Money, SnText } from '../../ui/Bits';
import { tablePagination } from '../../ui/pagination';
import { backVerb, kindLabel, type LoanRow } from './types';

/** 到期情况那一格：逾期 / 快到期 / 还剩 N 天 / 未设应还日，四种长相 */
function DueTag({ row }: { row: LoanRow }) {
  if (row.overdue) {
    return (
      <Tag color="error" className="wms-num">
        逾期 {row.overdueDays} 天
      </Tag>
    );
  }
  if (row.dueDate && row.daysLeft !== null) {
    return (
      <Tag
        color={row.dueSoon ? 'warning' : 'processing'}
        // v6 用 variant 代替已废弃的 bordered；这里顺带把反了的语义掰回来：
        // 快到期才应该更显眼（filled），平时用描边即可
        variant={row.dueSoon ? 'filled' : 'outlined'}
        className="wms-num"
      >
        {row.daysLeft === 0 ? '今天到期' : `还剩 ${row.daysLeft} 天`}
      </Tag>
    );
  }
  return <Tag variant="filled">未设应还日</Tag>;
}

export default function LoanTable({
  rows,
  total,
  isLoading,
  isFetching,
  isError,
  error,
  hasData,
  onRetry,
  page,
  pageSize,
  setPage,
  setPageSize,
  canReturn,
  canExtend,
  onReturn,
  onExtend,
  filteredEmpty,
}: {
  rows: LoanRow[];
  total: number;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  error: unknown;
  hasData: boolean;
  onRetry: () => void;
  page: number;
  pageSize: number;
  setPage: (n: number) => void;
  setPageSize: (n: number) => void;
  canReturn: boolean;
  canExtend: boolean;
  onReturn: (r: LoanRow) => void;
  onExtend: (r: LoanRow) => void;
  filteredEmpty: boolean;
}) {
  const isMobile = useIsMobile();
  return (
    <Card
      className="wms-card"
      title={
        <span>
          待还机器
          <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
            共 <b className="wms-num">{total}</b> 台（逾期排在最前）
          </Typography.Text>
        </span>
      }
      styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
    >
      {!isLoading && rows.length === 0 ? (
        isError ? (
          // 失败时说"机器都在库里，没有外借未还的"是最坏情况：那正是这个清单要回答的问题
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={<LoadError error={error} onRetry={onRetry} retrying={isFetching} what="待还清单" />}
          />
        ) : (
          <Empty description={filteredEmpty ? '没有符合条件的机器，试试清空关键词或改成全部' : '机器都在库里，没有外借未还的'} />
        )
      ) : (
        <Table<LoanRow>
          rowKey="id"
          size="middle"
          loading={isLoading || (isFetching && hasData)}
          dataSource={rows}
          scroll={{ x: isMobile ? 860 : 1586 }}
          pagination={tablePagination({ page, pageSize, total, unit: '台', setPage, setPageSize })}
          columns={[
            {
              title: '到期情况',
              width: 126,
              fixed: isMobile ? false : 'left',
              render: (_, r) => <DueTag row={r} />,
            },
            {
              title: '类型',
              width: 76,
              render: (_, r) => <Tag variant="filled">{kindLabel(r)}</Tag>,
            },
            { title: '序列号', width: 156, render: (_, r) => <SnText value={r.sn} /> },
            {
              title: '型号',
              width: 160,
              ellipsis: { showTitle: false },
              render: (_, r) =>
                r.product?.name ? (
                  <Tooltip title={r.product.name}>{r.product.name}</Tooltip>
                ) : (
                  <EmptyCell />
                ),
            },
            ...(isMobile
              ? []
              : [
                  {
                    title: '配置',
                    width: 150,
                    ellipsis: { showTitle: false },
                    render: (_: unknown, r: LoanRow) => {
                      const txt = specLine(r.product);
                      return txt ? <Tooltip title={txt}>{txt}</Tooltip> : <EmptyCell />;
                    },
                  },
                ]),
            {
              title: '借给',
              width: 180,
              render: (_, r) =>
                r.customer ? (
                  <Flex vertical gap={0}>
                    {/* 客户档案里最长的是 12 个汉字的单位名，180 装不下：截断 + 悬浮全称，
                        否则整名单元格会被撑高、和操作列挤在一起 */}
                    <Typography.Text ellipsis={{ tooltip: r.customer }} style={{ maxWidth: '100%' }}>
                      {r.customer}
                    </Typography.Text>
                    {r.customerPhone && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }} className="wms-num">
                        {r.customerPhone}
                      </Typography.Text>
                    )}
                  </Flex>
                ) : (
                  <EmptyCell />
                ),
            },
            {
              title: '借出日期',
              width: 116,
              render: (_, r) => (r.borrowedAt ? <span className="wms-num">{fmtDate(r.borrowedAt)}</span> : <EmptyCell />),
            },
            {
              title: '应还日期',
              width: 116,
              render: (_, r) => (r.dueDate ? <span className="wms-num">{fmtDate(r.dueDate)}</span> : <EmptyCell />),
            },
            {
              title: '原出库单号',
              width: 150,
              render: (_, r) => (r.orderNo ? <span className="wms-num">{r.orderNo}</span> : <EmptyCell />),
            },
            ...(isMobile
              ? []
              : [
                  {
                    title: '借出仓库',
                    width: 80,
                    render: (_: unknown, r: LoanRow) => r.sourceWarehouse ?? <EmptyCell />,
                  },
                  {
                    title: '入库价',
                    width: 112,
                    align: 'right' as const,
                    render: (_: unknown, r: LoanRow) => <Money cents={r.costCents} />,
                  },
                ]),
            {
              title: '操作',
              width: 164,
              fixed: 'right',
              render: (_, r) => {
                const links = [];
                if (canReturn) {
                  links.push(
                    <Button key="back" type="link" size="small" icon={<UndoOutlined />} onClick={() => onReturn(r)}>
                      {backVerb(r.kind)}
                    </Button>,
                  );
                }
                if (canExtend && r.kind === 'LOAN') {
                  links.push(
                    <Button key="ext" type="link" size="small" icon={<CalendarOutlined />} onClick={() => onExtend(r)}>
                      续借
                    </Button>,
                  );
                }
                return links.length ? <Flex gap={0}>{links}</Flex> : <EmptyCell />;
              },
            },
          ]}
        />
      )}
    </Card>
  );
}
