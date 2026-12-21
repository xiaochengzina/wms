// 从 History.tsx 原样搬出（巨页拆分）：Tab「库位移动记录」。
import { useMemo, useState } from 'react';
import { tablePagination } from '../../ui/pagination';
import {
  App as AntApp, Button, Card, Col, DatePicker, Empty, Flex, Form, Input, Row, Table, Tooltip, Typography,
} from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDateTime } from '../../api';
import type { ApiError } from '../../api';
import { PAGINATION } from '@shared/constants';
import type { Paged } from '../../types';
import ExportButton from '../../ui/ExportButton';
import { EmptyCell, LoadError } from '../../ui/Bits';
import { stockKey } from '../../queryKeys';
import { downloadSheet, rangeQuery } from './lib';
import { INITIAL_MOVE, type MoveForm, type MoveRow } from './types';
import { unwrapScan } from '@shared/label-payload';


export function MoveTab() {
  const { message } = AntApp.useApp();

  const [form] = Form.useForm<MoveForm>();
  const [filters, setFilters] = useState<MoveForm>(INITIAL_MOVE);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);
  const [exporting, setExporting] = useState(false);

  const baseQuery = useMemo(
    () => ({ q: filters.keyword?.trim() || undefined, ...rangeQuery(filters.range) }),
    [filters],
  );

  const params = useMemo(() => ({ page, pageSize, ...baseQuery }), [page, pageSize, baseQuery]);

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: stockKey('history-moves', params),
    queryFn: () =>
      api
        .get<Paged<MoveRow>>('/history/moves', params)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const submit = (values: MoveForm) => {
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
    setFilters(INITIAL_MOVE);
  };

  const exportNow = async (kind: 'xlsx' | 'csv') => {
    // 导出是整表取数，几十秒也有可能；连点会同时发多份大查询
    // （对照 `ModelStats.tsx` 那处早就有的这道闸）
    if (exporting) return;
    setExporting(true);
    try {
      await downloadSheet(
        { base: '/api/history/moves/export', kind, query: baseQuery, filename: '库位移动记录' },
        message,
      );
    } catch (err) {
      message.error((err as Error).message || '导出失败');
    } finally {
      setExporting(false);
    }
  };

  const rows = data?.items ?? [];

  return (
    <Flex vertical>
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form
          form={form}
          layout="vertical"
          initialValues={INITIAL_MOVE}
          onFinish={submit}
          onValuesChange={(changed) => {
            if (!('keyword' in changed)) form.submit();
          }}
        >
          <Row gutter={[16, 0]}>
            <Col xs={24} md={12} lg={7}>
              <Form.Item name="keyword" label="关键字">
                <Input autoComplete="off"
                  allowClear
                  prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,0.25)' }} />}
                  placeholder="按 SN 或操作人搜索"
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
              <Form.Item name="range" label="发生日期">
                <DatePicker.RangePicker style={{ width: '100%' }} />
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
              tooltip="导出当前筛选下的全部移动记录（不受分页影响，最多 2 万条）"
            />
            {data && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                共 <b className="wms-num">{data.total}</b> 次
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
            库位移动流水
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              机器在库位之间的搬移轨迹
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
{isError ? (
          <LoadError what="库位移动记录" error={error} onRetry={() => refetch()} retrying={isFetching} />
        ) : !isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的库位移动记录" />
        ) : (
          <Table<MoveRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 1020 }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '次', setPage, setPageSize })}
            columns={[
              { title: '时间', dataIndex: 'at', width: 180, render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span> },
              { title: '操作人', dataIndex: 'operator', width: 110 },
              {
                title: '移动路径',
                width: 300,
                render: (_, r) => (
                  <Flex align="center" gap={8} wrap={false}>
                    <Typography.Text className="wms-num" ellipsis={{ tooltip: r.from }} style={{ maxWidth: 130 }}>
                      {r.from}
                    </Typography.Text>
                    <Typography.Text type="secondary">→</Typography.Text>
                    <Typography.Text className="wms-num" ellipsis={{ tooltip: r.to }} style={{ maxWidth: 130 }}>
                      {r.to}
                    </Typography.Text>
                  </Flex>
                ),
              },
              { title: '台数', dataIndex: 'count', width: 80, align: 'right', render: (v: number) => <span className="wms-num">{v} 台</span> },
              {
                title: '序列号',
                width: 240,
                ellipsis: { showTitle: false },
                render: (_, r) =>
                  r.sns.length ? (
                    <Tooltip title={r.sns.join('、')}>
                      <span className="wms-sn">
                        {r.sns.slice(0, 3).join('、')}
                        {r.sns.length > 3 && (
                          <Typography.Text type="secondary"> 等 {r.sns.length} 台</Typography.Text>
                        )}
                      </span>
                    </Tooltip>
                  ) : (
                    <EmptyCell />
                  ),
              },
              { title: '仓库', dataIndex: 'warehouse', width: 110, render: (v: string) => v || <EmptyCell /> },
            ]}
          />
        )}
      </Card>
    </Flex>
  );
}
