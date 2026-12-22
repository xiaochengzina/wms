/**
 * 发货出库
 *
 * 操作员流程：把光标放在①里逐台扫码 → ②核对（哪台不存在、哪台不在库、是否跨仓）→
 * ③选原因并确认。一次一单，确认即出库（建单与确认在服务端同一个事务里，不留孤儿草稿）。
 *
 * 这个文件只管装配：状态在 [outbound/useOutboundState.tsx](file:///D:/Dev/wms/web/src/pages/outbound/useOutboundState.tsx)，
 * 三张卡分别在同目录 `ScanCard` / `VerifyCard` / `ReasonCard`，常量与分组类型在 `outbound/types.ts`。
 */
import { Alert, Col, Flex, Row, Typography } from 'antd';
import CameraScanner from '../components/CameraScanner';
import PageContainer from '../ui/PageContainer';
import AutoDismiss from '../ui/AutoDismiss';
import ReasonCard from './outbound/ReasonCard';
import ScanCard from './outbound/ScanCard';
import VerifyCard from './outbound/VerifyCard';
import { useOutboundState } from './outbound/useOutboundState';

export default function Outbound() {
  const s = useOutboundState();

  return (
    <PageContainer title="发货出库" desc="逐台扫描序列号，系统自动识别型号与库位，核对无误后一键出库">
      {s.result && (
        <Alert
          type="success"
          showIcon
          closable
          onClose={s.clearResult}
          style={{ marginBottom: 16 }}
          title={
            <Flex align="center" justify="space-between" gap={10}>
              <span>
                {`${s.result.label}完成，共 ${s.result.count} 台`}
              </span>
              {/*
                和入库那两张结果卡同一个收场方式：3 秒圆环倒计时走完自己消失，
                输入框一有动静立刻收。这张卡挂在扫码框正上方，
                一直钉在那儿会被读成"下一台的结果"（他报的原话是"会误导其它人"）。
                手动关闭的 × 仍然留着。
              */}
              <AutoDismiss onDismiss={s.clearResult} />
            </Flex>
          }
          description={
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              单据号{' '}
              <Typography.Text copyable className="wms-num">
                {s.result.orderNo}
              </Typography.Text>
              ，可在「出入库记录」中查询
            </Typography.Text>
          }
        />
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <ScanCard
            snText={s.snText}
            count={s.sns.length}
            snRef={s.snRef}
            onSnTextChange={s.onSnTextChange}
            onClear={s.clearInput}
            onScan={s.openScan}
          />

          <VerifyCard
            itemCount={s.items.length}
            snsCount={s.sns.length}
            tooMany={s.tooMany}
            rejected={s.rejected}
            showWaiting={s.showWaiting}
            hasNotices={s.hasNotices}
            problemCount={s.problems.length}
            problemLines={s.problemLines}
            mixedWarehouse={s.mixedWarehouse}
            warehouseNames={s.warehouseNames}
            resolveIsError={s.resolveIsError}
            resolveError={s.resolveError}
            resolveRetrying={s.resolveFetching}
            resolvePending={s.resolvePending}
            onRetry={s.resolveRetry}
            items={s.items}
          />
        </Col>

        <Col xs={24} lg={9}>
          <ReasonCard
            type={s.type}
            onTypeChange={s.onTypeChange}
            needPartner={s.needPartner}
            partnerOptions={s.partnerOptions}
            partnerId={s.partnerId}
            newPartnerName={s.partnerName}
            onPartnerChange={s.onPartnerChange}
            onNewPartnerName={s.onNewPartnerName}
            optionsPending={s.options.isPending}
            optionsFetching={s.options.isFetching}
            onGoCustomers={s.goCustomers}
            needTargetWarehouse={s.needTargetWarehouse}
            targetWarehouseId={s.targetWarehouseId}
            onTargetWarehouseChange={s.onTargetWarehouseChange}
            targetWarehouseOptions={s.targetWarehouseOptions}
            itemCount={s.items.length}
            grouped={s.grouped}
            totalAmountCents={s.totalAmountCents}
            ready={s.ready}
            submitting={s.submitting}
            canWrite={s.canWrite}
            onConfirm={s.askConfirm}
            snsCount={s.sns.length}
            tooMany={s.tooMany}
          />
        </Col>
      </Row>

      <CameraScanner
        open={s.scanOpen}
        onClose={s.closeScan}
        title="扫要出库的机器"
        onDetect={s.onScanDetect}
      />
    </PageContainer>
  );
}
