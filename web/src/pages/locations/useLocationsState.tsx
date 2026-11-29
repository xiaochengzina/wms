/**
 * 库位管理页的**状态层**（从 `Locations.tsx` 切出来）。
 *
 * 分界线是"要不要碰渲染"：这里全是选择状态、取数、变更、危险操作确认与弹窗开关，
 * 一行 JSX 渲染都没有（只有 `modal.confirm` 的提示内容，它本身就是那段确认框的文案）。
 * 切之前这些和 Tab 的布局混在一起，改一句"停用仓库"的文案要滚过四段 useQuery，
 * 改明细取数的 pageSize 要滚过三个确认框。
 *
 * 返回的是一组**给渲染用的名字**（`onSelectLocation` 而不是 `setActiveId`），
 * 这样页面根文件读起来是"点哪个库位/移到哪/删哪张"，而不是"set 某某 state"。
 */
import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, Flex, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../api';
import { refreshStockViews } from '../../refresh';
import type { Location, Paged, ScreenData, SerialItem, Warehouse } from '../../types';
import { useLabelPrint, labelOfSerial } from '../../labelPrint';
import { stockKey } from '../../queryKeys';
import type { LocEditing, LocEditable, LocFormValues, LocRef, WhEditing, WhFormValues } from './types';
import { LOCATION_ROWS } from './types';

export function useLocationsState() {
  const { message, modal } = AntApp.useApp();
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

  return {
    /* 取数与派生 */
    screen,
    warehouses,
    screenWarehouses,
    warehousesList: warehouses.data ?? [],
    activeWarehouseId,
    locations,
    active,
    activeId,
    qtyMap,
    machines,
    rows,
    machinesTotal: machines.data?.total ?? 0,
    totalQty,
    busyCount,
    freeCount,
    /* 选择与开关 */
    selected,
    targetId,
    locModal,
    whModal,
    ledgerWhId,
    moveOpen,
    snMoveOpen,
    onWarehouseChange: (id: string) => setWarehouseId(id),
    onSelectLocation: setActiveId,
    onSelectedChange: setSelected,
    onTargetChange: setTargetId,
    onLedgerExpand: setLedgerWhId,
    openMove: () => setMoveOpen(true),
    closeMove: () => setMoveOpen(false),
    openSnMove: () => setSnMoveOpen(true),
    closeSnMove: () => setSnMoveOpen(false),
    closeLocModal: () => setLocModal(null),
    closeWhModal: () => setWhModal(null),
    /* 变更与确认 */
    invalidateAll,
    saveLocation,
    saveWarehouse,
    // 移位弹窗只要"在忙"这一个信号，不把整个 mutation 递给渲染
    moveMachinesPending: moveMachines.isPending,
    openCreateLocation,
    openEditLocation,
    openCreateWarehouse,
    openEditWarehouse,
    confirmDeleteLocation,
    confirmToggleLocation,
    confirmToggleWarehouse,
    printSelected,
    submitMove,
  };
}
