/**
 * 库位管理 —— 按 DESIGN.md 从零重写。
 *
 * Tab「库位总览」：旧页核心动线（仓库切换 / 统计 / 库位分布 / 库位机器明细 / 批量移位 / 删除 / 补打标签）。
 * Tab「仓库与库位档案」：仓库新建与编辑、停用/启用，以及每个仓库全部库位（含已停用）的增删改与启停。
 *
 * 这个文件**只管渲染**：选择状态、取数、变更、危险操作确认与弹窗开关都在
 * `./locations/useLocationsState.tsx`，可视块在 `./locations/` 下各组件里。
 * 原来 1259 行一个文件，改一处要在两个 Tab 和四个弹窗之间滚上滚下
 * （见 docs/审查标准.md 的行数红线）。
 */
import { Button, Card, Col, Flex, Row, Select, Tabs, Typography, theme } from 'antd';
import { AppstoreAddOutlined, ReloadOutlined, ScanOutlined } from '@ant-design/icons';
import { fmtDateTime } from '../api';
import { useAuth } from '../auth';
import { BRAND } from '../theme';
import PageContainer from '../ui/PageContainer';
import { StatCard } from '../ui/Bits';
import { LocationDetailCard } from './locations/LocationDetailCard';
import { LocationFormModal } from './locations/LocationFormModal';
import { LocationTiles } from './locations/LocationTiles';
import { MoveBySnModal } from './locations/MoveBySnModal';
import { MoveModal } from './locations/MoveModal';
import { WarehouseFormModal } from './locations/WarehouseFormModal';
import { LedgerTab } from './locations/LedgerTab';
import { useLocationsState } from './locations/useLocationsState';

export default function Locations() {
  const { token } = theme.useToken();
  const { can } = useAuth();
  const s = useLocationsState();

  /* ---------------- Tab 1：库位总览 ---------------- */

  const overview = (
    <Flex vertical gap={16}>
      <Card className="wms-card">
        <Flex align="center" justify="space-between" gap={12} wrap>
          <Flex align="center" gap={12} wrap>
            <Typography.Text type="secondary">仓库</Typography.Text>
            <Select
              style={{ width: 220 }}
              // 左边那句「仓库」是 Typography.Text 不是 label，读屏拿不到名字，台账也一样
              aria-label="库位分布的仓库"
              value={s.activeWarehouseId}
              onChange={(v) => s.onWarehouseChange(v)}
              placeholder="选择仓库"
              options={s.screenWarehouses.map((w) => ({ value: w.id, label: `${w.name}（${w.qty} 台）` }))}
            />
            <Typography.Text type="secondary">
              共 <b className="wms-num" style={{ color: BRAND.primary }}>{s.locations.length}</b> 个库位 ·{' '}
              <b className="wms-num" style={{ color: BRAND.primary }}>{s.totalQty}</b> 台在库
            </Typography.Text>
          </Flex>
          <Flex gap={8}>
            {can('stock:adjust') && (
              <Button icon={<ScanOutlined />} onClick={s.openSnMove}>
                按序列号移位
              </Button>
            )}
            <Button icon={<ReloadOutlined />} loading={s.screen.isFetching} onClick={s.invalidateAll}>
              刷新
            </Button>
            {can('warehouse:write') && (
              <Button type="primary" icon={<AppstoreAddOutlined />} onClick={s.openCreateLocation}>
                新增库位
              </Button>
            )}
          </Flex>
        </Flex>
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={12} md={6}>
          <StatCard title="库位总数" value={s.locations.length} suffix="个" loading={s.screen.isLoading} />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="在用库位"
            value={s.busyCount}
            suffix="个"
            hint="有机器在架"
            loading={s.screen.isLoading}
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="空闲库位"
            value={s.freeCount}
            suffix="个"
            accent={s.freeCount > 0 ? token.colorSuccess : undefined}
            loading={s.screen.isLoading}
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="在库机器"
            value={s.totalQty}
            suffix="台"
            hint={s.screen.data ? `更新于 ${fmtDateTime(s.screen.data.updatedAt)}` : undefined}
            loading={s.screen.isLoading}
          />
        </Col>
      </Row>

      <Row gutter={[16, 16]} align="stretch">
        <Col xs={24} lg={6}>
          <LocationTiles
            locations={s.locations}
            activeId={s.activeId}
            totalQty={s.totalQty}
            loading={s.screen.isLoading}
            canWrite={can('warehouse:write')}
            isError={s.screen.isError}
            error={s.screen.error}
            onRetry={() => s.screen.refetch()}
            onSelect={s.onSelectLocation}
            onCreate={s.openCreateLocation}
          />
        </Col>

        <Col xs={24} lg={18}>
          <LocationDetailCard
            active={s.active}
            rows={s.rows}
            total={s.machinesTotal}
            loading={s.machines.isLoading}
            isError={s.machines.isError}
            error={s.machines.error}
            retrying={s.machines.isFetching}
            selected={s.selected}
            canAdjust={can('stock:adjust')}
            canWrite={can('warehouse:write')}
            onRetry={() => s.machines.refetch()}
            onSelectedChange={s.onSelectedChange}
            onMove={s.openMove}
            onPrint={s.printSelected}
            onEdit={s.openEditLocation}
            onDelete={s.confirmDeleteLocation}
          />
        </Col>
      </Row>
    </Flex>
  );

  /* ---------------- Tab 2：仓库与库位档案 ---------------- */

  const ledger = (
    <LedgerTab
      warehouses={s.warehousesList}
      loading={s.warehouses.isLoading}
      isError={s.warehouses.isError}
      error={s.warehouses.error}
      onRetry={() => s.warehouses.refetch()}
      qtyMap={s.qtyMap}
      expandedId={s.ledgerWhId}
      canWrite={can('warehouse:write')}
      onExpand={s.onLedgerExpand}
      onCreate={s.openCreateWarehouse}
      onEdit={s.openEditWarehouse}
      onToggle={s.confirmToggleWarehouse}
      onEditLocation={s.openEditLocation}
      onToggleLocation={s.confirmToggleLocation}
      onDeleteLocation={s.confirmDeleteLocation}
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
        open={s.moveOpen}
        count={s.selected.length}
        fromCode={s.active?.code}
        locations={s.locations}
        excludeId={s.activeId}
        targetId={s.targetId}
        pending={s.moveMachinesPending}
        onTargetChange={s.onTargetChange}
        onClose={s.closeMove}
        onSubmit={s.submitMove}
      />

      <MoveBySnModal
        open={s.snMoveOpen}
        locations={s.locations}
        warehouseId={s.activeWarehouseId}
        onClose={s.closeSnMove}
        onMoved={s.invalidateAll}
      />

      <LocationFormModal
        editing={s.locModal}
        saving={s.saveLocation.isPending}
        onCancel={s.closeLocModal}
        onSave={(v) => s.saveLocation.mutate(v)}
      />

      <WarehouseFormModal
        editing={s.whModal}
        saving={s.saveWarehouse.isPending}
        onCancel={s.closeWhModal}
        onSave={(v) => s.saveWarehouse.mutate(v)}
      />
    </PageContainer>
  );
}
