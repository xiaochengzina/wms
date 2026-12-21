/**
 * 「审计日志」那一块（从 `Settings.tsx` 原样搬出，JSX、文案、列定义一字未改）。
 *
 * 中文标签与配色取自 ./constants 的 ACTION_LABELS / actionColor：
 * 后端新加埋点时这里查不到就原样显示动作名，不至于变成空白。
 */
import { useMemo, useState } from 'react';
import { tablePagination } from '../../ui/pagination';
import { App, Button, Card, Col, DatePicker, Empty, Flex, Form, Input, Row, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Dayjs } from 'dayjs';
import { api, fmtDateTime, showError } from '../../api';
import { AuditRow, Paged } from '../../types';
import { PAGINATION } from '@shared/constants';
import { EmptyCell, LoadError } from '../../ui/Bits';
import { ACTION_LABELS, actionColor, detailText } from './constants';

interface AuditFormValues {
  action?: string;
  username?: string;
  range?: [Dayjs, Dayjs] | null;
}

interface AuditFilters {
  action?: string;
  username?: string;
  from?: string;
  to?: string;
}

function AuditSection() {
  const { message } = App.useApp();
  const [form] = Form.useForm<AuditFormValues>();
  const [filters, setFilters] = useState<AuditFilters>({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);

  const actions = useQuery({
    queryKey: ['system', 'audit-actions'],
    queryFn: () => api.get<string[]>('/audit/actions'),
    staleTime: 5 * 60_000,
  });

  const params = useMemo(() => ({ page, pageSize, ...filters }), [page, pageSize, filters]);

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['system', 'audit', params],
    queryFn: () => api.get<Paged<AuditRow>>('/audit', params).catch(showError((c) => message.error(c))),
  });

  const rows = data?.items ?? [];

  const submit = (v: AuditFormValues) => {
    setPage(1);
    setFilters({
      action: v.action && v.action !== 'ALL' ? v.action : undefined,
      username: v.username?.trim() || undefined,
      from: v.range?.[0]?.format('YYYY-MM-DD'),
      to: v.range?.[1]?.format('YYYY-MM-DD'),
    });
  };

  const reset = () => {
    form.resetFields();
    setPage(1);
    setFilters({});
  };

  return (
    <Flex vertical gap={16}>
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form form={form} layout="vertical" onFinish={submit}>
          <Row gutter={[16, 0]}>
            <Col xs={12} md={8} lg={6}>
              <Form.Item name="action" label="动作类型">
                <Select
                  placeholder="全部动作"
                  showSearch
                  options={[
                    { value: 'ALL', label: '全部动作' },
                    ...(actions.data ?? []).map((a) => ({ value: a, label: ACTION_LABELS[a] ?? a })),
                  ]}
                />
              </Form.Item>
            </Col>
            <Col xs={12} md={8} lg={5}>
              <Form.Item name="username" label="操作人">
                <Input autoComplete="off" allowClear placeholder="用户名" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={24} md={8} lg={8}>
              <Form.Item name="range" label="时间范围">
                <DatePicker.RangePicker style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching && !isLoading}>
              查询
            </Button>
            <Button onClick={reset}>重置</Button>
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        title={
          <span>
            操作日志
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{data?.total ?? 0}</b> 条
            </Typography.Text>
          </span>
        }
        styles={{ body: isLoading || rows.length ? { padding: 0 } : { padding: 32 } }}
      >
{isError ? (
          <LoadError what="审计日志" error={error} onRetry={() => refetch()} retrying={isFetching} />
        ) : !isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的操作记录，试试放宽时间范围" />
        ) : (
          <Table<AuditRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 960 }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '条', setPage, setPageSize })}
            columns={[
              {
                title: '时间',
                dataIndex: 'at',
                width: 180,
                render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
              },
              {
                title: '操作人',
                dataIndex: 'username',
                width: 110,
                render: (v: string) => v || <EmptyCell />,
              },
              {
                title: '动作',
                dataIndex: 'action',
                width: 150,
                render: (v: string) => <Tag color={actionColor(v)}>{ACTION_LABELS[v] ?? v}</Tag>,
              },
              {
                title: '对象',
                width: 180,
                render: (_, r) =>
                  r.targetType ? (
                    <Flex gap={6} align="center" wrap>
                      <Tag variant="filled">{r.targetType}</Tag>
                      {r.targetId && (
                        <Tooltip title={r.targetId}>
                          <Typography.Text className="wms-num" style={{ fontSize: 12 }}>
                            {r.targetId.slice(0, 8)}…
                          </Typography.Text>
                        </Tooltip>
                      )}
                    </Flex>
                  ) : (
                    <EmptyCell />
                  ),
              },
              {
                title: '详情',
                dataIndex: 'detail',
                ellipsis: { showTitle: false },
                render: (v: string | null) => {
                  const t = detailText(v);
                  return t ? (
                    <Tooltip title={t}>
                      <span style={{ fontSize: 12 }}>{t}</span>
                    </Tooltip>
                  ) : (
                    <EmptyCell />
                  );
                },
              },
              {
                title: 'IP',
                dataIndex: 'ip',
                width: 120,
                render: (v: string | null) => (v ? <span className="wms-num">{v}</span> : <EmptyCell />),
              },
            ]}
          />
        )}
      </Card>
    </Flex>
  );
}

export default AuditSection;
