import { useMemo, useState } from 'react';
import { tablePagination } from '../ui/pagination';
import { App as AntApp, Button, Card, Col, Empty, Flex, Form, Input, Row, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate } from '../api';
import type { Options, Paged, SerialItem } from '../types';
import { PAGINATION, SERIAL_STATUS } from '@shared/constants';
import { BRAND } from '../theme';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, LoadError, Money, SerialStatusTag, SnText, SpecsTruncatedHint } from '../ui/Bits';
import { stockKey } from '../queryKeys';
import { SpecAutoComplete } from '../ui/SpecAutoComplete';
import { unwrapScan } from '@shared/label-payload';

interface Filters {
  sn?: string;
  model?: string;
  cpu?: string;
  gpu?: string;
  memDisk?: string;
  status?: string;
}

const INITIAL: Filters = { status: 'IN_STOCK' };

export default function Query() {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<Filters>();
  const [filters, setFilters] = useState<Filters>(INITIAL);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);


  /** 型号 / CPU / 显卡的候选值来自 /options 的 specs（去重后的字面值，含停用型号） */
  const options = useQuery({
    queryKey: stockKey('options'),
    queryFn: () => api.get<Options>('/options').catch((err) => { message.error((err as Error).message); throw err; }),
    retry: 0,
  });
  const specs = options.data?.specs;

  /** 「内存/硬盘」合写一栏：16+512 → 内存 16、硬盘 512 */
  const params = useMemo(() => {
    const mem = (filters.memDisk ?? '').trim();
    let ram = mem;
    let disk: string | undefined;
    if (mem.includes('+')) {
      const [a = '', b = ''] = mem.split('+');
      ram = a.trim();
      disk = b.trim();
    }
    return {
      page,
      pageSize,
      sn: filters.sn || undefined,
      model: filters.model || undefined,
      cpu: filters.cpu || undefined,
      gpu: filters.gpu || undefined,
      ram: ram || undefined,
      disk: disk || undefined,
      status: filters.status || 'IN_STOCK',
      sort: 'location',
    };
  }, [filters, page, pageSize]);

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: stockKey('query-serials', params),
    queryFn: () =>
      api
        .get<Paged<SerialItem>>('/stock/serials', params)
        .catch((err) => {
          message.error((err as Error).message);
          throw err;
        }),
  });

  const submit = (values: Filters) => {
    setPage(1);
    setFilters(values);
  };

  const reset = () => {
    // 必须用 `resetFields()`（它回到 `<Form initialValues>`），不能用
    // `form.setFieldsValue(INITIAL)`：后者只清它**列出来的那几个键**。
    // `INITIAL` 里只有 `status`，于是点完「重置」列表查的是全部在库机器，
    // 型号 / CPU / 显卡 / 序列号那几格却还显示着上一次的条件 —— 界面说的和查的不是一回事
    // （2026-11-30 由界面走查的筛选流程当场抓到：`/query 点「重置」之后下拉「型号」还显示着…`）。
    form.resetFields();
    setPage(1);
    setFilters(INITIAL);
  };

  const rows = data?.items ?? [];
  const locCount = new Set(rows.map((r) => r.location?.code ?? '未归位')).size;

  return (
    <PageContainer title="库位查询" desc="按型号、配置或序列号查机器放在哪个库位，不填条件即查看全部在库机器">
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form form={form} layout="vertical" initialValues={INITIAL} onFinish={submit}>
          <Row gutter={[16, 0]}>
            <Col xs={24} md={12} lg={6}>
              <Form.Item name="model" label="型号">
                <SpecAutoComplete options={specs?.models} placeholder="如 ThinkPad X1 Carbon" onSubmit={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={5} lg={4}>
              <Form.Item name="cpu" label="CPU">
                <SpecAutoComplete options={specs?.cpus} placeholder="如 i7-1365U" onSubmit={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={3} lg={3}>
              <Form.Item name="gpu" label="显卡">
                <SpecAutoComplete options={specs?.gpus} placeholder="如 核显" onSubmit={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={4} lg={4}>
              <Form.Item name="memDisk" label="内存 / 硬盘" tooltip="可以只填一个，也可以填 16+512 同时匹配">
                <Input allowClear placeholder="16+512" autoComplete="off" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={5} lg={4}>
              <Form.Item name="sn" label="序列号">
                <Input
                  allowClear
                  placeholder="扫码或输入"
                  autoComplete="off"
                  // 扫到自家标签的混淆码时先换成序列号再提交（与待还清单同一判据）
                  onPressEnter={(e) => {
                    const v = unwrapScan(e.currentTarget.value);
                    if (v !== e.currentTarget.value) form.setFieldValue('sn', v);
                    form.submit();
                  }}
                />
              </Form.Item>
            </Col>
            <Col xs={12} md={5} lg={3}>
              <Form.Item name="status" label="状态">
                <Select
                  options={[
                    { value: 'IN_STOCK', label: '在库' },
                    { value: 'ALL', label: '全部状态' },
                    ...Object.entries(SERIAL_STATUS)
                      .filter(([k]) => k !== 'IN_STOCK')
                      .map(([k, v]) => ({ value: k, label: v.label })),
                  ]}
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
            <SpecsTruncatedHint truncated={specs?.truncated} />
            {data && rows.length > 0 && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                本页涉及 <b style={{ color: BRAND.primary }}>{locCount}</b> 个库位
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
            查询结果
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{data?.total ?? 0}</b> 台
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
{isError ? (
          <LoadError what="机器列表" error={error} onRetry={() => refetch()} retrying={isFetching} />
        ) : !isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的机器，试试放宽状态或清空条件" />
        ) : (
          <Table<SerialItem>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 1280 }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '台', setPage, setPageSize })}
            columns={[
              {
                title: '库位',
                width: 110,
                fixed: 'left',
                render: (_, r) =>
                  r.location ? (
                    <Tag color="blue" variant="filled" className="wms-num" style={{ fontSize: 14, fontWeight: 600, padding: '2px 10px' }}>
                      {r.location.code}
                    </Tag>
                  ) : (
                    <Tag variant="filled">未归位</Tag>
                  ),
              },
              { title: '序列号', width: 170, render: (_, r) => <SnText value={r.sn} /> },
              { title: '型号', width: 220, ellipsis: true, render: (_, r) => r.product?.name ?? <EmptyCell /> },
              { title: 'CPU', width: 130, render: (_, r) => r.product?.cpu || <EmptyCell /> },
              { title: '显卡', width: 100, render: (_, r) => r.product?.gpu || <EmptyCell /> },
              {
                title: '内存 / 硬盘',
                width: 150,
                ellipsis: true,
                render: (_, r) =>
                  [r.product?.ram, r.product?.disk].filter(Boolean).join(' / ') || <EmptyCell />,
              },
              { title: '状态', dataIndex: 'status', width: 90, align: 'center', render: (v) => <SerialStatusTag status={v} /> },
              { title: '入库日期', dataIndex: 'inboundAt', width: 110, render: (v) => <span className="wms-num">{fmtDate(v)}</span> },
              { title: '入库价', dataIndex: 'costCents', width: 110, align: 'right', render: (v) => <Money cents={v} /> },
              { title: '入库人', dataIndex: 'handler', width: 100, render: (v) => v || <EmptyCell /> },
              {
                title: '备注',
                dataIndex: 'remark',
                width: 180,
                ellipsis: { showTitle: false },
                render: (v) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />),
              },
              { title: '仓库', width: 110, render: (_, r) => r.warehouse?.name ?? <EmptyCell /> },
            ]}
          />
        )}
      </Card>
    </PageContainer>
  );
}
