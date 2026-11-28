import { useMemo, useRef, useState } from 'react';
import {
  App as AntApp,
  Alert,
  Button,
  Card,
  Col,
  Divider,
  Empty,
  Flex,
  Input,
  Radio,
  Row,
  Select,
  Table,
  Tag,
  theme,
  Typography,
} from 'antd';
import type { InputRef } from 'antd';
import { CameraOutlined, ClearOutlined, ScanOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import { LIMITS, OUTBOUND_TYPE_KEYS, OUTBOUND_TYPES, SERIAL_STATUS, outboundRequiresPartner, outboundRequiresTargetWarehouse } from '@shared/constants';
import type { Options } from '../types';
import { specLine } from '@shared/spec';
import { useIsMobile } from '../hooks/useIsMobile';
import { useSnResolve, type ResolvedSn } from '../hooks/useSnResolve';
import CameraScanner from '../components/CameraScanner';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, Money, SerialStatusTag, SnText } from '../ui/Bits';
import { stockKey } from '../queryKeys';

/**
 * 出库原因：卖出/借出/送修是日常三种，另外三种补齐系统里已经存在但界面进不去的路径 ——
 * 调拨（库位页的跨仓提示就指向这里）、报废（盘亏的落地方式）、其它出库。
 * 借出、送修都算「外借未还」，走对应入库类型归还。
 * 文案全部取自共享常量 OUTBOUND_TYPES，后端加字段前端自动跟上。
 */
// 清单与规则都取自 shared：以前这里手抄了三份（类型清单 / 必须挂客户的三种 / 必须选目标仓库的），
// 注释还写着"与后端 validateRefs 一致"——那种一致靠人记得改两处。现在后端和界面读同一个 requiresPartner。
const TYPE_KEYS = OUTBOUND_TYPE_KEYS;

/**
 * 后端 /stock/resolve 一次最多核对多少个：数字来自 `LIMITS.serialResolve`，
 * 与后端 zod 校验同一个出处（超了先拦住，别发注定失败的请求）。
 * 真正的预检/去抖/失败可见都在 `useSnResolve` 里，这里只留文案要用的常量。
 */
const MAX_RESOLVE = LIMITS.serialResolve;

/** 按商品分组后的出库明细行 */
interface SnGroup {
  name: string;
  priceCents: number;
  sns: string[];
}

interface DoneResult {
  orderNo: string;
  label: string;
  count: number;
}

export default function Outbound() {
  const { message, modal } = AntApp.useApp();
  const { token } = theme.useToken();
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const navigate = useNavigate();

  const [snText, setSnText] = useState('');
  const [type, setType] = useState<string>('SALE');
  /** 调拨的目标仓库（type=TRANSFER 时必填） */
  const [targetWarehouseId, setTargetWarehouseId] = useState<string | undefined>();
  const [partnerId, setPartnerId] = useState<string | undefined>();
  const [remark, setRemark] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const [result, setResult] = useState<DoneResult | null>(null);
  const snRef = useRef<InputRef>(null);

  const typeMeta = OUTBOUND_TYPES[type];
  const typeLabel = typeMeta?.label ?? type;
  const needPartner = outboundRequiresPartner(type);
  const needTargetWarehouse = outboundRequiresTargetWarehouse(type);
  const canWrite = can('outbound:write');

  /** 往来单位下拉：出库 / 借出要挂客户，只列客户类单位 */
  const options = useQuery({
    queryKey: stockKey('options'),
    queryFn: () => api.get<Options>('/options'),
    enabled: needPartner,
    staleTime: 60_000,
  });
  const partnerOptions = useMemo(
    () =>
      (options.data?.partners ?? [])
        .filter((p) => p.type === 'CUSTOMER' || p.type === 'BOTH')
        .map((p) => ({ value: p.id, label: p.name })),
    [options.data],
  );
  const partnerName = partnerOptions.find((p) => p.value === partnerId)?.label;

  /** 扫码 → 去抖 → 预检 → 核对，三步连同超限/失败的判断都在这个 hook 里 */
  const resolveView = useSnResolve(snText, { view: 'outbound' });
  const { sns, tooMany, query: resolve } = resolveView;

  const items = resolveView.items;
  const hits = resolveView.hits;

  /** 不能出库的：系统里没有，或状态不是「在库」 */
  const problems = useMemo(
    () => items.filter((i) => !i.found || i.status !== 'IN_STOCK'),
    [items],
  );
  const problemLines = useMemo(
    () =>
      problems.map((p) =>
        p.found
          ? `${p.sn}：当前状态为「${SERIAL_STATUS[p.status]?.label ?? p.status}」，不可出库`
          : `${p.sn}：系统中不存在，请先入库存档`,
      ),
    [problems],
  );

  /** 一张出库单只能出同一个仓库的货 */
  const warehouseNames = useMemo(
    () => [...new Set(hits.map((h) => h.warehouse?.name).filter((n): n is string => !!n))],
    [hits],
  );
  const mixedWarehouse = new Set(hits.map((h) => h.warehouse?.id)).size > 1;
  const warehouseId = hits[0]?.warehouse?.id;

  /** 按商品分组，生成出库明细行 */
  const grouped = useMemo(() => {
    const map = new Map<string, SnGroup>();
    for (const i of hits) {
      if (i.status !== 'IN_STOCK') continue;
      const g = map.get(i.productId) ?? {
        name: i.product?.name ?? '未知型号',
        priceCents: i.product?.priceCents ?? 0,
        sns: [] as string[],
      };
      g.sns.push(i.sn);
      map.set(i.productId, g);
    }
    return map;
  }, [hits]);

  const totalAmountCents = useMemo(() => {
    let sum = 0;
    for (const g of grouped.values()) sum += g.priceCents * g.sns.length;
    return sum;
  }, [grouped]);

  const ready =
    !tooMany &&
    sns.length > 0 &&
    items.length > 0 &&
    items.length === sns.length &&
    problems.length === 0 &&
    !mixedWarehouse &&
    !!warehouseId &&
    (!needPartner || !!partnerId) &&
    (!needTargetWarehouse || !!targetWarehouseId);

  /** 核对结果上方的提示条（全绿时不占位，让表格通栏） */
  const showWaiting = !tooMany && sns.length > 0 && items.length === 0 && resolve.isFetching;
  const hasNotices = tooMany || resolve.isError || problemLines.length > 0 || mixedWarehouse || showWaiting;

  /** 单据提交：建单 + 确认一次调用完成（服务端同一个事务），不再留孤儿草稿 */
  const submit = useMutation({
    mutationFn: async (): Promise<DoneResult> => {
      if (!warehouseId) throw new Error('未能确定发出仓库，请重新扫描');
      const lines = Array.from(grouped.entries()).map(([productId, g]) => ({
        productId,
        qty: g.sns.length,
        unitPriceCents: type === 'SALE' ? g.priceCents : 0,
        snList: g.sns,
      }));
      const order = await api.post<{ orderNo: string }>('/outbound', {
        type,
        partnerId: needPartner ? partnerId ?? null : null,
        targetWarehouseId: needTargetWarehouse ? targetWarehouseId ?? null : null,
        warehouseId,
        remark: remark.trim() || null,
        lines,
        confirm: true,
      });
      return { orderNo: order.orderNo, label: typeLabel, count: items.length };
    },
    onSuccess: (res) => {
      setResult(res);
      setSnText('');
      resolveView.reset();
      setRemark('');
      setPartnerId(undefined);
      refreshStockViews(queryClient);
      message.success(`${res.label}完成，共 ${res.count} 台`);
      setTimeout(() => snRef.current?.focus(), 100);
    },
    onError: (err) => {
      message.error((err as Error).message);
    },
  });

  const askConfirm = () => {
    if (!ready || submit.isPending) return;
    modal.confirm({
      title: `确认${typeLabel} ${items.length} 台？`,
      content: (
        <Flex vertical gap={4}>
          <Typography.Text>
            发出仓库：<b>{warehouseNames.join('、') || '—'}</b>
          </Typography.Text>
          {needPartner && (
            <Typography.Text>
              往来单位：<b>{partnerName ?? '未选（可不填）'}</b>
            </Typography.Text>
          )}
          {type === 'SALE' && (
            <Typography.Text>
              出库金额：<Money cents={totalAmountCents} />
            </Typography.Text>
          )}
        </Flex>
      ),
      okText: '确认出库',
      cancelText: '再想想',
      onOk: () => submit.mutateAsync(),
    });
  };

  const changeType = (next: string) => {
    setType(next);
    if (OUTBOUND_TYPES[next]?.partner !== 'CUSTOMER') setPartnerId(undefined);
    if (next !== 'TRANSFER') setTargetWarehouseId(undefined);
  };

  const clearInput = () => {
    setSnText('');
    resolveView.reset();
    snRef.current?.focus();
  };

  return (
    <PageContainer title="发货出库" desc="逐台扫描序列号，系统自动识别型号与库位，核对无误后一键出库">
      {result && (
        <Alert
          type="success"
          showIcon
          closable
          onClose={() => setResult(null)}
          style={{ marginBottom: 16 }}
          title={`${result.label}完成，共 ${result.count} 台`}
          description={
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              单据号{' '}
              <Typography.Text copyable className="wms-num">
                {result.orderNo}
              </Typography.Text>
              ，可在「出入库记录」中查询
            </Typography.Text>
          }
        />
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <Card
            className="wms-card"
            title="① 扫描要出库的机器"
            extra={
              <Flex align="center" gap={8}>
                {snText && (
                  <Button size="small" type="text" icon={<ClearOutlined />} onClick={clearInput}>
                    清空
                  </Button>
                )}
                <Button size="small" icon={<CameraOutlined />} onClick={() => setScanOpen(true)}>
                  相机扫码
                </Button>
                <Tag color={sns.length > 0 ? 'blue' : 'default'} className="wms-num">
                  {sns.length} 台
                </Tag>
              </Flex>
            }
          >
            <Input.TextArea
              ref={snRef}
              autoFocus
              value={snText}
              onChange={(e) => setSnText(e.target.value)}
              autoSize={{ minRows: 4, maxRows: 10 }}
              placeholder={'把光标放在这里，逐台扫码\n系统会立刻显示这是哪台机器、当前在哪个库位'}
              className="wms-sn"
              style={{ fontSize: 14 }}
            />
          </Card>

          <Card
            className="wms-card"
            style={{ marginTop: 16 }}
            title="② 核对机器"
            styles={{
              body: items.length
                ? { padding: 0 }
                : { padding: 32, minHeight: 260, display: 'flex', flexDirection: 'column', justifyContent: 'center' },
            }}
          >
            <Flex vertical gap={12} style={items.length && hasNotices ? { padding: '12px 16px 8px' } : undefined}>
              {sns.length === 0 && (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="等待扫描…把光标放在上方输入框逐台扫码即可" />
              )}

              {tooMany && (
                <Alert
                  type="warning"
                  showIcon
                  title={`一次最多核对 ${MAX_RESOLVE} 台，现在是 ${sns.length} 台`}
                  description="请分批出库：把其中一部分提交后，再扫剩下的。"
                />
              )}

              {showWaiting && (
                <Typography.Text type="secondary" style={{ textAlign: 'center' }}>
                  识别中…
                </Typography.Text>
              )}

              {!tooMany && resolve.isError && (
                <Alert
                  type="error"
                  showIcon
                  title="序列号核对失败"
                  description={
                    <Flex vertical gap={6}>
                      <Typography.Text style={{ fontSize: 12 }}>
                        {(resolve.error as Error)?.message ?? '网络或服务异常'} —— 表里没有东西
                        <b>不代表这些机器不存在</b>，是这次核对没成功，请重试。
                      </Typography.Text>
                      <Button size="small" loading={resolve.isFetching} onClick={() => resolve.refetch()}>
                        重试
                      </Button>
                    </Flex>
                  }
                />
              )}

              {!tooMany && problemLines.length > 0 && (
                <Alert
                  type="error"
                  showIcon
                  title={`有 ${problems.length} 台不能出库`}
                  description={
                    <Flex vertical gap={2}>
                      {problemLines.slice(0, 20).map((line) => (
                        <Typography.Text key={line} style={{ fontSize: 12 }}>
                          {line}
                        </Typography.Text>
                      ))}
                      {problemLines.length > 20 && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          另有 {problemLines.length - 20} 台同上，请分批核对。
                        </Typography.Text>
                      )}
                    </Flex>
                  }
                />
              )}

              {mixedWarehouse && (
                <Alert
                  type="warning"
                  showIcon
                  title="所扫机器分布在多个仓库"
                  description={`当前涉及：${warehouseNames.join('、') || '多个仓库'}。一张出库单只能出同一个仓库的货，请分开扫描。`}
                />
              )}
            </Flex>

            {items.length > 0 && (
              <Table<ResolvedSn>
                rowKey="sn"
                size="middle"
                loading={resolve.isPending || resolve.isFetching}
                dataSource={items}
                pagination={false}
                scroll={{ x: 950 }}
                columns={[
                  { title: '序列号', width: 180, fixed: 'left', render: (_, r) => <SnText value={r.sn} /> },
                  {
                    title: '型号',
                    width: 220,
                    ellipsis: true,
                    render: (_, r) =>
                      r.found ? (
                        r.product?.name ?? <EmptyCell />
                      ) : (
                        <Typography.Text type="danger">系统中不存在</Typography.Text>
                      ),
                  },
                  // 扫错机器最容易在配置上露馅（同型号不同 CPU/显卡），所以紧跟型号
                  { title: '配置', width: 220, ellipsis: true, render: (_, r) => (r.found ? specLine(r.product) || <EmptyCell /> : <EmptyCell />) },
                  {
                    title: '库位',
                    width: 110,
                    render: (_, r) =>
                      r.found ? (
                        r.location ? (
                          <Tag color="blue" variant="filled" className="wms-num">
                            {r.location.code}
                          </Tag>
                        ) : (
                          <Tag variant="filled">未归位</Tag>
                        )
                      ) : (
                        <EmptyCell />
                      ),
                  },
                  {
                    title: '状态',
                    width: 100,
                    align: 'center',
                    render: (_, r) => (r.found ? <SerialStatusTag status={r.status} /> : <Tag color="error">不存在</Tag>),
                  },
                  {
                    title: '仓库',
                    width: 120,
                    render: (_, r) => (r.found ? r.warehouse?.name ?? <EmptyCell /> : <EmptyCell />),
                  },
                ]}
              />
            )}
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card
            className="wms-card"
            title="③ 选择出库原因并确认"
            style={isMobile ? undefined : { position: 'sticky', top: 16 }}
          >
            <Flex vertical gap={14}>
              <Radio.Group value={type} onChange={(e) => changeType(e.target.value)} style={{ width: '100%' }}>
                <Flex vertical gap={6}>
                  {TYPE_KEYS.map((key) => {
                    const meta = OUTBOUND_TYPES[key];
                    const hint = [meta?.description, meta?.requiresReturn ? '公司资产，之后需归还入库' : '']
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <Radio key={key} value={key} style={{ width: '100%', padding: '4px 0' }}>
                        <Flex align="baseline" gap={8} wrap>
                          <Typography.Text strong>{meta?.label ?? key}</Typography.Text>
                          {hint && (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {hint}
                            </Typography.Text>
                          )}
                        </Flex>
                      </Radio>
                    );
                  })}
                </Flex>
              </Radio.Group>

              {needPartner && (
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    <span style={{ color: token.colorError, marginRight: 4 }}>*</span>客户
                  </Typography.Text>
                  <Select
                    style={{ width: '100%', marginTop: 6 }}
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder={partnerOptions.length ? '选择客户' : '暂无客户档案，先去客户管理新建'}
                    value={partnerId}
                    onChange={setPartnerId}
                    loading={options.isPending}
                    options={partnerOptions}
                    notFoundContent={
                      options.isFetching ? (
                        '加载中…'
                      ) : (
                        <Flex vertical align="center" gap={4} style={{ padding: '6px 0' }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            还没有客户档案
                          </Typography.Text>
                          <Button size="small" type="link" onClick={() => navigate('/customers')}>
                            去客户管理新建
                          </Button>
                        </Flex>
                      )
                    }
                  />
                </div>
              )}

              {needTargetWarehouse && (
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    <span style={{ color: token.colorError, marginRight: 4 }}>*</span>目标仓库
                  </Typography.Text>
                  <Select
                    style={{ width: '100%', marginTop: 6 }}
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="调到哪个仓库"
                    value={targetWarehouseId}
                    onChange={setTargetWarehouseId}
                    loading={options.isPending}
                    options={(options.data?.warehouses ?? [])
                      .filter((w) => w.id !== warehouseId)
                      .map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` }))}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    调拨会同时记一出一进两条流水，时间相同；机器到目标仓后仍是「在库」
                  </Typography.Text>
                </div>
              )}

              <Input
                maxLength={500}
                placeholder="备注（可选）：经手人、快递单号等"
                value={remark}
                onChange={(e) => setRemark(e.target.value)}
              />

              <Divider style={{ margin: '4px 0' }} />

              <Flex justify="space-between" align="baseline">
                <Typography.Text type="secondary">本次出库</Typography.Text>
                <span className="wms-num" style={{ fontSize: 22, fontWeight: 700, color: token.colorPrimary }}>
                  {items.length} 台
                </span>
              </Flex>

              {grouped.size > 0 && (
                <Flex vertical gap={4}>
                  {Array.from(grouped.entries()).map(([id, g]) => (
                    <Flex key={id} justify="space-between" gap={12}>
                      <Typography.Text type="secondary" ellipsis style={{ fontSize: 13, maxWidth: '70%' }}>
                        {g.name}
                      </Typography.Text>
                      <Typography.Text className="wms-num" style={{ fontSize: 13 }}>
                        {g.sns.length} 台
                      </Typography.Text>
                    </Flex>
                  ))}
                  {type === 'SALE' && (
                    <Flex justify="space-between" align="baseline" style={{ marginTop: 4 }}>
                      <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                        预计出库金额
                      </Typography.Text>
                      <Money cents={totalAmountCents} />
                    </Flex>
                  )}
                </Flex>
              )}

              <Button
                type="primary"
                size="large"
                block
                icon={<ScanOutlined />}
                loading={submit.isPending}
                disabled={!ready || !canWrite}
                onClick={askConfirm}
                style={{ height: 48, fontSize: 16 }}
              >
                确认出库
              </Button>

              {!canWrite ? (
                <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
                  当前角色没有出库操作权限
                </Typography.Text>
              ) : (
                !ready &&
                sns.length > 0 &&
                !tooMany && (
                  <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
                    所有机器都存在、都在库、且同属一个仓库时才能出库
                  </Typography.Text>
                )
              )}
            </Flex>
          </Card>
        </Col>
      </Row>

      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="扫要出库的机器"
        onDetect={(code) => setSnText((prev) => (prev ? `${prev}\n${code}` : code))}
      />
    </PageContainer>
  );
}
