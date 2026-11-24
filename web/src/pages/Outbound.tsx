import { useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Alert, Button, Card, Col, Empty, Input, Radio, Row, Space, Tag, Typography } from 'antd';
import { CheckCircleFilled, ExportOutlined, ScanOutlined, CameraOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { parseSn } from '../utils';
import { useIsMobile } from '../hooks/useIsMobile';
import CameraScanner from '../components/CameraScanner';
import { SERIAL_STATUS } from '@shared/constants';
import type { SerialItem } from '../types';

type Resolved = (SerialItem & { found: boolean }) | { sn: string; found: false };

const TYPES = [
  { value: 'SALE', label: '出库', desc: '正常卖出' },
  { value: 'LOAN', label: '借出', desc: '' },
  { value: 'REPAIR', label: '送修', desc: '修好后要入库' },
];

export default function Outbound() {
  const { message } = AntApp.useApp();
  const [snText, setSnText] = useState('');
  const [debounced, setDebounced] = useState('');
  const [type, setType] = useState('SALE');
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ orderNo: string; count: number; label: string } | null>(null);
  const snRef = useRef<any>(null);
  const isMobile = useIsMobile();
  const [scanOpen, setScanOpen] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(snText), 350);
    return () => clearTimeout(t);
  }, [snText]);

  const sns = useMemo(() => parseSn(debounced), [debounced]);

  // 后端一次最多核对 500 个序列号，超了先在界面上说清楚，别发一个注定失败的请求
  const MAX_RESOLVE = 500;
  const tooMany = sns.length > MAX_RESOLVE;

  const resolve = useQuery({
    queryKey: ['resolve', sns.join('|')],
    queryFn: () => api.post<{ items: Resolved[] }>('/stock/resolve', { sns }),
    enabled: sns.length > 0 && !tooMany,
    staleTime: 0,
  });

  const items = (resolve.data?.items ?? []) as any[];
  const problems = items.filter((i) => !i.found || i.status !== 'IN_STOCK');
  const warehouses = [...new Set(items.filter((i) => i.found).map((i) => i.warehouse?.id))];
  const mixedWarehouse = warehouses.length > 1;
  const ready = items.length > 0 && sns.length === items.length && problems.length === 0 && !mixedWarehouse;

  const grouped = useMemo(() => {
    const map = new Map<string, { name: string; price: number; sns: string[] }>();
    for (const i of items) {
      if (!i.found || i.status !== 'IN_STOCK') continue;
      const g = map.get(i.product.id) ?? { name: i.product.name, price: i.product.priceCents ?? 0, sns: [] as string[] };
      g.sns.push(i.sn);
      map.set(i.product.id, g);
    }
    return map;
  }, [items]);

  const submit = async () => {
    if (!ready) return;
    setSaving(true);
    try {
      const warehouseId = items[0].warehouse.id;
      const lines = Array.from(grouped.entries()).map(([productId, g]) => ({
        productId,
        qty: g.sns.length,
        unitPriceCents: type === 'SALE' ? g.price : 0,
        snList: g.sns,
      }));

      const draft = await api.post<{ id: string; orderNo: string }>('/outbound', {
        type,
        warehouseId,
        remark: remark || null,
        lines,
      });
      await api.post(`/outbound/${draft.id}/confirm`);

      setResult({
        orderNo: draft.orderNo,
        count: items.length,
        label: TYPES.find((t) => t.value === type)?.label ?? type,
      });
      setSnText('');
      setDebounced('');
      setRemark('');
      resolve.refetch();
      message.success('出库完成');
      setTimeout(() => snRef.current?.focus(), 100);
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ maxWidth: 1180, margin: '0 auto' }}>
      <div style={{ marginBottom: 16, display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          <ExportOutlined style={{ color: '#fa8c16', marginRight: 8 }} />
          电脑出库
        </Typography.Title>
        <Typography.Text type="secondary">扫序列号即可，系统自动识别型号和所在库位</Typography.Text>
      </div>

      {result && (
        <Card style={{ marginBottom: 16, borderColor: '#b7eb8f', background: '#f6ffed' }} styles={{ body: { padding: '16px 22px' } }}>
          <Space size={14}>
            <CheckCircleFilled style={{ color: '#52c41a', fontSize: 30 }} />
            <div>
              <div style={{ fontSize: 16, fontWeight: 600 }}>
                {result.label}完成，共 {result.count} 台
              </div>
              <div style={{ color: '#666', fontSize: 13, marginTop: 2 }}>单据号 {result.orderNo}</div>
            </div>
          </Space>
        </Card>
      )}

      <Row gutter={16}>
        <Col xs={24} lg={15}>
          <Card
            size="small"
            title="① 扫描要出库的机器"
            extra={
              <Space size={8}>
                <Button size="small" icon={<CameraOutlined />} onClick={() => setScanOpen(true)}>
                  相机扫码
                </Button>
                <Tag color={sns.length > 0 ? 'orange' : 'default'}>{sns.length} 台</Tag>
              </Space>
            }
          >
            <Input.TextArea
              ref={snRef}
              autoFocus
              value={snText}
              onChange={(e) => setSnText(e.target.value)}
              autoSize={{ minRows: 4, maxRows: 10 }}
              placeholder={'把光标放在这里，逐台扫码\n系统会立刻显示这是哪台机器、当前在哪个库位'}
              style={{ fontFamily: 'Consolas, monospace', fontSize: 15 }}
            />
          </Card>

          <Card size="small" title="② 核对机器" style={{ marginTop: 14 }} styles={{ body: { padding: items.length ? 0 : 16 } }}>
            {sns.length === 0 && <div style={{ color: '#999', textAlign: 'center', padding: '16px 0' }}>等待扫描…</div>}

            {tooMany && (
              <Alert
                type="warning"
                showIcon
                style={{ margin: 12 }}
                message={`一次最多核对 ${MAX_RESOLVE} 台，现在是 ${sns.length} 台`}
                description="请分批出库：把其中一部分提交后，再扫剩下的。"
              />
            )}

            {!tooMany && sns.length > 0 && resolve.isFetching && (
              <div style={{ color: '#999', textAlign: 'center', padding: 16 }}>识别中…</div>
            )}

            {problems.length > 0 && (
              <Alert
                type="error"
                showIcon
                style={{ margin: 12 }}
                message={`有 ${problems.length} 台不能出库`}
                description={problems
                  .map((p) => (p.found ? `${p.sn}：当前状态为「${SERIAL_STATUS[p.status]?.label ?? p.status}」` : `${p.sn}：系统中不存在`))
                  .join('；')}
              />
            )}

            {items.length > 0 && (
              <div>
                {items.map((i) => {
                  const bad = !i.found || i.status !== 'IN_STOCK';
                  return isMobile ? (
                    <div
                      key={i.sn}
                      style={{
                        padding: '9px 12px',
                        borderBottom: '1px solid #f5f5f5',
                        background: bad ? '#fff2f0' : undefined,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontFamily: 'Consolas, monospace', fontSize: 13 }}>{i.sn}</span>
                        {i.found ? (
                          <Tag color={SERIAL_STATUS[i.status]?.color}>{SERIAL_STATUS[i.status]?.label}</Tag>
                        ) : (
                          <Tag color="red">不存在</Tag>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: '#888', marginTop: 3 }}>
                        {i.found ? i.product?.name : '系统中没有这个序列号'}
                        {i.found && ` · 库位 ${i.location?.code ?? '未归位'}`}
                      </div>
                    </div>
                  ) : (
                    <div
                      key={i.sn}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '1.2fr 2fr 1fr 0.9fr',
                        gap: 10,
                        alignItems: 'center',
                        padding: '9px 14px',
                        borderBottom: '1px solid #f5f5f5',
                        fontSize: 13,
                        background: bad ? '#fff2f0' : undefined,
                      }}
                    >
                      <span style={{ fontFamily: 'Consolas, monospace' }}>{i.sn}</span>
                      <span>{i.found ? i.product?.name : <Typography.Text type="danger">未找到</Typography.Text>}</span>
                      <span>
                        {i.found ? (
                          <Tag color="blue">{i.location?.code ?? '未归位'}</Tag>
                        ) : (
                          <Typography.Text type="danger">—</Typography.Text>
                        )}
                      </span>
                      <span>
                        {i.found ? (
                          <Tag color={SERIAL_STATUS[i.status]?.color}>{SERIAL_STATUS[i.status]?.label}</Tag>
                        ) : (
                          <Tag color="red">不存在</Tag>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {mixedWarehouse && (
              <Alert
                type="warning"
                showIcon
                style={{ margin: 12 }}
                message="所扫机器分布在多个仓库"
                description="一张出库单只能处理同一个仓库的机器，请分开扫描。"
              />
            )}
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card size="small" title="③ 选择出库原因" style={{ position: 'sticky', top: 0 }}>
            <Radio.Group value={type} onChange={(e) => setType(e.target.value)} style={{ width: '100%' }}>
              <Space direction="vertical" style={{ width: '100%' }}>
                {TYPES.map((t) => (
                  <Radio key={t.value} value={t.value} style={{ width: '100%', padding: '6px 0' }}>
                    <span style={{ fontWeight: 500 }}>{t.label}</span>
                    {t.desc && <span style={{ color: '#999', marginLeft: 8, fontSize: 12 }}>{t.desc}</span>}
                  </Radio>
                ))}
              </Space>
            </Radio.Group>

            <Input
              placeholder="备注（可选）：客户、单号等"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
              style={{ marginTop: 14 }}
            />

            <div style={{ margin: '14px 0 10px', borderTop: '1px solid #f0f0f0', paddingTop: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#666', fontSize: 13 }}>
                <span>本次出库</span>
                <span style={{ fontSize: 18, fontWeight: 700, color: '#fa8c16' }}>{items.length} 台</span>
              </div>
              {Array.from(grouped.entries()).map(([id, g]) => (
                <div key={id} style={{ display: 'flex', justifyContent: 'space-between', color: '#888', fontSize: 12, marginTop: 4 }}>
                  <span>{g.name}</span>
                  <span>{g.sns.length} 台</span>
                </div>
              ))}
            </div>

            <Button
              type="primary"
              size="large"
              block
              icon={<ScanOutlined />}
              loading={saving}
              disabled={!ready}
              onClick={submit}
              style={{ height: 48, fontSize: 16 }}
            >
              确认出库
            </Button>
            {!ready && sns.length > 0 && (
              <div style={{ color: '#bbb', fontSize: 12, marginTop: 8, textAlign: 'center' }}>
                所有机器都在库且同属一个仓库时才能出库
              </div>
            )}
          </Card>
        </Col>
      </Row>

      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="扫要出库的机器"
        onDetect={(code) => setSnText((prev) => (prev ? `${prev}\n${code}` : code))}
      />
    </div>
  );
}
