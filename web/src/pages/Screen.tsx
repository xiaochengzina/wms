import { useMemo, useState } from 'react';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Empty,
  Flex,
  Input,
  Modal,
  Row,
  Skeleton,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  AppstoreOutlined,
  ArrowRightOutlined,
  CloseCircleFilled,
  DatabaseOutlined,
  DesktopOutlined,
  FieldTimeOutlined,
  LaptopOutlined,
  PayCircleOutlined,
  ReloadOutlined,
  ScanOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate, fmtDateTime } from '../api';
import type { LedgerRow, ScreenData, SerialItem } from '../types';
import { SERIAL_STATUS } from '@shared/constants';
import { BRAND, CHART_COLORS } from '../theme';
import PageContainer from '../ui/PageContainer';
import { Money, SnText } from '../ui/Bits';

interface ActiveLoc {
  id: string;
  code: string;
  name: string;
}

/** 库位热度色阶：antd 官方蓝 1→6 级，越深机器越多 */
const HEAT = [
  { bg: '#f5faff', border: '#e6f0fa', text: '#8298b8' },
  { bg: '#e6f4ff', border: '#bae0ff', text: '#0958d9' },
  { bg: '#bae0ff', border: '#91caff', text: '#0958d9' },
  { bg: '#91caff', border: '#69b1ff', text: '#002c8c' },
  { bg: '#69b1ff', border: '#4096ff', text: '#001a52' },
  { bg: '#1677ff', border: '#0958d9', text: '#ffffff' },
];

function heat(qty: number) {
  if (qty <= 0) return HEAT[0];
  if (qty <= 2) return HEAT[1];
  if (qty <= 5) return HEAT[2];
  if (qty <= 10) return HEAT[3];
  if (qty <= 20) return HEAT[4];
  return HEAT[5];
}

export default function Screen() {
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const [keyword, setKeyword] = useState('');
  const [locating, setLocating] = useState(false);
  const [hit, setHit] = useState<SerialItem | null>(null);
  const [miss, setMiss] = useState<string | null>(null);
  const [activeLoc, setActiveLoc] = useState<ActiveLoc | null>(null);

  const { data, dataUpdatedAt, isFetching, refetch } = useQuery({
    queryKey: ['screen'],
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    refetchInterval: 30_000,
  });

  const locSerials = useQuery({
    queryKey: ['screen-location-serials', activeLoc?.id],
    queryFn: () =>
      api.get<{ items: SerialItem[]; total: number }>('/stock/serials', {
        locationId: activeLoc!.id,
        pageSize: 200,
      }),
    enabled: !!activeLoc,
  });

  const recent = useQuery({
    queryKey: ['screen-recent'],
    queryFn: () => api.get<{ items: LedgerRow[] }>('/stock/ledger', { pageSize: 8 }),
    refetchInterval: 30_000,
  });

  const totals = data?.totals;

  const byWarehouse = useMemo(() => {
    const groups = new Map<string, { id: string; name: string; items: ScreenData['locations'] }>();
    for (const l of data?.locations ?? []) {
      const g = groups.get(l.warehouseId) ?? { id: l.warehouseId, name: l.warehouseName, items: [] };
      g.items.push(l);
      groups.set(l.warehouseId, g);
    }
    return Array.from(groups.values());
  }, [data?.locations]);

  const locate = async (raw?: string) => {
    const sn = (raw ?? keyword).trim().toUpperCase();
    if (!sn) return;
    setLocating(true);
    setMiss(null);
    setHit(null);
    try {
      const res = await api.post<{ items: (SerialItem & { found: boolean })[] }>('/stock/resolve', { sns: [sn] });
      const item = res.items[0];
      if (!item?.found) setMiss(sn);
      else if (item.status !== 'IN_STOCK')
        setMiss(`${sn} 不在库（状态：${SERIAL_STATUS[item.status]?.label ?? item.status}）`);
      else setHit(item);
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setLocating(false);
      setKeyword('');
    }
  };

  const maxModel = Math.max(1, data?.models?.[0]?.qty ?? 1);

  return (
    <PageContainer
      title={
        <Flex align="center" gap={10}>
          库存大屏
          {isFetching && (
            <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              刷新中…
            </Typography.Text>
          )}
        </Flex>
      }
      desc={`数据每 30 秒自动刷新 · 更新于 ${
        dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
      }`}
      extra={
        <Button icon={<ReloadOutlined />} loading={isFetching} onClick={() => refetch()}>
          刷新
        </Button>
      }
    >
      {/* 顶部：扫码定位 + 核心指标 */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <div
            style={{
              borderRadius: 12,
              padding: '28px 28px 22px',
              background: `linear-gradient(120deg, ${BRAND.siderTo} 0%, #0f3f7e 45%, ${BRAND.primary} 100%)`,
              color: '#fff',
              height: '100%',
              position: 'relative',
              overflow: 'hidden',
              boxShadow: '0 12px 32px rgba(9, 40, 90, 0.28)',
            }}
          >
            {/* 装饰光圈 */}
            <div
              style={{
                position: 'absolute',
                inset: '-40% -10% auto auto',
                width: 320,
                height: 320,
                borderRadius: '50%',
                background: 'radial-gradient(circle, rgba(255,255,255,0.16), transparent 60%)',
                pointerEvents: 'none',
              }}
            />
            <Typography.Text style={{ color: 'rgba(255,255,255,0.92)', fontSize: 18, fontWeight: 600 }}>
              <ScanOutlined style={{ marginRight: 8 }} />
              找机器，扫一下就行
            </Typography.Text>
            <div style={{ marginTop: 6, color: 'rgba(255,255,255,0.6)', fontSize: 13 }}>
              扫码枪或输入序列号，立刻知道这台笔记本放在哪个库位
            </div>
            <Input.Search
              size="large"
              allowClear
              autoFocus
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onSearch={locate}
              placeholder="扫描 / 输入序列号后回车"
              enterButton="定位库位"
              loading={locating}
              style={{ marginTop: 18, maxWidth: 560 }}
            />
            <Flex gap={20} wrap style={{ marginTop: 16, fontSize: 13, color: 'rgba(255,255,255,0.75)' }}>
              <span>
                在库 <b className="wms-num" style={{ fontSize: 16 }}>{totals?.qty ?? '-'}</b> 台
              </span>
              <span>
                库位 <b className="wms-num" style={{ fontSize: 16 }}>{totals?.locationCount ?? '-'}</b> 个
              </span>
              <span>
                未归位{' '}
                <b className="wms-num" style={{ fontSize: 16, color: (totals?.unassigned ?? 0) > 0 ? '#ffc53d' : undefined }}>
                  {totals?.unassigned ?? '-'}
                </b>{' '}
                台
              </span>
            </Flex>
          </div>
        </Col>
        <Col xs={24} lg={9}>
          <Row gutter={[16, 16]} style={{ height: '100%' }}>
            {(
              [
                {
                  title: '在库机器',
                  value: totals?.qty,
                  prefix: undefined,
                  suffix: '台',
                  icon: <DatabaseOutlined />,
                  color: CHART_COLORS[0],
                  hint: '当前状态为「在库」的序列号总数',
                },
                {
                  title: '在库货值',
                  value: totals ? (totals.valueCents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : undefined,
                  prefix: '¥',
                  suffix: '元',
                  icon: <PayCircleOutlined />,
                  color: CHART_COLORS[2],
                  hint: '按各机入库成本合计',
                },
                {
                  title: '在库机型',
                  value: totals?.productKinds,
                  prefix: undefined,
                  suffix: '种',
                  icon: <LaptopOutlined />,
                  color: CHART_COLORS[4],
                  hint: (data?.modelsTotal ?? 0) > 0 ? `细分配置 ${data?.modelsTotal} 种` : '含不同 CPU / 显卡配置',
                },
                {
                  title: '外借未还',
                  value: totals?.loaned,
                  prefix: undefined,
                  suffix: '台',
                  icon: <FieldTimeOutlined />,
                  color: (totals?.loaned ?? 0) > 0 ? '#fa8c16' : CHART_COLORS[1],
                  hint: '借出 + 送修，需走归还流程',
                },
              ] as const
            ).map((k) => (
              <Col xs={12} key={k.title}>
                <Card className="wms-card" styles={{ body: { padding: 18 } }} style={{ height: '100%' }}>
                  <Flex align="center" gap={8}>
                    <span style={{ color: k.color, fontSize: 18 }}>{k.icon}</span>
                    <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                      {k.title}
                    </Typography.Text>
                  </Flex>
                  {totals === undefined ? (
                    <Skeleton active paragraph={false} title={{ width: '50%' }} style={{ marginTop: 12 }} />
                  ) : (
                    <div className="wms-num" style={{ marginTop: 6, fontSize: 26, fontWeight: 600 }}>
                      {k.prefix ?? ''}
                      {k.value ?? 0}
                      <span style={{ fontSize: 13, fontWeight: 400, color: 'rgba(0,0,0,0.45)', marginLeft: 5 }}>
                        {k.suffix}
                      </span>
                    </div>
                  )}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {k.hint}
                  </Typography.Text>
                </Card>
              </Col>
            ))}
          </Row>
        </Col>
      </Row>

      {/* 中部：库位分布 + 机型 TOP */}
      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} lg={15}>
          <Card
            className="wms-card"
            title={
              <Flex align="center" gap={8}>
                <AppstoreOutlined style={{ color: BRAND.primary }} />
                库位分布
              </Flex>
            }
            extra={
              (totals?.unassigned ?? 0) > 0 ? (
                <Tag color="error">未归位 {totals?.unassigned} 台 · 请入库时指定库位</Tag>
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  颜色越深机器越多 · 点击查看明细
                </Typography.Text>
              )
            }
            styles={{ body: { minHeight: 280 } }}
          >
            {totals === undefined ? (
              <Skeleton active paragraph={{ rows: 5 }} />
            ) : byWarehouse.length === 0 ? (
              <Empty description="还没有仓库和库位，先去「库位管理」创建" />
            ) : (
              byWarehouse.map((g) => (
                <div key={g.id} style={{ marginBottom: 18 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {g.name} ·{' '}
                    <b className="wms-num" style={{ color: 'rgba(0,0,0,0.65)' }}>
                      {g.items.reduce((s, x) => s + x.qty, 0)}
                    </b>{' '}
                    台
                  </Typography.Text>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))',
                      gap: 8,
                      marginTop: 8,
                    }}
                  >
                    {g.items.map((l) => {
                      const st = heat(l.qty);
                      return (
                        <Tooltip key={l.id} title={`${l.code} ${l.name} · ${l.qty} 台`}>
                          <div
                            role="button"
                            onClick={() => setActiveLoc(l)}
                            style={{
                              background: st.bg,
                              border: `1px solid ${st.border}`,
                              color: st.text,
                              borderRadius: 10,
                              padding: '8px 12px',
                              cursor: 'pointer',
                              transition: 'transform .15s ease, box-shadow .15s ease',
                            }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.transform = 'translateY(-2px)';
                              e.currentTarget.style.boxShadow = '0 6px 14px rgba(22,119,255,0.18)';
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.transform = '';
                              e.currentTarget.style.boxShadow = '';
                            }}
                          >
                            <div style={{ fontSize: 12, fontWeight: 500 }}>{l.code}</div>
                            <div className="wms-num" style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.25 }}>
                              {l.qty}
                              <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 3 }}>台</span>
                            </div>
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card
            className="wms-card"
            title={
              <Flex align="center" gap={8}>
                <LaptopOutlined style={{ color: BRAND.primary }} />
                在库机型 TOP
              </Flex>
            }
            extra={
              <Typography.Link onClick={() => navigate('/models')}>
                查看全部 <ArrowRightOutlined style={{ fontSize: 11 }} />
              </Typography.Link>
            }
            styles={{ body: { minHeight: 280 } }}
          >
            {!data ? (
              <Skeleton active paragraph={{ rows: 6 }} />
            ) : data.models.length === 0 ? (
              <Empty description="暂无在库机器" />
            ) : (
              <Flex vertical gap={14}>
                {data.models.map((p) => {
                  const pct = Math.round((p.qty / maxModel) * 100);
                  return (
                    <div
                      key={`${p.name}|${p.cpu}|${p.gpu}`}
                      role="button"
                      onClick={() => navigate('/models')}
                      style={{ cursor: 'pointer', textAlign: 'left' }}
                    >
                      <Flex justify="space-between" gap={8} style={{ fontSize: 13 }}>
                        <Typography.Text ellipsis style={{ maxWidth: '75%' }} strong>
                          {p.name}
                        </Typography.Text>
                        <span className="wms-num" style={{ color: BRAND.primary, fontWeight: 600 }}>
                          {p.qty}
                        </span>
                      </Flex>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
                        {[p.cpu, p.gpu || '核显'].filter(Boolean).join(' · ')} · {p.ram}/{p.disk}
                      </Typography.Text>
                      <div style={{ height: 6, background: '#f0f2f5', borderRadius: 999, marginTop: 6 }}>
                        <div
                          style={{
                            width: `${pct}%`,
                            height: '100%',
                            borderRadius: 999,
                            background: `linear-gradient(90deg, ${BRAND.primary}, #69b1ff)`,
                            transition: 'width .4s ease',
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                {data.modelsTotal > data.models.length && (
                  <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
                    还有 {data.modelsTotal - data.models.length} 种配置 · 点「查看全部」
                  </Typography.Text>
                )}
                <Flex justify="space-between" style={{ borderTop: '1px dashed #eef0f4', paddingTop: 12 }}>
                  <Typography.Text type="secondary">在库成本合计</Typography.Text>
                  <Money cents={totals?.valueCents} />
                </Flex>
              </Flex>
            )}
          </Card>
        </Col>
      </Row>

      {/* 底部：最近流水 */}
      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={
          <Flex align="center" gap={8}>
            <DesktopOutlined style={{ color: BRAND.primary }} />
            最近出入库
          </Flex>
        }
        styles={{ body: { padding: 0 } }}
        extra={
          <Typography.Link onClick={() => navigate('/history')}>
            全部记录 <ArrowRightOutlined style={{ fontSize: 11 }} />
          </Typography.Link>
        }
      >
        <Table
          size="middle"
          rowKey="id"
          pagination={false}
          scroll={{ x: 760 }}
          loading={recent.isLoading}
          dataSource={recent.data?.items ?? []}
          locale={{ emptyText: <Empty description="暂无流水记录" /> }}
          columns={[
            { title: '时间', dataIndex: 'occurredAt', width: 150, render: (v) => <span className="wms-num">{fmtDateTime(v)}</span> },
            {
              title: '方向',
              dataIndex: 'direction',
              width: 80,
              render: (v: string) => (v === 'IN' ? <Tag color="success">入库</Tag> : <Tag color="warning">出库</Tag>),
            },
            { title: '商品', render: (_, r) => r.product?.name ?? '—', ellipsis: true },
            { title: '序列号', width: 170, render: (_, r) => <SnText value={r.serial?.sn} /> },
            { title: '数量', dataIndex: 'qty', width: 70, align: 'right', render: (v: number) => <span className="wms-num">{v}</span> },
            { title: '单据号', dataIndex: 'bizNo', width: 170, render: (v) => <span className="wms-sn">{v}</span> },
          ]}
        />
      </Card>

      {/* 定位结果弹窗 */}
      <Modal open={!!hit || !!miss} footer={null} width={520} centered onCancel={() => { setHit(null); setMiss(null); }}>
        {hit ? (
          <Flex vertical align="center" style={{ padding: '18px 0 10px', textAlign: 'center' }}>
            <Typography.Text type="secondary" style={{ letterSpacing: 4 }}>
              这台机器在库位
            </Typography.Text>
            <div
              className="wms-num"
              style={{
                fontSize: 72,
                fontWeight: 800,
                lineHeight: 1.15,
                letterSpacing: 4,
                background: `linear-gradient(135deg, ${BRAND.primary}, #00b4ff)`,
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
              }}
            >
              {hit.location?.code ?? '未归位'}
            </div>
            {hit.location?.name && (
              <Typography.Text type="secondary">{hit.location.name}</Typography.Text>
            )}
            <div style={{ marginTop: 18, fontSize: 14 }}>
              {hit.product?.name}
              <span style={{ margin: '0 10px', color: '#d9d9d9' }}>|</span>
              <SnText value={hit.sn} />
            </div>
            <Typography.Text type="secondary" style={{ marginTop: 6, fontSize: 12 }}>
              {hit.warehouse?.name} · 入库 {fmtDate(hit.inboundAt)}
            </Typography.Text>
          </Flex>
        ) : (
          <Flex vertical align="center" style={{ padding: '24px 0 16px', textAlign: 'center' }}>
            <CloseCircleFilled style={{ fontSize: 44, color: '#ff4d4f' }} />
            <Typography.Title level={4} style={{ margin: '12px 0 4px' }}>
              未找到
            </Typography.Title>
            <Typography.Text>{miss}</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
              可能已出库，或者序列号输错了
            </Typography.Text>
          </Flex>
        )}
      </Modal>

      {/* 库位明细弹窗 */}
      <Modal
        open={!!activeLoc}
        onCancel={() => setActiveLoc(null)}
        footer={null}
        width={720}
        centered
        title={
          activeLoc && (
            <Flex align="baseline" gap={10}>
              <span>
                <Typography.Text type="secondary" style={{ fontSize: 14, fontWeight: 400 }}>
                  库位{' '}
                </Typography.Text>
                <span style={{ color: BRAND.primary, fontWeight: 700 }}>{activeLoc.code}</span>
              </span>
              <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                {activeLoc.name}
              </Typography.Text>
            </Flex>
          )
        }
      >
        <Table
          size="middle"
          rowKey="id"
          loading={locSerials.isLoading}
          pagination={false}
          dataSource={locSerials.data?.items ?? []}
          locale={{ emptyText: <Empty description="这个库位目前是空的" /> }}
          columns={[
            { title: '序列号', dataIndex: 'sn', render: (v) => <SnText value={v} /> },
            { title: '型号', ellipsis: true, render: (_, r) => r.product?.name ?? '—' },
            { title: '配置', render: (_, r) => [r.product?.cpu, r.product?.ram, r.product?.disk].filter(Boolean).join(' / ') || '—' },
            { title: '入库日期', dataIndex: 'inboundAt', width: 120, render: (v) => fmtDate(v) },
          ]}
        />
      </Modal>
    </PageContainer>
  );
}
