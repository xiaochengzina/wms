// 从 History.tsx 原样搬出（巨页拆分）：Tab「出入库记录」。
import { useMemo, useState } from 'react';
import { tablePagination } from '../../ui/pagination';
import {
  App as AntApp, Button, Card, Col, DatePicker, Empty, Flex, Form, Input, Row, Select, Table, Tooltip, Typography,
} from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api';
import type { ApiError } from '../../api';
import { useAuth } from '../../auth';
import { refreshStockViews } from '../../refresh';
import { PAGINATION } from '@shared/constants';
import type { Paged } from '../../types';
import ExportButton from '../../ui/ExportButton';
import { LoadError } from '../../ui/Bits';
import { stockKey } from '../../queryKeys';
import { OrderDrawer } from './OrderDrawer';
import { downloadSheet, rangeQuery } from './lib';
import { INITIAL_FLOW, parseSns, STATUS_OPTIONS, TYPE_OPTIONS, type FlowForm, type FlowRow } from './types';
import { unwrapScan } from '@shared/label-payload';
import { LIMITS } from '@shared/constants';
import { buildFlowColumns, flowScrollX } from './flowColumns';
import ColumnPicker from './ColumnPicker';
import { useHiddenColumns } from './useHiddenColumns';



export function FlowTab() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [form] = Form.useForm<FlowForm>();
  const [filters, setFilters] = useState<FlowForm>(INITIAL_FLOW);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);
  const [exporting, setExporting] = useState(false);
  const [detail, setDetail] = useState<FlowRow | null>(null);

  const [hidden, setHidden] = useHiddenColumns();

  const baseQuery = useMemo(
    () => ({
      direction: filters.direction,
      status: filters.status,
      type: filters.type === 'ALL' ? undefined : filters.type,
      q: filters.keyword?.trim() || undefined,
      sns: parseSns(filters.sns).length ? parseSns(filters.sns).join(',') : undefined,
      ...rangeQuery(filters.range),
    }),
    [filters],
  );

  // 界面藏掉的列，导出里也不许出现（他这条要求的原话："隐藏后显示是什么样子，导出表格就是什么样子"）。
  // 只加在导出那一份查询上：列表接口本来就把整行数据给回来，隐藏是渲染时裁的，
  // 把 hidden 塞进 `params` 只会让同一个筛选条件产生两个不同的 queryKey（缓存白白翻倍）。
  const exportQuery = useMemo(
    () => ({ ...baseQuery, hidden: hidden.length ? hidden.join(',') : undefined }),
    [baseQuery, hidden],
  );

  const params = useMemo(() => ({ page, pageSize, ...baseQuery }), [page, pageSize, baseQuery]);

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: stockKey('history', params),
    queryFn: () =>
      api
        .get<Paged<FlowRow>>('/history', params)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const cancelMut = useMutation({
    // orderId 而不是 id：id 现在是"单据 id#序列号"这个行键，拿它去 cancel 会 404
    mutationFn: (row: FlowRow) => api.post(`/${row.direction === 'IN' ? 'inbound' : 'outbound'}/${row.orderId}/cancel`),
    onSuccess: () => {
      message.success('已作废，库存已自动回滚');
      refreshStockViews(qc);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const submit = (values: FlowForm) => {
    setPage(1);
    setFilters(values);
  };

  const reset = () => {
    // 用 `resetFields()`（回到 `<Form initialValues>`）而不是 `setFieldsValue(INITIAL)`：
    // 后者只清它**列出来的那几个键**，将来在筛选卡里加一个字段忘了同步 INITIAL，
    // 「重置」就会留下"界面还显示着条件、查的却是全部"这种不报错的错
    // （`/query` 上真发生过：INITIAL 只有 status，型号那格重置后仍显示旧值）。
    form.resetFields();
    setPage(1);
    setFilters(INITIAL_FLOW);
  };

  const exportNow = async (kind: 'xlsx' | 'csv') => {
    // 导出是整表取数，几十秒也有可能；连点会同时发多份大查询
    // （对照 `ModelStats.tsx` 那处早就有的这道闸）
    if (exporting) return;
    setExporting(true);
    try {
      await downloadSheet(
        { base: '/api/history/export', kind, query: exportQuery, filename: '出入库记录' },
        message,
      );
    } catch (err) {
      message.error((err as Error).message || '导出失败');
    } finally {
      setExporting(false);
    }
  };

  /** 日报表正在导出的那张（`IN-xlsx` / `OUT-csv` …），用来让对应那颗按钮自己转圈 */
  const [daily, setDaily] = useState<string | null>(null);
  const dailyDate = filters.range?.[0]?.format('YYYY-MM-DD');
  const dailyDateLabel = dailyDate ? `${dailyDate} 那天` : '今天';

  const exportDaily = async (kind: 'IN' | 'OUT', fmt: 'xlsx' | 'csv') => {
    if (daily) return; // 连点会同时发几份大查询（同 exportNow 那道闸）
    setDaily(`${kind}-${fmt}`);
    try {
      await downloadSheet(
        {
          base: '/api/history/daily',
          kind: fmt,
          // 与整表导出同一份隐藏列状态：界面上勾掉的列，日报里也不该出现
          query: { kind, ...(dailyDate ? { date: dailyDate } : {}), ...(hidden.length ? { hidden: hidden.join(',') } : {}) },
          filename: kind === 'IN' ? '每日入库表' : '每日出货表',
        },
        message,
      );
    } catch (err) {
      message.error((err as Error).message || '导出失败');
    } finally {
      setDaily(null);
    }
  };

  const askCancel = (row: FlowRow) => {
    // 一行是一台机器，但**作废的对象始终是整张单**（单据才是记账单位，逐台撤销会造成
    // "半张单已作废、半张单还在"这种流水与余额对不上的状态）。所以这里必须说清楚范围。
    const batch = row.snCount > 1 ? `（该单共 ${row.snCount} 台，会一起作废）` : '';
    modal.confirm({
      title: `作废这张单据？${batch}`,
      content:
        row.status === 'CONFIRMED'
          ? `系统会按单号 ${row.orderNo} 自动反向冲销库存（红冲），并把机器恢复原状。如果这些机器之后又发生过别的业务，作废会被拒绝。`
          : '作废后不可恢复。',
      okText: '确定作废',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => cancelMut.mutateAsync(row),
    });
  };

  // `flowCols` 必须排在 `askCancel` / `setDetail` **之后**：`useMemo` 的工厂函数首帧就执行，
  // 提前引用下面才声明的 `const` 是 TDZ，整页白屏报
  // "Cannot access 'A' before initialization"（压缩过的名字看不出是谁 —— 这一版就是这么炸的，
  // 是界面探针抓到的，不是类型检查：`tsc` 只在这一版把它挪错位置时才报，放在前面它不报）
  const flowCols = useMemo(
    () =>
      buildFlowColumns({
        hidden: new Set(hidden),
        can,
        setDetail,
        askCancel,
        // 库内操作那一行的"更多信息"= 单据中心那台机器的履历（带 sn 过去，那页会自动查）
        onViewMachine: (sn) => navigate(`/machine?sn=${encodeURIComponent(sn)}`),
      }),
    // askCancel / setDetail 每次渲染都是新的（前者闭着 message/modal，后者是 setState），
    // 放进依赖会让这份列数组每帧重建、整张表重渲染。这里真正会让列发生变化的只有 hidden
    [hidden, can],
  );

  const rows = data?.items ?? [];

  return (
    <Flex vertical>
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form
          form={form}
          layout="vertical"
          initialValues={INITIAL_FLOW}
          onFinish={submit}
          onValuesChange={(changed) => {
            // 下拉 / 日期一改即查；关键字仍靠回车或「查询」触发
            if (!('keyword' in changed) && !('sns' in changed)) form.submit();
          }}
        >
          <Row gutter={[16, 0]}>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="direction" label="方向" tooltip="按业务方向筛选。改档案这类不动库存的操作算第三种：「库内」，默认混在全部里，选「只看库内操作」就只列它们">
                <Select
                  options={[
                    { value: 'ALL', label: '全部方向' },
                    { value: 'IN', label: '只看入库' },
                    { value: 'OUT', label: '只看出库' },
                    { value: 'EDIT', label: '只看库内操作' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="status" label="状态" tooltip="作废的单据默认也算在内，可以在这里排除掉">
                <Select options={STATUS_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="type" label="业务类型">
                <Select options={TYPE_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={5}>
              <Form.Item name="keyword" label="关键字">
                <Input autoComplete="off"
                  allowClear
                  prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,0.25)' }} />}
                  placeholder="单号 / SN / 型号"
                  onPressEnter={(e) => {
                    // 扫码枪扫自家标签会送来一串混淆文本：回车那一刻换成序列号，其余原样放过
                    const v = unwrapScan(e.currentTarget.value);
                    if (v !== e.currentTarget.value) form.setFieldValue('keyword', v);
                    form.submit();
                  }}
                />
              </Form.Item>
            </Col>
            <Col xs={24} md={12} lg={7}>
              <Form.Item
                name="range"
                label="业务日期"
                tooltip="按单据上的业务日期筛（批量导入的历史单只有这个日期可筛）。列表里显示的那一列是操作时间，两者可以不是同一天；要看这张单的业务日期与全部明细，点「详情」或去「单据中心」。"
              >
                <DatePicker.RangePicker style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} md={12} lg={8}>
              <Form.Item
                name="sns"
                label="批量序列号"
                tooltip={`从 Excel 直接粘一列（换行、逗号、空格都算），最多 ${LIMITS.serialResolve} 个。命中哪些号就只列哪些行 —— 一张几百台的单不会因为其中一个号命中而整单展开`}
              >
                <Input.TextArea
                  autoComplete="off"
                  autoSize={{ minRows: 1, maxRows: 3 }}
                  allowClear
                  placeholder="粘贴一列序列号，如 PF5CA5KR8X、10PWS…"
                />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching && !isLoading}>
              查询
            </Button>
            <Button icon={<ReloadOutlined />} onClick={reset}>
              重置
            </Button>
            <ExportButton
              loadingKind={exporting ? 'xlsx' : null}
              onPick={(k) => void exportNow(k)}
              tooltip="把当前筛选条件下的全部记录导出（不受分页影响，最多 2 万条）"
            />
            {/*
              两张日报表：一键导出"某一天"的明细，给对账的客户/仓库自己用。
              取哪一天跟上面的「业务日期」联动 —— 没填就是今天。
              按钮上刻意不写"不含退货入库"这类限定语（他明确要求的），
              口径写在 README 与接口清单里，界面上只说它是什么表。
            */}
            <ExportButton
              label="每日入库表"
              loadingKind={daily?.startsWith('IN') ? (daily.slice(3) as 'xlsx') : null}
              onPick={(k) => void exportDaily('IN', k)}
              tooltip={`导出${dailyDateLabel}的入库明细（不受分页影响）`}
            />
            <ExportButton
              label="每日出货表"
              loadingKind={daily?.startsWith('OUT') ? (daily.slice(4) as 'xlsx') : null}
              onPick={(k) => void exportDaily('OUT', k)}
              tooltip={`导出${dailyDateLabel}的出货明细（不受分页影响）`}
            />
            <ColumnPicker hidden={hidden} onChange={setHidden} />
            {parseSns(filters.sns).length > 0 && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                按 <b className="wms-num">{parseSns(filters.sns).length}</b> 个序列号查
                {parseSns(filters.sns).length > LIMITS.serialResolve && (
                  <Typography.Text type="danger">（超过 {LIMITS.serialResolve} 个，请分批）</Typography.Text>
                )}
              </Typography.Text>
            )}
            {data && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                共 <b className="wms-num">{data.total}</b> 条
                <Tooltip title="一台机器一条记录；同一张单的几台各算一条">
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>（按机器计）</Typography.Text>
                </Tooltip>
              </Typography.Text>
            )}
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={
          <span>
            出入库流水
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              按「操作时间」倒序，刚做的那一台在最上面；一台机器一行，同一张单拆出来的几行是同一个时刻（精确到秒），
              「同单」列是这台在该单里的序号。这一页只显示操作时间，单据上的业务日期点「详情」看
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {isError ? (
          // 取数失败不能说"没有符合条件的记录"：那会让操作员以为这笔业务没发生，
          // 于是重复录一遍（审查 P1-31）。同仓库已有 LoadError，别再写第三份说法
          <div style={{ padding: 8 }}>
            <LoadError what="出入库记录" error={error} onRetry={() => refetch()} retrying={isFetching} />
          </div>
        ) : !isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的出入库记录，试试放宽状态或日期范围" />
        ) : (
          <Table<FlowRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: flowScrollX(flowCols) }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '条', setPage, setPageSize })}
            columns={flowCols}
          />
        )}
      </Card>

      {detail && (
        <OrderDrawer
          row={detail}
          onClose={() => {
            setDetail(null);
            refreshStockViews(qc);
          }}
        />
      )}
    </Flex>
  );
}
