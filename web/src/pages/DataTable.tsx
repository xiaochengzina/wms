/**
 * 「数据表」—— 按当前真实库存，自己拼一张要看的多维汇总表。
 *
 * 与「出入库记录」的分工（这一页存在的全部理由）：
 * 那一页回答"这段时间发生过什么"，有强时间性，事后改档案不会改写它；
 * 这一页回答**此刻**仓库里有什么，改一次档案、挪一次库位它就跟着变，没有日期这一说。
 * 所以这里不读流水、也不给日期筛选 —— 给了就会有人拿它去对上个月的账。
 *
 * 表定义（`TableDef`）是唯一真相：查询、导出、存视图发的是同一份 JSON，
 * 后端也只认那一个解析器（`routes/data-table/query.ts` 的 `parseTableDef`）。
 */
import { useMemo, useState } from 'react';
import { tablePagination } from '../ui/pagination';
import {
  App as AntApp, Alert, Button, Card, Flex, Table, Tag, Tooltip, Typography,
} from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { ApiError } from '../api';
import { EmptyCell, LoadError } from '../ui/Bits';
import ExportButton from '../ui/ExportButton';
import PageContainer from '../ui/PageContainer';
import { stockKey } from '../queryKeys';
import { PAGINATION, LIMITS } from '@shared/constants';
import { dataStatusLabel } from '@shared/data-table';
import { downloadSheet } from './history/lib';
import { Controls, useSettledKeyword, withKeyword } from './dataTable/Controls';
import { ViewBar } from './dataTable/ViewBar';
import {
  cellText, INITIAL_DEF, isBlankDim,
  type DataTableResp, type SavedView, type TableDef,
} from './dataTable/types';

interface ViewsResp {
  builtin: SavedView[];
  mine: SavedView[];
  shared: SavedView[];
}

/** 只要仓库那一段（`/options` 里还有商品/客户，这一页用不到，也懒得再抄一份完整类型） */
interface WarehouseOptions {
  warehouses: { id: string; name: string }[];
}

export default function DataTable() {
  const { message } = AntApp.useApp();
  const [def, setDef] = useState<TableDef>(INITIAL_DEF);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [exporting, setExporting] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);
  const settledKeyword = useSettledKeyword(keyword);

  /** 真正发出去的定义：关键字用防抖后的值（输入框里保留原始值，否则打字会卡） */
  const effective = useMemo(() => withKeyword(def, settledKeyword), [def, settledKeyword]);

  const views = useQuery({
    queryKey: stockKey('data-table-views'),
    queryFn: () => api.get<ViewsResp>('/data-table/views'),
  });
  const options = useQuery({
    queryKey: stockKey('options'), // 与出库/入库页同一个 /options，共用一份缓存（类型只取需要的那一段）
    queryFn: () => api.get<WarehouseOptions>('/options'),
  });
  const table = useQuery({
    queryKey: stockKey('data-table', { def: JSON.stringify(effective) }),
    queryFn: () => api.get<DataTableResp>('/data-table/query', { def: JSON.stringify(effective) }),
  });

  const resp = table.data;
  const exportQuery = useMemo(() => ({ def: JSON.stringify(effective) }), [effective]);

  const columns = (resp?.columns ?? []).map((c) => ({
    title: c.kind === 'dim' ? (
      c.label
    ) : (
      // 数值列的表头带一句说明：排序是**服务端重算**，不是只把这一屏排个序
      <Tooltip title="点表头排序（整张表重算，不是只排当前这一屏）">
        <span>{c.label}</span>
      </Tooltip>
    ),
    key: c.key,
    align: c.kind === 'dim' ? ('left' as const) : ('right' as const),
    width: c.kind === 'dim' ? 176 : 116,
    sorter: true,
    sortOrder: def.sort?.key === c.key ? (def.sort?.desc ? ('descend' as const) : ('ascend' as const)) : null,
    // dataIndex 必须给：antd 靠它取每行的值，只写 render 的话第一参数永远是 undefined
    dataIndex: c.key,
    render: (v: string | number | null) => {
      if (c.kind === 'dim') {
        return isBlankDim(v) ? (
          <Typography.Text type="warning" style={{ fontSize: 13 }}>{String(v)}</Typography.Text>
        ) : (
          <span>{String(v ?? '')}</span>
        );
      }
      const text = cellText(c, v);
      return text ? <span className="wms-num">{text}</span> : <EmptyCell />;
    },
  }));

  /**
   * Table 的 onChange 一次收到 (pagination, filters, sorter, extra)。
   * 分页是本地翻（数据已在手里），排序要回服务端重算 —— 两者分开处理。
   */
  const onTableChange = (
    pag: { current?: number; pageSize?: number },
    _filters: unknown,
    sorter: unknown,
  ) => {
    if (pag?.current) setPage(pag.current);
    if (pag?.pageSize) setPageSize(pag.pageSize);
    const s = (Array.isArray(sorter) ? sorter[0] : sorter) as { field?: string; order?: string } | undefined;
    const key = s?.field ?? '';
    if (!s?.order || !key) {
      setDef({ ...def, sort: undefined });
      return;
    }
    setDef({ ...def, sort: { key, desc: s.order === 'descend' } });
    setPage(1);
  };

  const applyView = (v: SavedView | null) => {
    if (!v) {
      setActiveId(null);
      return;
    }
    if (!v.def) {
      // 定义读不出来 = 有人绕过接口直接改过库。说清楚，别让人以为"这张表坏了"
      message.error(`视图「${v.name}」的定义读不出来（这张表可能被直接改过数据库），请删掉重建`);
      return;
    }
    setActiveId(v.id);
    setDef(v.def);
    setKeyword(v.def.filters?.q ?? '');
    setPage(1);
  };

  const statusLabels = (resp?.statuses ?? []).map(dataStatusLabel).join('、');

  return (
    <PageContainer
      title="数据表"
      desc="按当前仓库真实数据自己拼一张表：选维度、选算法、存成视图反复用。它算的是此刻，不是历史。"
      extra={(
        <Button icon={<ReloadOutlined />} loading={table.isFetching && !table.isLoading} onClick={() => void table.refetch()}>
          刷新
        </Button>
      )}
    >
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Flex gap={10} align="center" wrap>
          <ViewBar
            builtin={views.data?.builtin ?? []}
            mine={views.data?.mine ?? []}
            shared={views.data?.shared ?? []}
            def={def}
            activeId={activeId}
            onApply={applyView}
            onChanged={() => void views.refetch()}
          />
          {/*
            导出这颗按钮**不能放在卡片头右侧**：那一块不换行，390px 下会把整页顶出
            124px 横向溢出（实测），而 `test:mobile` 判的就是"逐页有没有横向溢出"。
            放进步长会换行的这一行，窄屏时它自己掉到下一排。
          */}
          <ExportButton
            loadingKind={exporting ? 'xlsx' : null}
            onPick={async (kind) => {
              if (exporting) return;
              setExporting(true);
              try {
                await downloadSheet(
                  { base: '/api/data-table/export', kind, query: exportQuery, filename: '数据表' },
                  message,
                );
              } catch (err) {
                message.error((err as ApiError).message || '导出失败');
              } finally {
                setExporting(false);
              }
            }}
            tooltip={`把当前这张表整个导出（不受翻页与排序影响，最多 ${LIMITS.dataTableRows.toLocaleString('zh-CN')} 组）`}
          />
        </Flex>
        <div style={{ height: 12 }} />
        <Controls
          def={def}
          onDef={(next) => {
            setDef(next);
            // 改过任何一项，界面上这张表就不再是那个视图了 —— 留着选中态会让人以为存的就是它
            setActiveId(null);
            setPage(1);
          }}
          warehouses={options.data?.warehouses ?? []}
          keyword={keyword}
          onKeyword={(v) => {
            setKeyword(v);
            setActiveId(null);
          }}
        />
      </Card>

      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={(
          <Flex gap={10} align="center" wrap>
            <span>结果</span>
            {resp && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                  共 <b className="wms-num">{resp.total.toLocaleString('zh-CN')}</b> 组、
                  盖到 <b className="wms-num">{resp.serialTotal.toLocaleString('zh-CN')}</b> 台机器
                </Typography.Text>
                <Tooltip title="这一页算的是此刻的库存：改一次档案、挪一次库位，数字就跟着变。要查「这段时间发生过什么」请去「出入库记录」">
                  <Tag bordered={false}>此刻库存</Tag>
                </Tooltip>
                <Tooltip title="哪些机器被算进来了。不选状态 = 只在库">
                  <Tag bordered={false}>{statusLabels || '在库'}</Tag>
                </Tooltip>
              </>
            )}
          </Flex>
        )}
      >
        {resp?.truncated && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message={`分组太多，只列了前 ${LIMITS.dataTableRows.toLocaleString('zh-CN')} 组（共 ${resp.total.toLocaleString('zh-CN')} 组）`}
            description="少选一个维度，或把仓库、状态筛窄一点，就能看全。"
          />
        )}
        {table.isError ? (
          <div style={{ padding: 8 }}>
            <LoadError what="数据表" error={table.error} onRetry={() => table.refetch()} retrying={table.isFetching} />
          </div>
        ) : (
          <Table
            rowKey={(_r, i) => String(i)}
            size="middle"
            loading={table.isLoading}
            dataSource={resp?.rows ?? []}
            columns={columns}
            scroll={{ x: Math.max(600, columns.length * 150) }}
            onChange={onTableChange}
            pagination={tablePagination({
              page,
              pageSize,
              total: resp?.rows.length ?? 0,
              unit: '组',
              setPage,
              setPageSize,
            })}
          />
        )}
      </Card>
    </PageContainer>
  );
}
