/**
 * 待还清单 —— 借出（LOANED）+ 送修（REPAIR）两类"外借未还"的机器。
 *
 * 用到的接口：
 *   GET  /api/loans?page&pageSize&q&overdue        外借清单 + summary 汇总（权限 stock:read，路由已守卫）
 *   POST /api/loans/:id/return   { locationId }     归还 / 返库，后端自动生成并确认一张入库单（inbound:write）
 *   POST /api/loans/:id/extend   { dueDate }        续借，改借出单的应还日期（outbound:write）
 *   GET  /api/stock/screen                          归还时选库位用（库位 + 现有台数）
 *   GET  /api/loans/export[.xlsx]?q&overdue         按当前筛选导出全部（Excel / CSV，服务端生成）
 *
 * 这个文件只管装配：汇总卡与筛选在 `loans/LoansHeader.tsx`，表格在 `loans/LoanTable.tsx`，
 * 两个弹窗在 `loans/LoanModals.tsx`，取数与写操作在 `loans/useLoansState.tsx`，
 * 类型与 `kindLabel` / `backVerb` 在 `loans/types.ts`。
 */
import { Button } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import CameraScanner from '../components/CameraScanner';
import PageContainer from '../ui/PageContainer';
import ExportButton from '../ui/ExportButton';
import { FilterCard, SummaryCards } from './loans/LoansHeader';
import LoanTable from './loans/LoanTable';
import { ExtendLoanModal, ReturnLoanModal } from './loans/LoanModals';
import { useLoansState } from './loans/useLoansState';

export default function Loans() {
  const s = useLoansState();
  const filteredEmpty = s.filters.q.trim() !== '' || s.filters.overdue === '1';

  return (
    <PageContainer
      title="待还清单"
      desc="借出和送修的机器都在这儿，归还或返库后自动回到库位"
      extra={
        <>
          <ExportButton loadingKind={s.exporting ? 'xlsx' : null} onPick={(k) => void s.exportNow(k)} />
          <Button icon={<ReloadOutlined />} loading={s.isFetching} onClick={() => s.refetch()}>
            刷新
          </Button>
        </>
      }
    >
      <SummaryCards summary={s.summary} loading={s.isLoading && !s.hasData} />

      <FilterCard
        form={s.form}
        summary={s.summary}
        fetching={s.isFetching}
        loading={s.isLoading}
        onScan={s.openScan}
        onFinish={s.applyFilters}
        onReset={s.resetFilters}
      />

      <LoanTable
        rows={s.rows}
        total={s.total}
        isLoading={s.isLoading}
        isFetching={s.isFetching}
        isError={s.isError}
        error={s.error}
        hasData={s.hasData}
        onRetry={() => s.refetch()}
        page={s.page}
        pageSize={s.pageSize}
        setPage={s.setPage}
        setPageSize={s.setPageSize}
        canReturn={s.canReturn}
        canExtend={s.canExtend}
        onReturn={s.openReturn}
        onExtend={s.openExtend}
        filteredEmpty={filteredEmpty}
      />

      <ReturnLoanModal
        returning={s.returning}
        form={s.returnForm}
        pending={s.returnPending}
        locationOptions={s.locationOptions}
        screenFetching={s.screenFetching}
        screenIsError={s.screenIsError}
        screenError={s.screenError}
        screenRefetch={s.screenRefetch}
        inboundTypeLabel={s.inboundTypeLabel}
        onCancel={s.closeReturn}
        onOk={s.okReturn}
        onFinish={s.submitReturn}
      />

      <ExtendLoanModal
        extending={s.extending}
        form={s.extendForm}
        pending={s.extendPending}
        onCancel={s.closeExtend}
        onOk={s.okExtend}
        onFinish={s.submitExtend}
      />

      <CameraScanner
        open={s.scanOpen}
        onClose={s.closeScan}
        title="相机扫码（序列号）"
        onDetect={s.onScanDetect}
      />
    </PageContainer>
  );
}
