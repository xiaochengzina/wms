/**
 * 库存大屏
 *
 * 这个文件只管装配：六块可视组件 + 两条弹窗，状态都在 [screen/useScreenState.tsx](file:///D:/Dev/wms/web/src/pages/screen/useScreenState.tsx)。
 *
 * 大屏是给"站在电视前"或"手机上看"的人用的，所以取数失败必须明说 ——
 * 否则四个 KPI 全是 0，值班的人会把"接口挂了"读成"库存空了"（那张 Alert 在这页的根上，
 * 不在组件里，因为它盖的是整屏的数据可信度）。
 */
import { Alert, Button, Col, Flex, Row, Typography } from 'antd';
import { ExportOutlined, ImportOutlined, ReloadOutlined } from '@ant-design/icons';
import PageContainer from '../ui/PageContainer';
import { TREND_IN, TREND_OUT, TrendCard } from './screen/Trend';
import LocationHeatPanel from './screen/LocationHeatPanel';
import { ScanHero, TodayInOutCard } from './screen/TopCards';
import StatCards from './screen/StatCards';
import { LedgerRecentCard, ModelsPanel } from './screen/SidePanels';
import { LocationSerialsModal } from './screen/ScreenModals';
import LocateModal from '../components/LocateModal';
import { useScreenState } from './screen/useScreenState';

/**
 * 中部两卡固定等高。
 * 之前按内容自然高度排，库位少 / 机型多的时候两卡差出几百像素，页面就出现大块空白；
 * 让卡片跟着数据量伸缩又会让布局每次刷新都在变。固定高度 + 卡内滚动条，布局与数据量解耦。
 *
 * 452 = 卡头 55 + 内容区 397：当前 12 个库位（3 行 × 92）刚好放下不出滚动条，
 * 第 4 行起才滚；机型列表 8 条本来就会滚，两条路径都覆盖到了。
 */
const PANEL_H = 452;

export default function Screen() {
  const s = useScreenState();

  return (
    <PageContainer
      title={
        <Flex align="center" gap={10}>
          库存大屏
          {s.isFetching && (
            <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              刷新中…
            </Typography.Text>
          )}
        </Flex>
      }
      desc={`数据每 30 秒自动刷新 · 更新于 ${
        s.dataUpdatedAt ? new Date(s.dataUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
      }`}
      extra={
        <Button icon={<ReloadOutlined />} loading={s.isFetching} onClick={() => s.refetch()}>
          刷新
        </Button>
      }
    >
      {s.isError && (
        // 大屏取不到数时必须明说：否则四个 KPI 全是 0，值班的人会把"接口挂了"读成"库存空了"
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="库存数据没取到"
          description={`${(s.error as Error)?.message ?? '网络或服务异常'} · 下面显示的是上一次成功的数据（若有）`}
          action={
            <Button size="small" onClick={() => s.refetch()}>
              重试
            </Button>
          }
        />
      )}
      {/* 顶部：扫码定位 + 核心指标 */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <ScanHero
            keyword={s.keyword}
            locating={s.locating}
            onKeywordChange={s.onKeywordChange}
            onLocate={s.onLocate}
          />
        </Col>
        <Col xs={24} lg={9}>
          <TodayInOutCard
            totals={s.totals}
            todayPoint={s.todayPoint}
            todayMissing={s.todayMissing}
            trendSum={s.trendSum}
          />
        </Col>
      </Row>

      {/* 核心指标：拆出今日卡后右侧放不下 2×2，改成通栏一行四张 */}
      <StatCards totals={s.totals} modelsTotal={s.data?.modelsTotal ?? 0} />

      {/* 近 7 日出入库：入库、出库各一张卡 */}
      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} lg={12}>
          <TrendCard
            icon={<ImportOutlined style={{ color: TREND_IN }} />}
            title="近 7 日入库"
            color={TREND_IN}
            points={s.inPoints}
            top={s.trendTop}
            total={s.trendSum.in}
            loading={s.loading}
            empty={s.trend.length === 0}
          />
        </Col>
        <Col xs={24} lg={12}>
          <TrendCard
            icon={<ExportOutlined style={{ color: TREND_OUT }} />}
            title="近 7 日出库"
            color={TREND_OUT}
            points={s.outPoints}
            top={s.trendTop}
            total={s.trendSum.out}
            loading={s.loading}
            empty={s.trend.length === 0}
          />
        </Col>
      </Row>

      {/* 中部：库位分布 + 机型 TOP */}
      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} lg={15}>
          <LocationHeatPanel
            groups={s.byWarehouse}
            heatAll={s.heatAll}
            totals={s.totals}
            onSelect={s.onSelectLocation}
            panelHeight={PANEL_H}
          />
        </Col>
        <Col xs={24} lg={9}>
          <ModelsPanel
            models={s.data?.models ?? []}
            modelsTotal={s.data?.modelsTotal ?? 0}
            maxModel={s.maxModel}
            totals={s.totals}
            loading={s.loading}
            panelHeight={PANEL_H}
          />
        </Col>
      </Row>

      {/* 底部：最近出入库（通栏，宽度够放配置列） */}
      <LedgerRecentCard
        rows={s.recentRows}
        loading={s.recentLoading}
        loadError={s.recentError}
        onRetry={s.recentRetry}
      />

      <LocateModal hit={s.hit} miss={s.miss} onClose={s.closeLocate} />

      <LocationSerialsModal
        activeLoc={s.activeLoc}
        rows={s.locRows}
        total={s.locTotal}
        loading={s.locLoading}
        isError={s.locIsError}
        error={s.locError}
        fetching={s.locFetching}
        onRetry={s.locRetry}
        onClose={s.closeLocation}
      />
    </PageContainer>
  );
}
