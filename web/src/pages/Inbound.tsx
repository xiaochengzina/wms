import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, App as AntApp, Button, Card, Col, DatePicker, Empty, Form, Input, InputNumber, Row, Space, Tag, Typography,
} from 'antd';
import { CheckCircleFilled, ImportOutlined, PrinterOutlined, ScanOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, fmtDate } from '../api';
import { parsePastedRow, type PastedRow } from '@shared/pastedRow';
import { qtyColor } from '../utils';
import SerialLabel, { PrintLabel, type LabelData } from '../components/SerialLabel';
import { LABEL } from '../label';
import type { Options, ScreenData } from '../types';

interface QuickResult {
  orderNo: string;
  sn: string;
  model: string;
  product: { sku: string; name: string; cpu?: string; gpu?: string; ram?: string; disk?: string };
  location: { code: string; name: string };
  createdProduct: boolean;
  /** 入库价（元），前端补上，用于打标签 */
  costYuan?: number | null;
  /** 下面两个是前端补上的，用于打标签 */
  inboundAt?: string;
  handler?: string;
}

const COLUMN_HINT = [
  ['1', '入库日期'],
  ['2', '型号'],
  ['3', 'CPU'],
  ['4', '显卡（空 = 核显）'],
  ['5', '内存/硬盘（如 16+512）'],
  ['6', '入库价格'],
  ['7', 'SN'],
  ['8', '入库人'],
  ['9~11', '空列'],
  ['12', '备注'],
];

export default function Inbound() {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const pasteRef = useRef<any>(null);
  const [rawText, setRawText] = useState('');
  const [parsed, setParsed] = useState<PastedRow | null>(null);
  const [warehouseId, setWarehouseId] = useState<string>();
  const [locationId, setLocationId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<QuickResult | null>(null);

  // 入库成功后自动调起标签打印（可在 label.ts 里关闭 autoPrint）
  useEffect(() => {
    if (!result || !LABEL.autoPrint) return;
    const t = setTimeout(() => window.print(), 300);
    return () => clearTimeout(t);
  }, [result]);

  const options = useQuery({ queryKey: ['options'], queryFn: () => api.get<Options>('/options') });
  const screen = useQuery({
    queryKey: ['screen'],
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    refetchInterval: 30_000,
  });

  const activeWarehouseId = useMemo(() => {
    const list = options.data?.warehouses ?? [];
    return warehouseId ?? list[0]?.id;
  }, [warehouseId, options.data?.warehouses]);

  const locations = useMemo(
    () => (screen.data?.locations ?? []).filter((l) => l.warehouseId === activeWarehouseId),
    [screen.data?.locations, activeWarehouseId],
  );
  const selectedLocation = locations.find((l) => l.id === locationId);

  // 手输 SN 时顺便查一下有没有重复
  const snValue = Form.useWatch('sn', form) as string | undefined;
  const dupCheck = useQuery({
    queryKey: ['sn-check', snValue],
    queryFn: () => api.post<{ items: any[] }>('/stock/resolve', { sns: [String(snValue).trim().toUpperCase()] }),
    enabled: !!snValue && String(snValue).trim().length >= 4,
    staleTime: 5_000,
  });
  const dupHit = dupCheck.data?.items?.[0];

  // 标签数据：屏幕上用来预览，打印时由 PrintLabel 渲染到 body 上
  const labelData: LabelData | null = result
    ? {
        sn: result.sn,
        model: result.model,
        cpu: result.product.cpu,
        gpu: result.product.gpu,
        ram: result.product.ram,
        disk: result.product.disk,
        inboundAt: result.inboundAt,
        handler: result.handler,
        priceYuan: result.costYuan,
      }
    : null;

  const handleRaw = (text: string) => {
    setRawText(text);
    const p = parsePastedRow(text);
    setParsed(p);
    if (text.trim()) {
      form.setFieldsValue({
        date: p.date ? dayjs(p.date) : null,
        model: p.model,
        cpu: p.cpu,
        gpu: p.gpu,
        ram: p.ram,
        disk: p.disk,
        costYuan: p.costYuan,
        sn: p.sn,
        handler: p.handler,
        remark: p.remark,
      });
    }
  };

  const submit = async () => {
    const values = await form.validateFields();
    if (!locationId) return message.warning('请选择机器放在哪个库位');

    setSaving(true);
    try {
      const res = await api.post<QuickResult>('/inbound/quick', {
        raw: rawText,
        date: values.date ? dayjs(values.date).format('YYYY-MM-DD') : null,
        model: values.model,
        cpu: values.cpu,
        gpu: values.gpu,
        ram: values.ram,
        disk: values.disk,
        costYuan: values.costYuan ?? null,
        sn: values.sn,
        handler: values.handler,
        remark: values.remark,
        warehouseId: activeWarehouseId,
        locationId,
      });
      setResult({
        ...res,
        // 今天的单子带上时刻（打标签用）；补录的历史单只有日期
        inboundAt: values.date && !dayjs(values.date).isSame(dayjs(), 'day')
          ? dayjs(values.date).format('YYYY-MM-DD')
          : new Date().toISOString(),
        handler: values.handler,
        costYuan: values.costYuan ?? null,
      });
      setRawText('');
      setParsed(null);
      form.resetFields();
      screen.refetch();
      message.success(`已入库，请放到 ${res.location.code}`);
      // 连续入库：焦点回到粘贴框，可以直接粘下一行
      setTimeout(() => pasteRef.current?.focus(), 120);
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ maxWidth: 1180, margin: '0 auto' }}>
      <div style={{ marginBottom: 14, display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          <ImportOutlined style={{ color: '#1668dc', marginRight: 8 }} />
          电脑入库
        </Typography.Title>
        <Typography.Text type="secondary">从 Excel 复制一行 → 核对 → 选库位，一次入一台</Typography.Text>
      </div>

      {result && (
        <Card style={{ marginBottom: 14, borderColor: '#b7eb8f', background: '#f6ffed' }} styles={{ body: { padding: '16px 22px' } }}>
          <Row gutter={16} align="middle">
            <Col flex="auto">
              <Space align="start" size={16}>
                <CheckCircleFilled style={{ color: '#52c41a', fontSize: 32, marginTop: 2 }} />
                <div>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>
                    已入库 · 单据 {result.orderNo}
                    {result.createdProduct && <Tag color="blue" style={{ marginLeft: 8 }}>新建了型号</Tag>}
                  </div>
                  <div style={{ marginTop: 6, fontSize: 15 }}>
                    请放到库位
                    <span style={{ fontSize: 26, fontWeight: 800, color: '#1668dc', margin: '0 8px' }}>{result.location.code}</span>
                    <span style={{ color: '#666' }}>（{result.location.name}）</span>
                  </div>
                  <div style={{ marginTop: 4, color: '#666', fontSize: 13 }}>
                    {result.model} · <span style={{ fontFamily: 'Consolas, monospace' }}>{result.sn}</span>
                  </div>
                  <Space style={{ marginTop: 12 }}>
                    <Button icon={<PrinterOutlined />} onClick={() => window.print()}>
                      重新打印标签
                    </Button>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      标签纸 {LABEL.widthMm}×{LABEL.heightMm}mm 热敏（打印时纸张选
                      {LABEL.widthMm}×{LABEL.heightMm}mm，方向会自动横向；显示纵向说明纸张还没选对）
                    </Typography.Text>
                  </Space>
                </div>
              </Space>
            </Col>
            <Col flex="none">
              <SerialLabel data={labelData!} />
            </Col>
          </Row>
        </Card>
      )}

      <Row gutter={16}>
        <Col xs={24} lg={16}>
          <Card
            size="small"
            title="① 粘贴 Excel 里的一整行"
            extra={
              rawText && (
                <Button size="small" type="link" onClick={() => handleRaw('')}>
                  清空
                </Button>
              )
            }
          >
            <Input.TextArea
              ref={pasteRef}
              autoFocus
              value={rawText}
              onChange={(e) => handleRaw(e.target.value)}
              autoSize={{ minRows: 3, maxRows: 6 }}
              placeholder={'在这里按 Ctrl+V 粘贴（整行一起复制，包含制表符）\n格式：日期 → 型号 → CPU → 显卡 → 内存/硬盘 → 价格 → SN → 入库人 → 空 → 空 → 空 → 备注'}
              style={{ fontFamily: 'Consolas, monospace', fontSize: 14 }}
            />
            {parsed && parsed.issues.length > 0 && (
              <Alert
                type="warning"
                showIcon
                style={{ marginTop: 10 }}
                message="这行数据有问题"
                description={parsed.issues.join('；')}
              />
            )}
            {dupHit?.found && (
              <Alert
                type="error"
                showIcon
                style={{ marginTop: 10 }}
                message={`序列号 ${dupHit.sn} 已经在系统里了`}
                description="这台机器之前已经入过库，不能重复入库。"
              />
            )}
          </Card>

          <Card size="small" title="② 核对信息（可直接修改）" style={{ marginTop: 14 }}>
            <Form form={form} layout="vertical" requiredMark={false}>
              <Row gutter={12}>
                <Col xs={12} md={8}>
                  <Form.Item name="date" label="入库日期">
                    <DatePicker style={{ width: '100%' }} placeholder="选择日期" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={16}>
                  <Form.Item name="model" label="型号" rules={[{ required: true, message: '型号不能为空' }]}>
                    <Input placeholder="例如 ThinkPad X1 Carbon Gen 12" />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={12}>
                <Col xs={12} md={6}>
                  <Form.Item name="cpu" label="CPU">
                    <Input placeholder="i7-1365U" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="gpu" label="显卡" tooltip="留空即核显">
                    <Input placeholder="核显" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="ram" label="内存">
                    <Input placeholder="16G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="disk" label="硬盘">
                    <Input placeholder="512G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="costYuan" label="入库价（元）">
                    <InputNumber min={0} precision={2} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={12}>
                <Col xs={24} md={10}>
                  <Form.Item
                    name="sn"
                    label="序列号 SN"
                    rules={[
                      { required: true, message: '序列号不能为空' },
                      { pattern: /^[A-Za-z0-9\-_.]+$/, message: '只允许字母数字和 - _ .' },
                    ]}
                  >
                    <Input placeholder="扫码或粘贴" style={{ fontFamily: 'Consolas, monospace' }} />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="handler" label="入库人">
                    <Input placeholder="从表格带入" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={8}>
                  <Form.Item name="remark" label="备注">
                    <Input placeholder="可选" />
                  </Form.Item>
                </Col>
              </Row>
            </Form>
          </Card>

          <Card
            size="small"
            title="③ 选择库位"
            style={{ marginTop: 14 }}
            extra={
              selectedLocation ? (
                <Typography.Text>
                  已选 <b style={{ color: '#1668dc', fontSize: 16 }}>{selectedLocation.code}</b>
                </Typography.Text>
              ) : (
                <Typography.Text type="warning">尚未选择</Typography.Text>
              )
            }
          >
            {locations.length === 0 ? (
              <Empty description="该仓库还没有库位，请先到「系统维护 → 仓库/库位」添加" />
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 8 }}>
                {locations.map((l) => {
                  const st = qtyColor(l.qty);
                  const active = l.id === locationId;
                  return (
                    <div
                      key={l.id}
                      onClick={() => setLocationId(l.id)}
                      style={{
                        ...st,
                        borderRadius: 8,
                        padding: '8px 10px',
                        cursor: 'pointer',
                        outline: active ? '2px solid #1668dc' : 'none',
                        outlineOffset: 1,
                      }}
                    >
                      <div style={{ fontSize: 12 }}>{l.code}</div>
                      <div style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2 }}>
                        {l.qty}
                        <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 2 }}>台</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          <Button
            type="primary"
            size="large"
            block
            icon={<ScanOutlined />}
            loading={saving}
            disabled={!!dupHit?.found}
            onClick={submit}
            style={{ height: 50, fontSize: 16, marginTop: 14 }}
          >
            确认入库
          </Button>
        </Col>

        <Col xs={24} lg={8}>
          <Card size="small" title="这行数据按这个顺序读取" style={{ position: 'sticky', top: 0 }}>
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              {COLUMN_HINT.map(([n, label]) => (
                <div key={n} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                  <span style={{ color: '#999' }}>第 {n} 列</span>
                  <span>{label}</span>
                </div>
              ))}
            </Space>
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid #f0f0f0', color: '#999', fontSize: 12, lineHeight: 1.7 }}>
              型号不用提前建档：系统会按「型号 + CPU + 显卡 + 内存 + 硬盘」自动匹配，没有就创建一个新型号。
              同一型号再次入库会复用原型号并更新成本价。
            </div>
          </Card>

          {parsed?.date && (
            <Card size="small" title="上次解析结果" style={{ marginTop: 14 }}>
              <Space direction="vertical" size={4} style={{ width: '100%', fontSize: 13 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: '#999' }}>入库日期</span>
                  <span>{fmtDate(parsed.date)}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: '#999' }}>配置</span>
                  <span>
                    {[parsed.cpu, parsed.gpu, parsed.ram, parsed.disk].filter(Boolean).join(' / ')}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: '#999' }}>序列号</span>
                  <span style={{ fontFamily: 'Consolas, monospace' }}>{parsed.sn || '—'}</span>
                </div>
              </Space>
            </Card>
          )}
        </Col>
      </Row>

      {/* 打印时只渲染这一张，屏幕上那张预览不参与打印 */}
      <PrintLabel data={labelData} />
    </div>
  );
}
