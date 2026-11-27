/**
 * 库位管理 —— 按 DESIGN.md 从零重写。
 *
 * Tab「库位总览」：旧页核心动线（仓库切换 / 统计 / 库位分布 / 库位机器明细 / 批量移位 / 删除 / 补打标签）。
 * Tab「仓库与库位档案」：仓库新建与编辑、停用/启用，以及每个仓库全部库位（含已停用）的增删改与启停。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  App as AntApp,
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Radio,
  Row,
  Select,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import {
  AppstoreAddOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  PrinterOutlined,
  ReloadOutlined,
  ScanOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, fmtDate, fmtDateTime } from '../api';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import type { Location, Paged, ScreenData, SerialItem, Warehouse } from '../types';
import { LIMITS, SERIAL_STATUS } from '@shared/constants';
import { BRAND } from '../theme';
import { heatColor, heatRange, HEAT_LEGEND } from '../utils';
import { specLine } from '@shared/spec';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, LoadError, Money, SerialStatusTag, SnText, StatCard, TableEmpty } from '../ui/Bits';
import { useLabelPrint, labelOfSerial } from '../labelPrint';
import { LABEL } from '../label';
import { useSnResolve, type ResolvedSn } from '../hooks/useSnResolve';
import { stockKey } from '../queryKeys';

interface LocFormValues {
  code: string;
  name: string;
  /** 界面上的选择：无限制 / 限容。落到服务端时 unlimited → capacity: null */
  capacityMode: 'unlimited' | 'limited';
  capacity?: number | null;
}

interface WhFormValues {
  code: string;
  name: string;
  address?: string;
  manager?: string;
}

/** 新建 / 编辑库位弹窗的目标（新建时 id 为空） */
interface LocEditing {
  warehouseId: string;
  id?: string;
  code?: string;
  name?: string;
  capacity?: number | null;
}

/** 新建 / 编辑仓库弹窗的目标 */
interface WhEditing {
  id?: string;
  code?: string;
  name?: string;
  address?: string | null;
  manager?: string | null;
}

/** 危险操作只需要的库位最小信息（总览 tile 与档案行都满足） */
interface LocRef {
  id: string;
  code: string;
  warehouseId: string;
}

/**
 * 库位明细一次拉多少台 —— **界面取数条数**，不是"后端会拒的上界"，
 * 所以不进 `LIMITS`（那里只放业务限额），但必须具名并和 `LIMITS.pageSizeMax` 绑住：
 * 写超过它后端直接把 pageSize 夹到上界、或按 zod 拒掉，明细就少一截还不报错。
 * 表格上方的"共 N 台，这里只列前 M 台" Alert 靠它和 total 对比得出。
 */
const LOCATION_ROWS = Math.min(300, LIMITS.pageSizeMax);

/** 仓库档案展开后：该仓库的全部库位（含已停用），在这里做编辑 / 停用 / 启用 / 删除 */
function WarehouseLocations({
  warehouse,
  qtyMap,
  canWrite,
  onEdit,
  onToggle,
  onDelete,
}: {
  warehouse: Warehouse;
  qtyMap: Map<string, number>;
  canWrite: boolean;
  onEdit: (loc: Location) => void;
  onToggle: (loc: Location) => void;
  onDelete: (loc: LocRef) => void;
}) {
  const { message } = AntApp.useApp();

  const { data, isLoading } = useQuery({
    queryKey: stockKey('warehouse-locations', warehouse.id),
    queryFn: () =>
      api
        .get<Location[]>(`/warehouses/${warehouse.id}/locations`)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const rows = data ?? [];

  return (
    <Table<Location>
      rowKey="id"
      size="small"
      loading={isLoading}
      dataSource={rows}
      pagination={false}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该仓库还没有库位" /> }}
      columns={[
        { title: '库位编码', dataIndex: 'code', width: 150, render: (v) => <span className="wms-num" style={{ fontWeight: 500 }}>{v}</span> },
        { title: '库位名称', dataIndex: 'name', render: (v) => v || <EmptyCell /> },
        {
          title: '状态',
          dataIndex: 'active',
          width: 90,
          align: 'center',
          render: (v: boolean) => (
            <Tag color={v ? 'success' : 'default'} variant="filled">
              {v ? '启用' : '停用'}
            </Tag>
          ),
        },
        {
          title: '在库机器',
          width: 100,
          align: 'right',
          render: (_, r) => {
            const qty = qtyMap.get(r.id);
            if (qty === undefined) return <EmptyCell />;
            return <span className="wms-num">{qty} 台</span>;
          },
        },
        {
          title: '容量',
          width: 130,
          align: 'right',
          render: (_, r) => {
            const qty = qtyMap.get(r.id);
            if (r.capacity == null) return <Typography.Text type="secondary" style={{ fontSize: 12 }}>无限制</Typography.Text>;
            if (qty === undefined) return <span className="wms-num">限 {r.capacity} 台</span>;
            // 上限可以调低到低于现有台数（让架子自然疏散），所以超员是允许存在的状态，
            // 但必须看得见 —— 悄悄显示"5 台"而不限容，没人知道这架子已经塞不进东西了
            return qty > r.capacity ? (
              <Tooltip title={`已超出上限 ${qty - r.capacity} 台：这些机器不会被赶走，但再也放不进新机器`}>
                    <Typography.Text type="danger" className="wms-num" style={{ fontSize: 12 }}>
                      {qty} / {r.capacity} 台
                    </Typography.Text>
              </Tooltip>
            ) : (
              <span className="wms-num">
                {qty} / {r.capacity} 台
              </span>
            );
          },
        },
        ...(canWrite
          ? [
              {
                title: '操作',
                width: 190,
                render: (_: unknown, r: Location) => {
                  const qty = qtyMap.get(r.id) ?? 0;
                  return (
                    <Flex gap={4} wrap>
                      <Button type="link" size="small" onClick={() => onEdit(r)}>
                        编辑
                      </Button>
                      <Button type="link" size="small" onClick={() => onToggle(r)}>
                        {r.active ? '停用' : '启用'}
                      </Button>
                      <Tooltip
                        title={
                          r.active && qty > 0
                            ? `库位上还有 ${qty} 台机器，先移走才能删除`
                            : `删除库位 ${r.code}`
                        }
                      >
                        <span>
                          <Button
                            type="link"
                            size="small"
                            danger
                            disabled={r.active && qty > 0}
                            onClick={() => onDelete(r)}
                          >
                            删除
                          </Button>
                        </span>
                      </Tooltip>
                    </Flex>
                  );
                },
              },
            ]
          : []),
      ]}
    />
  );
}

export default function Locations() {
  const { message, modal } = AntApp.useApp();
  const { token } = theme.useToken();
  const { can } = useAuth();
  const qc = useQueryClient();

  const [warehouseId, setWarehouseId] = useState<string>();
  const [activeId, setActiveId] = useState<string>();
  const [selected, setSelected] = useState<string[]>([]);
  const [moveOpen, setMoveOpen] = useState(false);
  const [targetId, setTargetId] = useState<string>();
  // 按序列号移位：不依赖当前选中的库位，扫一批号 → 选一个目标库位 → 一次移完
  const [snMoveOpen, setSnMoveOpen] = useState(false);
  const [snText, setSnText] = useState('');
  const [snTarget, setSnTarget] = useState<string>();
  const [locModal, setLocModal] = useState<LocEditing | null>(null);
  const [whModal, setWhModal] = useState<WhEditing | null>(null);
  const { printLabels } = useLabelPrint();
  const [ledgerWhId, setLedgerWhId] = useState<string>();

  const [locForm] = Form.useForm<LocFormValues>();
  const [whForm] = Form.useForm<WhFormValues>();

  /* ---------------- 数据 ---------------- */

  const screen = useQuery({
    queryKey: stockKey('screen'),
    queryFn: () =>
      api.get<ScreenData>('/stock/screen').catch((err) => {
        message.error((err as ApiError).message);
        throw err;
      }),
    refetchInterval: 30_000,
  });

  const warehouses = useQuery({
    queryKey: stockKey('warehouses'),
    queryFn: () =>
      api.get<Warehouse[]>('/warehouses').catch((err) => {
        message.error((err as ApiError).message);
        throw err;
      }),
  });

  const screenWarehouses = screen.data?.warehouses ?? [];
  const activeWarehouseId = useMemo(() => {
    const list = screen.data?.warehouses ?? [];
    if (warehouseId && list.some((w) => w.id === warehouseId)) return warehouseId;
    return list[0]?.id;
  }, [screen.data, warehouseId]);

  const locations = useMemo(
    () => (screen.data?.locations ?? []).filter((l) => l.warehouseId === activeWarehouseId),
    [screen.data, activeWarehouseId],
  );

  const active = locations.find((l) => l.id === activeId);

  const qtyMap = useMemo(
    () => new Map((screen.data?.locations ?? []).map((l) => [l.id, l.qty])),
    [screen.data],
  );

  useEffect(() => {
    if (locations.length === 0) {
      if (activeId !== undefined) setActiveId(undefined);
    } else if (!activeId || !locations.some((l) => l.id === activeId)) {
      setActiveId(locations[0].id);
    }
  }, [locations, activeId]);

  useEffect(() => {
    setSelected([]);
  }, [activeId]);

  const machines = useQuery({
    queryKey: stockKey('loc-machines', activeId),
    queryFn: () =>
      api
        .get<Paged<SerialItem>>('/stock/serials', { locationId: activeId, pageSize: LOCATION_ROWS })
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
    enabled: !!activeId,
  });

  /* ---------------- 变更 ---------------- */

  const invalidateAll = () => {
    refreshStockViews(qc);
  };

  const saveLocation = useMutation({
    mutationFn: (v: LocFormValues & LocEditing) => {
      const payload = {
        code: v.code,
        name: v.name,
        // 无限制要显式发 null：不发的话 PUT 的 partial 校验会当作"没改"，
        // 于是从限容改回无限制永远改不掉
        capacity: v.capacityMode === 'unlimited' ? null : v.capacity ?? null,
      };
      return v.id
        ? api.put<Location>(`/warehouses/${v.warehouseId}/locations/${v.id}`, payload)
        : api.post<Location>(`/warehouses/${v.warehouseId}/locations`, payload);
    },
    onSuccess: (loc, v) => {
      message.success(v.id ? `库位 ${loc.code} 已保存` : `库位 ${loc.code} 已创建`);
      setLocModal(null);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const toggleLocation = useMutation({
    mutationFn: (v: LocRef & { active: boolean }) =>
      api.put<Location>(`/warehouses/${v.warehouseId}/locations/${v.id}`, { active: v.active }),
    onSuccess: (_d, v) => {
      message.success(v.active ? `已启用库位 ${v.code}` : `已停用库位 ${v.code}`);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const removeLocation = useMutation({
    mutationFn: (v: LocRef) => api.del(`/warehouses/${v.warehouseId}/locations/${v.id}`),
    onSuccess: (_d, v) => {
      message.success(`已删除库位 ${v.code}`);
      setActiveId((id) => (id === v.id ? undefined : id));
      setSelected([]);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const moveMachines = useMutation({
    mutationFn: (v: { serialIds: string[]; locationId: string }) =>
      api.post<{ moved: number; location: { code: string } }>('/stock/move-location', {
        serialIds: v.serialIds,
        locationId: v.locationId,
      }),
    onSuccess: (res) => {
      message.success(`已把 ${res.moved} 台移到库位 ${res.location.code}`);
      setMoveOpen(false);
      setSelected([]);
      setTargetId(undefined);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const saveWarehouse = useMutation({
    mutationFn: (v: WhFormValues & { id?: string }) => {
      const body = {
        code: v.code,
        name: v.name,
        address: v.address?.trim() || null,
        manager: v.manager?.trim() || null,
      };
      return v.id
        ? api.put<Warehouse>(`/warehouses/${v.id}`, body)
        : api.post<Warehouse>('/warehouses', body);
    },
    onSuccess: (_d, v) => {
      message.success(v.id ? `仓库 ${v.name} 已保存` : `仓库 ${v.name} 已创建`);
      setWhModal(null);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const toggleWarehouse = useMutation({
    mutationFn: (v: { id: string; name: string; active: boolean }) =>
      api.put<Warehouse>(`/warehouses/${v.id}`, { active: v.active }),
    onSuccess: (_d, v) => {
      message.success(v.active ? `已启用仓库 ${v.name}` : `已停用仓库 ${v.name}`);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  /* ---------------- 危险操作确认 ---------------- */

  const confirmDeleteLocation = (loc: LocRef) => {
    modal.confirm({
      title: `删除库位 ${loc.code}？`,
      content: (
        <Flex vertical gap={6}>
          <Typography.Text>删除后它会从库位分布里消失，编码「{loc.code}」可以重新使用。</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            库位上还有机器时不允许删除，请先把机器移到别的库位。
          </Typography.Text>
        </Flex>
      ),
      okText: '确定删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => removeLocation.mutateAsync(loc).catch(() => undefined),
    });
  };

  const confirmToggleLocation = (loc: Location) => {
    if (!loc.active) {
      toggleLocation.mutate({ id: loc.id, code: loc.code, warehouseId: loc.warehouseId, active: true });
      return;
    }
    modal.confirm({
      title: `停用库位 ${loc.code}？`,
      content: '停用后它会从库位分布和仓库下拉口径里隐藏；机器归属保留，可随时重新启用。',
      okText: '确定停用',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () =>
        toggleLocation
          .mutateAsync({ id: loc.id, code: loc.code, warehouseId: loc.warehouseId, active: false })
          .catch(() => undefined),
    });
  };

  const confirmToggleWarehouse = (w: Warehouse) => {
    if (!w.active) {
      toggleWarehouse.mutate({ id: w.id, name: w.name, active: true });
      return;
    }
    modal.confirm({
      title: `停用仓库 ${w.name}？`,
      content: '停用后它不再出现在库位分布、出入库等仓库选择里；库位与机器数据都保留，可随时重新启用。',
      okText: '确定停用',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => toggleWarehouse.mutateAsync({ id: w.id, name: w.name, active: false }).catch(() => undefined),
    });
  };

  /* ---------------- 弹窗打开入口 ---------------- */

  const openCreateLocation = () => {
    if (!activeWarehouseId) {
      message.warning('还没有仓库，请先到「仓库与库位档案」新建仓库');
      return;
    }
    setLocModal({ warehouseId: activeWarehouseId });
  };

  const openEditLocation = (loc: { id: string; code: string; name: string; warehouseId: string; capacity?: number | null }) => {
    setLocModal({ id: loc.id, code: loc.code, name: loc.name, warehouseId: loc.warehouseId, capacity: loc.capacity ?? null });
  };

  const openCreateWarehouse = () => setWhModal({});
  const openEditWarehouse = (w: Warehouse) =>
    setWhModal({ id: w.id, code: w.code, name: w.name, address: w.address, manager: w.manager });

  /** 批量补打：勾选几台就打几张，串行出纸（打印引擎在 LabelPrintProvider，与顶栏补打入口共用） */
  const printSelected = () => {
    const picked = rows.filter((r) => selected.includes(r.id));
    if (!picked.length) {
      message.warning('先勾选要补打的机器');
      return;
    }
    printLabels(picked.map(labelOfSerial));
    message.success(`正在打印 ${picked.length} 张标签`);
  };

  /* ---------------- 派生统计 ---------------- */

  const rows = machines.data?.items ?? [];
  const totalQty = locations.reduce((s, l) => s + l.qty, 0);
  const busyCount = locations.filter((l) => l.qty > 0).length;
  const freeCount = locations.length - busyCount;
  const heatAll = heatRange(locations.map((l) => l.qty));
  const maxLoc = locations.length ? locations.reduce((a, b) => (b.qty > a.qty ? b : a)) : undefined;
  const minLoc = locations.length ? locations.reduce((a, b) => (b.qty < a.qty ? b : a)) : undefined;

  /* ---------------- Tab 1：库位总览 ---------------- */

  const overview = (
    <Flex vertical gap={16}>
      <Card className="wms-card">
        <Flex align="center" justify="space-between" gap={12} wrap>
          <Flex align="center" gap={12} wrap>
            <Typography.Text type="secondary">仓库</Typography.Text>
            <Select
              style={{ width: 220 }}
              value={activeWarehouseId}
              onChange={(v) => setWarehouseId(v)}
              placeholder="选择仓库"
              options={screenWarehouses.map((w) => ({ value: w.id, label: `${w.name}（${w.qty} 台）` }))}
            />
            <Typography.Text type="secondary">
              共 <b className="wms-num" style={{ color: BRAND.primary }}>{locations.length}</b> 个库位 ·{' '}
              <b className="wms-num" style={{ color: BRAND.primary }}>{totalQty}</b> 台在库
            </Typography.Text>
          </Flex>
          <Flex gap={8}>
            {can('stock:adjust') && (
              <Button icon={<ScanOutlined />} onClick={() => setSnMoveOpen(true)}>
                按序列号移位
              </Button>
            )}
            <Button icon={<ReloadOutlined />} loading={screen.isFetching} onClick={invalidateAll}>
              刷新
            </Button>
            {can('warehouse:write') && (
              <Button type="primary" icon={<AppstoreAddOutlined />} onClick={openCreateLocation}>
                新增库位
              </Button>
            )}
          </Flex>
        </Flex>
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={12} md={6}>
          <StatCard title="库位总数" value={locations.length} suffix="个" loading={screen.isLoading} />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="在用库位"
            value={busyCount}
            suffix="个"
            hint="有机器在架"
            loading={screen.isLoading}
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="空闲库位"
            value={freeCount}
            suffix="个"
            accent={freeCount > 0 ? token.colorSuccess : undefined}
            loading={screen.isLoading}
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="在库机器"
            value={totalQty}
            suffix="台"
            hint={screen.data ? `更新于 ${fmtDateTime(screen.data.updatedAt)}` : undefined}
            loading={screen.isLoading}
          />
        </Col>
      </Row>

      <Row gutter={[16, 16]} align="stretch">
        <Col xs={24} lg={6}>
          <Card className="wms-card" title="库位分布" style={{ height: '100%' }}>
            {locations.length === 0 ? (
              <Empty description={screen.isLoading ? '加载中…' : '这个仓库还没有库位'}>
                {can('warehouse:write') && !screen.isLoading && (
                  <Button type="primary" icon={<PlusOutlined />} onClick={openCreateLocation}>
                    新增库位
                  </Button>
                )}
              </Empty>
            ) : (
              <Flex gap={8} wrap>
                {locations.map((l) => {
                  const st = heatColor(l.qty, heatAll);
                  const isActive = l.id === activeId;
                  return (
                    <div
                      key={l.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`库位 ${l.code} ${l.name}，${l.qty} 台`}
                      onClick={() => setActiveId(l.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setActiveId(l.id);
                        }
                      }}
                      style={{
                        background: st.bg,
                        border: `1px solid ${st.border}`,
                        color: st.text,
                        width: 116,
                        borderRadius: token.borderRadius,
                        padding: '8px 12px',
                        cursor: 'pointer',
                        outline: isActive ? `2px solid ${BRAND.primary}` : 'none',
                        outlineOffset: 1,
                      }}
                    >
                      <div style={{ fontSize: 12 }}>{l.code}</div>
                      <div className="wms-num" style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.2 }}>
                        {l.qty}
                        <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 2 }}>台</span>
                      </div>
                    </div>
                  );
                })}
                <Flex align="center" gap={8} wrap style={{ width: '100%', marginTop: 4 }}>
                  <Flex align="center" gap={4}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      少
                    </Typography.Text>
                    {HEAT_LEGEND.map((c) => (
                      <span
                        key={c.bg}
                        style={{ width: 16, height: 11, borderRadius: 3, background: c.bg, border: `1px solid ${c.border}` }}
                      />
                    ))}
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      多
                    </Typography.Text>
                  </Flex>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    点库位查看机器
                  </Typography.Text>
                </Flex>
                {maxLoc && minLoc && locations.length > 1 && (
                  <Flex
                    vertical
                    gap={2}
                    style={{ width: '100%', paddingTop: 14, marginTop: 6, borderTop: `1px solid ${token.colorBorderSecondary}` }}
                  >
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      最满 <b className="wms-num">{maxLoc.code}</b> {maxLoc.qty} 台 · 最空{' '}
                      <b className="wms-num">{minLoc.code}</b> {minLoc.qty} 台 · 平均每库位{' '}
                      <b className="wms-num">{Math.round(totalQty / locations.length)}</b> 台
                    </Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      库位之间相差 <b className="wms-num">{maxLoc.qty - minLoc.qty}</b> 台
                    </Typography.Text>
                  </Flex>
                )}
              </Flex>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={18}>
          <Card
            className="wms-card"
            title={active ? `库位 ${active.code}` : '库位明细'}
            extra={
              <Flex gap={8} align="center" wrap>
                {can('stock:adjust') && (
                  <Button
                    size="small"
                    type="primary"
                    icon={<SwapOutlined />}
                    disabled={selected.length === 0}
                    onClick={() => setMoveOpen(true)}
                  >
                    移动{selected.length > 0 ? ` ${selected.length} 台` : ''}
                  </Button>
                )}
                {/* 补打标签从每行一个图标收成这里的批量入口：勾几台打几张，串行出纸 */}
                <Tooltip title={selected.length ? `按 ${LABEL.widthMm}×${LABEL.heightMm}mm 逐张打印` : '先勾选机器'}>
                  <Button
                    size="small"
                    icon={<PrinterOutlined />}
                    disabled={selected.length === 0}
                    onClick={printSelected}
                  >
                    补打标签{selected.length > 0 ? ` ${selected.length} 张` : ''}
                  </Button>
                </Tooltip>
                {can('warehouse:write') && active && (
                  <Button size="small" icon={<EditOutlined />} onClick={() => openEditLocation(active)}>
                    编辑
                  </Button>
                )}
                {can('warehouse:write') && active && (
                  <Tooltip
                    title={
                      active.qty > 0
                        ? `库位上还有 ${active.qty} 台机器，先移走才能删除`
                        : `删除库位 ${active.code}`
                    }
                  >
                    <span>
                      <Button
                        size="small"
                        danger
                        type="text"
                        icon={<DeleteOutlined />}
                        disabled={active.qty > 0}
                        onClick={() => confirmDeleteLocation(active)}
                      >
                        删除
                      </Button>
                    </span>
                  </Tooltip>
                )}
              </Flex>
            }
          >
            {!active ? (
              <Empty description="请先在左侧选择库位" />
            ) : machines.isError ? (
              // 明细没取到 ≠ 库位是空的。这里要是有货却显示"这个库位是空的"，
              // 操作员就会去别处找机器、甚至重扫入库，账实差异是这么造出来的。
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <LoadError
                    error={machines.error}
                    onRetry={() => machines.refetch()}
                    retrying={machines.isFetching}
                    what={`库位 ${active.code} 的机器`}
                  />
                }
              />
            ) : rows.length === 0 && !machines.isLoading ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这个库位是空的" />
            ) : (
              <Table<SerialItem>
                rowKey="id"
                size="middle"
                loading={machines.isLoading}
                dataSource={rows}
                pagination={false}
                scroll={{ x: 1210, y: 400 }}
                footer={() =>
                  (machines.data?.total ?? 0) > rows.length ? (
                    <Alert
                      type="warning"
                      showIcon
                      title={`这个库位共 ${machines.data?.total} 台，此处只列出前 ${rows.length} 台 —— 完整清单请用「库位查询」（可分页与导出）`}
                    />
                  ) : null
                }
                rowSelection={{
                  selectedRowKeys: selected,
                  onChange: (keys) => setSelected(keys as string[]),
                }}
                columns={[
                  { title: '序列号', dataIndex: 'sn', width: 150, render: (v) => <SnText value={v} /> },
                  { title: '型号', width: 180, ellipsis: true, render: (_, r) => r.product?.name ?? <EmptyCell /> },
                  { title: '配置', width: 230, ellipsis: true, render: (_, r) => specLine(r.product) || <EmptyCell /> },
                  {
                    title: '入库日期',
                    dataIndex: 'inboundAt',
                    width: 110,
                    render: (v) => <span className="wms-num">{fmtDate(v)}</span>,
                  },
                  { title: '入库价', dataIndex: 'costCents', width: 100, align: 'right', render: (v) => <Money cents={v} /> },
                  { title: '入库人', dataIndex: 'handler', width: 100, render: (v: string | null) => v || <EmptyCell /> },
                  {
                    title: '备注',
                    dataIndex: 'remark',
                    width: 140,
                    ellipsis: { showTitle: false },
                    render: (v) =>
                      v ? (
                        <Tooltip title={v}>
                          <span>{v}</span>
                        </Tooltip>
                      ) : (
                        <EmptyCell />
                      ),
                  },
                ]}
              />
            )}
          </Card>
        </Col>
      </Row>
    </Flex>
  );

  /* ---------------- Tab 2：仓库与库位档案 ---------------- */

  const ledger = (
    <Card
      className="wms-card"
      title={
        <Flex align="baseline" gap={10} wrap>
          <span>仓库档案</span>
          <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
            展开一行即可管理该仓库的全部库位（含已停用）
          </Typography.Text>
        </Flex>
      }
      extra={
        can('warehouse:write') && (
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreateWarehouse}>
            新建仓库
          </Button>
        )
      }
      styles={{ body: { padding: 0 } }}
    >
      <Table<Warehouse>
        rowKey="id"
        size="middle"
        loading={warehouses.isLoading}
        dataSource={warehouses.data ?? []}
        pagination={false}
        scroll={{ x: 920 }}
        expandable={{
          expandedRowKeys: ledgerWhId ? [ledgerWhId] : [],
          onExpand: (expanded, record) => setLedgerWhId(expanded ? record.id : undefined),
          expandedRowRender: (w) => (
            <WarehouseLocations
              warehouse={w}
              qtyMap={qtyMap}
              canWrite={can('warehouse:write')}
              onEdit={openEditLocation}
              onToggle={confirmToggleLocation}
              onDelete={confirmDeleteLocation}
            />
          ),
        }}
        locale={{ emptyText: <Empty description="还没有仓库，先点右上角「新建仓库」" /> }}
        columns={[
          { title: '仓库编码', dataIndex: 'code', width: 120, render: (v) => <span className="wms-num">{v}</span> },
          { title: '仓库名称', dataIndex: 'name', width: 180 },
          {
            title: '地址',
            dataIndex: 'address',
            ellipsis: true,
            render: (v) => v || <EmptyCell />,
          },
          { title: '负责人', dataIndex: 'manager', width: 110, render: (v) => v || <EmptyCell /> },
          {
            title: '库位数',
            dataIndex: 'locationCount',
            width: 90,
            align: 'right',
            render: (v) => <span className="wms-num">{v ?? 0}</span>,
          },
          {
            title: '机器数',
            dataIndex: 'serialCount',
            width: 90,
            align: 'right',
            render: (v) => <span className="wms-num">{v ?? 0}</span>,
          },
          {
            title: '状态',
            dataIndex: 'active',
            width: 90,
            align: 'center',
            render: (v: boolean) => (
              <Tag color={v ? 'success' : 'default'} variant="filled">
                {v ? '启用' : '停用'}
              </Tag>
            ),
          },
          ...(can('warehouse:write')
            ? [
                {
                  title: '操作',
                  width: 140,
                  render: (_: unknown, w: Warehouse) => (
                    <Flex gap={4}>
                      <Button type="link" size="small" onClick={() => openEditWarehouse(w)}>
                        编辑
                      </Button>
                      <Button
                        type="link"
                        size="small"
                        danger={!w.active ? undefined : true}
                        onClick={() => confirmToggleWarehouse(w)}
                      >
                        {w.active ? '停用' : '启用'}
                      </Button>
                    </Flex>
                  ),
                },
              ]
            : []),
        ]}
      />
    </Card>
  );

  const tabItems = [
    { key: 'overview', label: '库位总览', children: overview, destroyOnHidden: true },
    { key: 'ledger', label: '仓库与库位档案', children: ledger, destroyOnHidden: true },
  ];

  /* ---------------- 弹窗 ---------------- */

  const submitMove = () => {
    if (!targetId) {
      message.warning('请选择要移到的库位');
      return;
    }
    moveMachines.mutate({ serialIds: selected, locationId: targetId });
  };

  /* ---------------- 按序列号移位 ---------------- */

  /**
   * 核对这一批序列号：去抖、`LIMITS.serialResolve` 预检、失败可见都在 `useSnResolve` 里，
   * 和出库页共用同一套（原来这里是裸 `useQuery`：每敲一个字符重发整批、超 500 个只收到
   * 一句后端 400、而且全文没有 isError 分支 —— 实测贴 600 个号，弹窗只剩
   * "已识别 600 个号 / 移动 0 台" + 空表格，用户得不到任何原因）。
   */
  const snView = useSnResolve(snText, {
    view: 'locations-move-by-sn',
    enabled: snMoveOpen,
    staleTime: 5_000,
  });
  const { sns: snList, tooMany: snTooMany, query: snResolve } = snView;
  const snRows = snView.items;
  /**
   * 可以移动的：查得到、在库、且现在不在目标库位上；其余都列成问题，让用户先看清再提交。
   * 还要同仓库 —— 目标库位是当前仓库里的，跨仓的机器后端会整批拒绝（跨仓要走「调拨出库」），
   * 原来这里不筛，扫一批混进别仓的机器就只看到一句笼统的失败。
   */
  const snMovable = snRows.filter(
    (r): r is SerialItem & { found: true } =>
      r.found && r.status === 'IN_STOCK' && r.warehouse?.id === activeWarehouseId && (!snTarget || r.location?.id !== snTarget),
  );
  const snProblems = snRows
    .filter((r) => !r.found || r.status !== 'IN_STOCK' || r.warehouse?.id !== activeWarehouseId || (!!snTarget && r.location?.id === snTarget))
    .map((r) =>
      !r.found
        ? `${r.sn}：系统里没有这台机器（是否没走进库流程？）`
        : r.status !== 'IN_STOCK'
          ? `${r.sn}：当前状态「${SERIAL_STATUS[r.status]?.label ?? r.status}」，只有在库机器可以移动`
          : r.warehouse?.id !== activeWarehouseId
            ? `${r.sn}：在「${r.warehouse?.name ?? '其它仓库'}」，不在当前仓库 —— 跨仓请改用「发货出库 · 调拨」`
            : `${r.sn}：已经在目标库位里了`,
    );

  const moveBySn = useMutation({
    mutationFn: (v: { serialIds: string[]; locationId: string }) =>
      api.post<{ moved: number; location: { code: string } }>('/stock/move-location', v),
    onSuccess: (res) => {
      message.success(`已把 ${res.moved} 台移到库位 ${res.location.code}`);
      setSnMoveOpen(false);
      setSnText('');
      setSnTarget(undefined);
      invalidateAll();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const submitSnMove = () => {
    if (!snTarget) {
      message.warning('请选择目标库位');
      return;
    }
    if (!snMovable.length) {
      message.warning('没有可以移动的机器');
      return;
    }
    moveBySn.mutate({ serialIds: snMovable.map((m) => m.id), locationId: snTarget });
  };

  return (
    <PageContainer title="库位管理" desc="维护仓库与库位档案，查看库位上的机器、移位并补打标签">
      <Tabs items={tabItems} />

      {/* 移动库位 */}
      <Modal
        title={`移动 ${selected.length} 台机器`}
        open={moveOpen}
        onCancel={() => setMoveOpen(false)}
        onOk={submitMove}
        confirmLoading={moveMachines.isPending}
        okText="确定移动"
        cancelText="取消"
        destroyOnHidden
      >
        <Flex gap={8} align="center" style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary">从</Typography.Text>
          <Typography.Text strong>{active?.code}</Typography.Text>
          <Typography.Text type="secondary">移到</Typography.Text>
        </Flex>
        <Select
          style={{ width: '100%' }}
          placeholder="选择目标库位"
          value={targetId}
          onChange={setTargetId}
          options={locations
            .filter((l) => l.id !== activeId)
            .map((l) => ({ value: l.id, label: `${l.code}　${l.name}（现有 ${l.qty} 台）` }))}
        />
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 12, fontSize: 12 }}>
          只改库位归属，不影响库存数量，也不需要重新入库；跨仓请走出库里的「调拨」。
        </Typography.Text>
      </Modal>

      {/* 按序列号移位 */}
      <Modal
        title="按序列号移位"
        open={snMoveOpen}
        width={760}
        okText={`移动 ${snMovable.length} 台`}
        okButtonProps={{ disabled: !snMovable.length || !snTarget }}
        cancelText="取消"
        confirmLoading={moveBySn.isPending}
        destroyOnHidden
        onCancel={() => setSnMoveOpen(false)}
        onOk={submitSnMove}
      >
        <Flex vertical gap={14}>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              序列号（扫码枪连续扫，或粘贴多个）
            </Typography.Text>
            <Input.TextArea
              autoFocus
              rows={3}
              className="wms-sn"
              value={snText}
              onChange={(e) => setSnText(e.target.value)}
              placeholder={'逐台扫码，或粘贴多个序列号（换行 / 空格 / 逗号分隔）'}
              style={{ marginTop: 6, fontSize: 14 }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              已识别 <b className="wms-num">{snView.typedCount}</b> 个号
              {snList.length > 0 && snView.typedCount !== snList.length ? '（核对中…）' : ''}
              {' · 一次最多 '}
              <b className="wms-num">{snView.maxResolve}</b> 个
            </Typography.Text>
          </div>
          <Select
            style={{ width: '100%' }}
            placeholder="选择目标库位（这一批全部移到这里）"
            value={snTarget}
            onChange={setSnTarget}
            showSearch
            optionFilterProp="label"
            options={locations.map((l) => ({ value: l.id, label: `${l.code}　${l.name}（现有 ${l.qty} 台）` }))}
          />
          {snTooMany && (
            <Alert
              type="warning"
              showIcon
              title={`一次最多核对 ${snView.maxResolve} 个序列号，现在是 ${snList.length} 个`}
              description="请分批移动：这一批移完再扫剩下的。"
            />
          )}
          {!snTooMany && snResolve.isError && (
            <Alert
              type="error"
              showIcon
              title="序列号核对失败"
              description={
                <Flex vertical gap={6}>
                  <Typography.Text style={{ fontSize: 12 }}>
                    {(snResolve.error as Error)?.message ?? '网络或服务异常'} —— 下面这张表是空的**不代表这些机器不存在**，请重试。
                  </Typography.Text>
                  <Button size="small" loading={snResolve.isFetching} onClick={() => snResolve.refetch()}>
                    重试
                  </Button>
                </Flex>
              }
            />
          )}
          {snList.length > 0 && (
            <Table<ResolvedSn>
              rowKey="sn"
              size="small"
              loading={snResolve.isFetching}
              dataSource={snRows}
              pagination={false}
              scroll={{ y: 220 }}
              locale={{
                emptyText: (
                  <TableEmpty
                    isError={snResolve.isError}
                    error={snResolve.error}
                    onRetry={() => snResolve.refetch()}
                    retrying={snResolve.isFetching}
                    what="这批序列号"
                    empty={
                      snView.pending
                        ? '正在核对…'
                        : '没有核对到任何机器（系统里查不到这些序列号，或它们还没走进库流程）'
                    }
                  />
                ),
              }}
              columns={[
                { title: '序列号', dataIndex: 'sn', width: 150, render: (v) => <SnText value={v} /> },
                { title: '型号', width: 200, ellipsis: true, render: (_, r) => (r.found ? r.product?.name ?? <EmptyCell /> : <EmptyCell />) },
                { title: '配置', width: 220, ellipsis: true, render: (_, r) => (r.found ? specLine(r.product) || <EmptyCell /> : <EmptyCell />) },
                {
                  title: '当前库位',
                  width: 120,
                  render: (_, r) => (r.found ? r.location?.code ?? <Tag color="warning">未归位</Tag> : <EmptyCell />),
                },
                {
                  title: '状态',
                  width: 100,
                  align: 'center',
                  render: (_, r) => (r.found ? <SerialStatusTag status={r.status} /> : <Tag color="error">不存在</Tag>),
                },
              ]}
            />
          )}
          {snProblems.length > 0 && (
            <Alert
              type="warning"
              showIcon
              title={`${snProblems.length} 台不会被移动`}
              description={
                <Flex vertical gap={2}>
                  {snProblems.slice(0, 8).map((line) => (
                    <Typography.Text key={line} style={{ fontSize: 12 }}>
                      {line}
                    </Typography.Text>
                  ))}
                  {snProblems.length > 8 && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      还有 {snProblems.length - 8} 条…
                    </Typography.Text>
                  )}
                </Flex>
              }
            />
          )}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            只改库位归属，不影响库存数量，也不需要重新入库；跨仓请走出库里的「调拨」。
          </Typography.Text>
        </Flex>
      </Modal>

      {/* 新建 / 编辑库位 */}
      <Modal
        title={locModal?.id ? '编辑库位' : '新建库位'}
        open={!!locModal}
        onCancel={() => setLocModal(null)}
        onOk={() => locForm.submit()}
        okText={locModal?.id ? '保存' : '创建'}
        cancelText="取消"
        confirmLoading={saveLocation.isPending}
        destroyOnHidden
      >
        <Form<LocFormValues>
          key={`${locModal?.id ?? 'new'}-${locModal?.warehouseId ?? ''}`}
          form={locForm}
          layout="vertical"
          style={{ marginTop: 12 }}
          initialValues={{
            code: locModal?.code ?? '',
            name: locModal?.name ?? '',
            // 编辑时按现有值回填：null 才是"无限制"，别把没设过和设成 0 混成一类
            capacityMode: locModal?.capacity == null ? 'unlimited' : 'limited',
            capacity: locModal?.capacity ?? 50,
          }}
          onFinish={(v) =>
            locModal && saveLocation.mutate({ ...v, warehouseId: locModal.warehouseId, id: locModal.id })
          }
        >
          <Form.Item
            name="code"
            label="库位编码"
            rules={[{ required: true, message: '请输入编码' }]}
            extra="建议用 区-架-层，如 A-03-01"
          >
            <Input placeholder="A-03-01" onPressEnter={() => locForm.submit()} />
          </Form.Item>
          <Form.Item name="name" label="库位名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="A区 3号架 1层" onPressEnter={() => locForm.submit()} />
          </Form.Item>
          <Form.Item name="capacityMode" label="库位容量">
            <Radio.Group
              optionType="button"
              buttonStyle="solid"
              options={[
                { value: 'unlimited', label: '无限制' },
                { value: 'limited', label: '指定数量' },
              ]}
            />
          </Form.Item>
          <Form.Item shouldUpdate={(a, b) => a.capacityMode !== b.capacityMode} noStyle>
            {({ getFieldValue }) =>
              getFieldValue('capacityMode') === 'limited' ? (
                <Form.Item
                  name="capacity"
                  label="最多可放（台）"
                  rules={[{ required: true, message: '请输入台数，或改回「无限制」' }]}
                  extra="超出这个台数后，入库、移库、撤销归位都不会再把机器放进这个库位；已在架上的不会被赶走，等自然疏散"
                >
                  <InputNumber min={1} max={9999} precision={0} style={{ width: '100%' }} addonAfter="台" />
                </Form.Item>
              ) : null
            }
          </Form.Item>
        </Form>
      </Modal>

      {/* 新建 / 编辑仓库 */}
      <Modal
        title={whModal?.id ? '编辑仓库' : '新建仓库'}
        open={!!whModal}
        onCancel={() => setWhModal(null)}
        onOk={() => whForm.submit()}
        okText={whModal?.id ? '保存' : '创建'}
        cancelText="取消"
        confirmLoading={saveWarehouse.isPending}
        destroyOnHidden
      >
        <Form<WhFormValues>
          key={`${whModal?.id ?? 'new'}`}
          form={whForm}
          layout="vertical"
          style={{ marginTop: 12 }}
          initialValues={{
            code: whModal?.code ?? '',
            name: whModal?.name ?? '',
            address: whModal?.address ?? '',
            manager: whModal?.manager ?? '',
          }}
          onFinish={(v) => whModal && saveWarehouse.mutate({ ...v, id: whModal.id })}
        >
          <Form.Item name="code" label="仓库编码" rules={[{ required: true, message: '请输入编码' }]} extra="如 WH-01，全站唯一">
            <Input placeholder="WH-01" onPressEnter={() => whForm.submit()} />
          </Form.Item>
          <Form.Item name="name" label="仓库名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="中心仓" onPressEnter={() => whForm.submit()} />
          </Form.Item>
          <Form.Item name="address" label="地址">
            <Input placeholder="选填，如 高新区天府二街 88 号" />
          </Form.Item>
          <Form.Item name="manager" label="负责人">
            <Input placeholder="选填" />
          </Form.Item>
        </Form>
      </Modal>
    </PageContainer>
  );
}
