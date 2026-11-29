/**
 * 库存盘点
 *
 * 操作员流程：建单（选仓库或库位，整仓也行）→ 逐台扫码 → 看差异 → 结束盘点。
 * **盘点只记录差异，不改库存**：盘亏要另行开出库单（这一页能直接开），
 * 盘盈要在「收货入库」建档。
 *
 * 这个文件只管装配：筛选与列表在 `stocktake/StocktakeList.tsx`、新建弹窗在
 * `stocktake/CreateStocktakeModal.tsx`、详情抽屉在 `stocktake/StocktakeDrawer.tsx`，
 * 取数与写操作在 [stocktake/useStocktakeState.tsx](file:///D:/Dev/wms/web/src/pages/stocktake/useStocktakeState.tsx)，
 * 类型与状态字典在 `stocktake/types.ts`。
 */
import { Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import CameraScanner from '../components/CameraScanner';
import PageContainer from '../ui/PageContainer';
import CreateStocktakeModal from './stocktake/CreateStocktakeModal';
import StocktakeDrawer from './stocktake/StocktakeDrawer';
import StocktakeList from './stocktake/StocktakeList';
import { useStocktakeState } from './stocktake/useStocktakeState';

export default function Stocktake() {
  const s = useStocktakeState();

  return (
    <PageContainer
      title="库存盘点"
      desc="按库位或整仓建单，扫码清点，自动比对盘盈盘亏，不改库存"
      extra={
        s.canAdjust && (
          <Button type="primary" icon={<PlusOutlined />} onClick={s.openCreate}>
            新建盘点
          </Button>
        )
      }
    >
      <StocktakeList s={s} />

      <CreateStocktakeModal s={s} />

      <StocktakeDrawer s={s} />

      {/* 相机扫码：结果追加进扫码框，关闭后焦点还给扫码框 */}
      <CameraScanner
        open={s.cameraOpen}
        onClose={s.closeCamera}
        title="扫要盘点的机器"
        onDetect={s.onScanDetect}
      />
    </PageContainer>
  );
}
