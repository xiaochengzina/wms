/**
 * 库位管理 —— 按 DESIGN.md 从零重写。
 *
 * Tab「库位总览」：旧页核心动线（仓库切换 / 统计 / 库位分布 / 库位机器明细 / 批量移位 / 删除 / 补打标签）。
 * Tab「仓库与库位档案」：仓库新建与编辑、停用/启用，以及每个仓库全部库位（含已停用）的增删改与启停。
 *
 * 页面自己只留"状态 + 取数 + 变更 + 危险操作确认"这一层，可视块在 ./locations/ 下：
 * 原来 1259 行一个文件，改一处要在两个 Tab 和四个弹窗之间滚上滚下（见 docs/审查标准.md 的行数红线）。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Flex,
  Row,
  Select,
  Tabs,
  Typography,
  theme,
} from 'antd';
import { AppstoreAddOutlined, ReloadOutlined, ScanOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, fmtDateTime } from '../api';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import type { Location, Paged, ScreenData, SerialItem, Warehouse } from '../types';
import { BRAND } from '../theme';
import PageContainer from '../ui/PageContainer';
import { StatCard } from '../ui/Bits';
import { useLabelPrint, labelOfSerial } from '../labelPrint';
import { stockKey } from '../queryKeys';
import { LocationDetailCard } from './locations/LocationDetailCard';
import { LocationFormModal } from './locations/LocationFormModal';
import { LocationTiles } from './locations/LocationTiles';
import { MoveBySnModal } from './locations/MoveBySnModal';
import { MoveModal } from './locations/MoveModal';
import { WarehouseFormModal } from './locations/WarehouseFormModal';
import { LedgerTab } from './locations/LedgerTab';
import type { LocEditing, LocEditable, LocFormValues, LocRef, WhEditing, WhFormValues } from './locations/types';
import { LOCATION_ROWS } from './locations/types';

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
  const [locModal, setLocModal] = useState<LocEditing | null>(null);
  const [whModal, setWhModal] = useState<WhEditing | null>(null);
  const { printLabels } = useLabelPrint();
  const [ledgerWhId, setLedgerWhId] = useState<string>();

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
      setActiveId(locations[0]?.id);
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

  const openEditLocation = (loc: LocEditable) => {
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

  const submitMove = () => {
    if (!targetId) {
      message.warning('请选择要移到的库位');
      return;
    }
    moveMachines.mutate({ serialIds: selected, locationId: targetId });
  };

  /* ---------------- 派生统计 ---------------- */

  const rows = machines.data?.items ?? [];
  const totalQty = locations.reduce((s, l) => s + l.qty, 0);
  const busyCount = locations.filter((l) => l.qty > 0).length;
  const freeCount = locations.length - busyCount;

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
          <LocationTiles
            locations={locations}
            activeId={activeId}
            totalQty={totalQty}
            loading={screen.isLoading}
            canWrite={can('warehouse:write')}
            onSelect={setActiveId}
            onCreate={openCreateLocation}
          />
        </Col>

        <Col xs={24} lg={18}>
          <LocationDetailCard
            active={active}
            rows={rows}
            total={machines.data?.total ?? 0}
            loading={machines.isLoading}
            isError={machines.isError}
            error={machines.error}
            retrying={machines.isFetching}
            selected={selected}
            canAdjust={can('stock:adjust')}
            canWrite={can('warehouse:write')}
            onRetry={() => machines.refetch()}
            onSelectedChange={setSelected}
            onMove={() => setMoveOpen(true)}
            onPrint={printSelected}
            onEdit={openEditLocation}
            onDelete={confirmDeleteLocation}
          />
        </Col>
      </Row>
    </Flex>
  );

  /* ---------------- Tab 2：仓库与库位档案 ---------------- */

  const ledger = (
    <LedgerTab
      warehouses={warehouses.data ?? []}
      loading={warehouses.isLoading}
      qtyMap={qtyMap}
      expandedId={ledgerWhId}
      canWrite={can('warehouse:write')}
      onExpand={setLedgerWhId}
      onCreate={openCreateWarehouse}
      onEdit={openEditWarehouse}
      onToggle={confirmToggleWarehouse}
      onEditLocation={openEditLocation}
      onToggleLocation={confirmToggleLocation}
      onDeleteLocation={confirmDeleteLocation}
    />
  );

  const tabItems = [
    { key: 'overview', label: '库位总览', children: overview, destroyOnHidden: true },
    { key: 'ledger', label: '仓库与库位档案', children: ledger, destroyOnHidden: true },
  ];

  return (
    <PageContainer title="库位管理" desc="维护仓库与库位档案，查看库位上的机器、移位并补打标签">
      <Tabs items={tabItems} />

      <MoveModal
        open={moveOpen}
        count={selected.length}
        fromCode={active?.code}
        locations={locations}
        excludeId={activeId}
        targetId={targetId}
        pending={moveMachines.isPending}
        onTargetChange={setTargetId}
        onClose={() => setMoveOpen(false)}
        onSubmit={submitMove}
      />

      <MoveBySnModal
        open={snMoveOpen}
        locations={locations}
        warehouseId={activeWarehouseId}
        onClose={() => setSnMoveOpen(false)}
        onMoved={invalidateAll}
      />

      <LocationFormModal
        editing={locModal}
        saving={saveLocation.isPending}
        onCancel={() => setLocModal(null)}
        onSave={(v) => saveLocation.mutate(v)}
      />

      <WarehouseFormModal
        editing={whModal}
        saving={saveWarehouse.isPending}
        onCancel={() => setWhModal(null)}
        onSave={(v) => saveWarehouse.mutate(v)}
      />
    </PageContainer>
  );
}
