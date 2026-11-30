/**
 * 入库页的展示块（成功卡 / 说明卡 / 解析结果卡 / 库位选择卡 / 待确认草稿表）。
 * 从 Inbound.tsx 原样搬出（巨页拆分），文案、样式数值、列定义一字未改；
 * 只是把"读页面里的状态"改成"从 props 接"。
 *
 * 为什么放在一个文件里：这五块都是**纯展示**（没有 query、没有 mutation、没有自己的 useState），
 * 而页面里剩下的粘贴框 + 核对表单 + 相机扫码是另一回事（它们共享同一个 Form 实例）。
 * 拆成五个 30 行的文件只会让"改一列"要在标签页之间跳五次。
 */
import type { ReactNode } from 'react';
import {
  Alert, Button, Card, Col, Empty, Flex, Row, Select, Table, Tag, Tooltip, Typography, theme,
} from 'antd';
import { CheckCircleFilled, PrinterOutlined, ReloadOutlined } from '@ant-design/icons';
import { fmtDate } from '../../api';
import { INBOUND_TYPES } from '@shared/constants';
import { specLine } from '@shared/spec';
import { heatColor, heatRange } from '../../utils';
import { LABEL } from '../../label';
import SerialLabel, { type LabelData } from '../../components/SerialLabel';
import { EmptyCell, Money, SnText } from '../../ui/Bits';
import type { Order, ScreenData } from '../../types';

/** 仓库下拉只需要这三列：/options 与 /stock/screen 的仓库投影字段集不一样，别混用 */
type WarehouseOption = { id: string; code: string; name: string };
import type { PastedRow } from '@shared/pastedRow';
import type { QuickResult } from './types';

/** 入库成功后的那张绿卡：放哪、贴什么标签，都在这一屏说完 */
export function SuccessCard({
  result,
  labelData,
  onPrint,
}: {
  result: QuickResult;
  labelData: LabelData | null;
  onPrint: () => void;
}) {
  const { token } = theme.useToken();
  return (
    <Card
      className="wms-card"
      style={{ border: `1px solid ${token.colorSuccessBorder}`, background: token.colorSuccessBg, marginBottom: 16 }}
      styles={{ body: { padding: 20 } }}
    >
      <Row gutter={[16, 16]} align="middle">
        <Col xs={24} lg={16}>
          <Flex align="flex-start" gap={14}>
            <CheckCircleFilled style={{ color: token.colorSuccess, fontSize: 30, marginTop: 2 }} />
            <Flex vertical gap={6} style={{ flex: 1, minWidth: 0 }}>
              <Typography.Text strong style={{ fontSize: 15 }}>
                已入库 · 单据 <span className="wms-num">{result.orderNo}</span>
                {result.createdProduct && (
                  <Tag color="blue" style={{ marginLeft: 8 }}>
                    新建了型号
                  </Tag>
                )}
              </Typography.Text>
              <div>
                <Typography.Text>请放到库位</Typography.Text>
                <span
                  className="wms-num"
                  style={{ fontSize: 26, fontWeight: 800, color: token.colorPrimary, margin: '0 8px', verticalAlign: -2 }}
                >
                  {result.location.code}
                </span>
                <Typography.Text type="secondary">（{result.location.name}）</Typography.Text>
              </div>
              <Typography.Text type="secondary">
                {result.model} · <SnText value={result.sn} />
              </Typography.Text>
              <Flex gap={12} align="center" wrap style={{ marginTop: 6 }}>
                <Button icon={<PrinterOutlined />} onClick={onPrint}>
                  重新打印标签
                </Button>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  标签纸 {LABEL.widthMm}×{LABEL.heightMm}mm 热敏（打印时纸张选 {LABEL.widthMm}×{LABEL.heightMm}
                  mm，方向会自动横向；显示纵向说明纸张还没选对）
                </Typography.Text>
              </Flex>
            </Flex>
          </Flex>
        </Col>
        <Col xs={24} lg={8}>
          <Flex justify="center">
            <SerialLabel data={labelData!} />
          </Flex>
        </Col>
      </Row>
    </Card>
  );
}

/** 右列的"第 N 列是什么"说明卡 */
export function ColumnHintCard({ hint }: { hint: [string, string][] }) {
  return (
    <Flex vertical gap={6}>
      {hint.map(([n, label]) => (
        <Flex key={n} justify="space-between" style={{ fontSize: 13 }}>
          <Typography.Text type="secondary">第 {n} 列</Typography.Text>
          <span>{label}</span>
        </Flex>
      ))}
    </Flex>
  );
}

/**
 * 「Excel 行解析结果」卡。
 * 配置那一格必须走 `specLine()`：手拼会把留空的显卡段整个省掉，而显卡留空在业务上是
 * "核显"这个**明确事实**，不是"没填"。同一行数据在②卡与这里必须说同一句话，
 * 由 scripts/ui-check.mjs 的 inbound-parse-card 逐格对共享解析器 + 对②卡字段。
 */
export function ParseResultCard({ parsed }: { parsed: PastedRow }) {
  const rows: [string, ReactNode][] = [
    ['入库日期', <span className="wms-num">{parsed.date ? fmtDate(parsed.date) : <EmptyCell />}</span>],
    [
      '型号',
      <Typography.Text ellipsis style={{ maxWidth: '60%' }}>
        {parsed.model || <EmptyCell />}
      </Typography.Text>,
    ],
    [
      '配置',
      <span>{specLine(parsed) || <EmptyCell />}</span>,
    ],
    ['入库价', <span className="wms-num">{parsed.costYuan != null ? `¥${parsed.costYuan.toLocaleString('zh-CN')}` : <EmptyCell />}</span>],
    ['序列号', <SnText value={parsed.sn} />],
    ['入库人', <span>{parsed.handler || <EmptyCell />}</span>],
  ];
  return (
    <Flex vertical gap={6} style={{ fontSize: 13 }}>
      {rows.map(([label, value]) => (
        <Flex key={label} justify="space-between" gap={12}>
          <Typography.Text type="secondary">{label}</Typography.Text>
          {value}
        </Flex>
      ))}
    </Flex>
  );
}

/** ③ 选择库位：热力块 + 仓库切换。取数失败绝不能退化成"该仓库还没有库位" */
export function LocationPickerCard({
  locations,
  locationId,
  selectedLocation,
  warehouses,
  warehouseId,
  screenIsError,
  screenError,
  screenRetrying,
  onSelect,
  onWarehouseChange,
  onRetry,
}: {
  locations: ScreenData['locations'];
  locationId: string | undefined;
  selectedLocation: ScreenData['locations'][number] | undefined;
  warehouses: WarehouseOption[];
  warehouseId: string | undefined;
  screenIsError: boolean;
  screenError: unknown;
  screenRetrying: boolean;
  onSelect: (id: string) => void;
  onWarehouseChange: (id: string) => void;
  onRetry: () => void;
}) {
  const { token } = theme.useToken();
  const heatAll = heatRange(locations.map((l) => l.qty));
  return (
    <Card
      className="wms-card"
      title="③ 选择库位"
      extra={
        <Flex gap={10} align="center" wrap>
          <Select
            size="small"
            style={{ minWidth: 140 }}
            // 没有 Form.Item 标签，读屏和走查台账都只能靠 aria-label 认它（见 DESIGN.md 前端约定）
            aria-label="入库仓库"
            value={warehouseId}
            onChange={onWarehouseChange}
            placeholder="选择仓库"
            options={warehouses.map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` }))}
          />
          {selectedLocation ? (
            <Typography.Text>
              已选{' '}
              <b className="wms-num" style={{ color: token.colorPrimary, fontSize: 16 }}>
                {selectedLocation.code}
              </b>
            </Typography.Text>
          ) : (
            <Typography.Text type="warning">尚未选择</Typography.Text>
          )}
        </Flex>
      }
    >
      {screenIsError ? (
        // 取数失败绝不能退化成"该仓库还没有库位"：那是让操作员以为库位被删了，
        // 而真相只是一次网络抖动。二者必须长得不一样。
        <Alert
          type="error"
          showIcon
          title="库位列表没取到"
          description={
            <Flex vertical gap={6}>
              <Typography.Text style={{ fontSize: 12 }}>
                {(screenError as Error)?.message ?? '网络或服务异常'} —— 下面不是"没有库位"，是没拿到数据，重试即可。
              </Typography.Text>
              <Button size="small" loading={screenRetrying} onClick={onRetry}>
                重试
              </Button>
            </Flex>
          }
        />
      ) : locations.length === 0 ? (
        <Empty description="该仓库还没有库位，请先到「系统维护 → 仓库/库位」添加" />
      ) : (
        <Flex wrap gap={8}>
          {locations.map((l) => {
            const st = heatColor(l.qty, heatAll);
            const active = l.id === locationId;
            return (
              <div
                key={l.id}
                role="button"
                tabIndex={0}
                aria-label={`库位 ${l.code} ${l.name}，${l.qty} 台`}
                onClick={() => onSelect(l.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(l.id);
                  }
                }}
                style={{
                  background: st.bg,
                  color: st.text,
                  border: `1px solid ${active ? token.colorPrimary : st.border}`,
                  borderRadius: 10,
                  padding: '8px 12px',
                  minWidth: 96,
                  cursor: 'pointer',
                  outline: active ? `2px solid ${token.colorPrimary}` : 'none',
                  outlineOffset: 1,
                }}
              >
                <div className="wms-num" style={{ fontSize: 12 }}>
                  {l.code}
                </div>
                <div className="wms-num" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2 }}>
                  {l.qty}
                  <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 2 }}>台</span>
                </div>
              </div>
            );
          })}
        </Flex>
      )}
    </Card>
  );
}

/**
 * 待确认入库单。
 *
 * 失败时这张卡也必须在：原来整张卡挂在 `draftRows.length > 0` 上，于是查询失败 = 卡片根本不渲染，
 * 里面那段"草稿列表没取到 + 重试"永远是死代码，用户看到的只是"一张待确认的单都没有"。
 * 这条由 scripts/ui-check.mjs 的 inbound-drafts 钉住（注入 500 后必须看到"没取到"而不是"没有草稿"）。
 */
export function DraftsCard({
  rows,
  total,
  loading,
  fetching,
  isError,
  error,
  canWrite,
  confirmingId,
  confirmPending,
  onRefresh,
  onRetry,
  onConfirm,
  onCancelDraft,
}: {
  rows: Order[];
  total: number;
  loading: boolean;
  fetching: boolean;
  isError: boolean;
  error: unknown;
  canWrite: boolean;
  confirmingId: string | undefined;
  confirmPending: boolean;
  onRefresh: () => void;
  onRetry: () => void;
  onConfirm: (id: string) => void;
  onCancelDraft: (order: Order) => void;
}) {
  return (
    <Card
      className="wms-card"
      title={
        <span>
          待确认入库单
          <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
            共 <b className="wms-num">{total}</b> 张草稿
          </Typography.Text>
        </span>
      }
      extra={
        <Tooltip title="刷新">
          <Button size="small" type="text" aria-label="刷新草稿列表" icon={<ReloadOutlined />} loading={fetching} onClick={onRefresh} />
        </Tooltip>
      }
      styles={{ body: { padding: 0 } }}
    >
      <Table<Order>
        rowKey="id"
        size="small"
        loading={loading}
        dataSource={rows}
        locale={{
          emptyText: isError ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <Flex vertical align="center" gap={6}>
                  <Typography.Text type="danger">
                    草稿列表没取到：{(error as Error)?.message ?? '网络或服务异常'}
                  </Typography.Text>
                  <Button size="small" onClick={onRetry}>重试</Button>
                </Flex>
              }
            />
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有待确认的草稿入库单" />
          ),
        }}
        pagination={false}
        scroll={{ x: 528 }}
        columns={[
          {
            // 这张卡在右栏（lg=8），容器只有 536px：单号 + 类型两行叠在一列里，
            // 否则七列的表在这里必然出横向滚动条（1080p 是主要目标分辨率）
            title: '单号 / 类型',
            width: 134,
            render: (_, o) => (
              <Flex vertical gap={0}>
                <span className="wms-num">{o.orderNo}</span>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {INBOUND_TYPES[o.type]?.label ?? o.type}
                </Typography.Text>
              </Flex>
            ),
          },
          { title: '业务日期', width: 100, render: (_, o) => <span className="wms-num">{fmtDate(o.bizDate)}</span> },
          { title: '数量', width: 46, align: 'right', render: (_, o) => <span className="wms-num">{o.totalQty}</span> },
          { title: '金额', width: 86, align: 'right', render: (_, o) => <Money cents={o.totalAmountCents} /> },
          {
            title: '仓库',
            width: 54,
            ellipsis: { showTitle: false },
            render: (_, o) => (o.warehouse?.name ? <Tooltip title={o.warehouse.name}>{o.warehouse.name}</Tooltip> : <EmptyCell />),
          },
          {
            title: '操作',
            width: 108,
            fixed: 'right',
            render: (_, o) =>
              canWrite ? (
                <Flex gap={8}>
                  <Typography.Link
                    onClick={() => onConfirm(o.id)}
                    style={{ opacity: confirmPending && confirmingId === o.id ? 0.5 : 1 }}
                  >
                    确认入库
                  </Typography.Link>
                  <Typography.Link type="danger" onClick={() => onCancelDraft(o)}>
                    作废
                  </Typography.Link>
                </Flex>
              ) : (
                <EmptyCell />
              ),
          },
        ]}
      />
    </Card>
  );
}
