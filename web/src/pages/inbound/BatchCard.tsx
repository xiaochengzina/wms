/**
 * 批量入库的两块界面：提交前的逐行核对（`BatchCard`）与提交后的结果（`BatchSuccessCard`）。
 *
 * 只在粘贴框里**两行以上**时才出现（`useBatchInbound.batchMode`）；一行仍然走单机那条
 * "核对信息 → 确认入库"的路径。判定只看行数，不看内容 —— 让人猜哪条路径生效是界面最坏的事。
 *
 * 核对表**完整列出解析出来的每一列**（含日期与入库人）：批量一次上百台，只挑几列显示的话，
 * 粘错表头、整列错位这类错在提交前根本看不出来 —— 而它落库之后就是上百台机器的档案是错的。
 */
import { Alert, Button, Card, DatePicker, Flex, Table, Tag, Typography } from 'antd';
import { LABEL } from '../../label';
import { InboxOutlined, PrinterOutlined } from '@ant-design/icons';
import { localPagination } from '../../ui/pagination';
import AutoDismiss from '../../ui/AutoDismiss';
import { printJobs } from '../../labelPrint';
import { fmtDate } from '../../api';
import type { BatchResult, BatchRowError, BatchState } from './useBatchInbound';

/**
 * 列宽只在"窄列"上写死，型号 / 备注 / 问题 三列**不给宽度**让它自己分剩余空间。
 *
 * 上一版每列都给了宽度（合计约 1480px），比左列容器（1080p 下约 1020px）宽出 45%，
 * 于是 `scroll.x` 把表撑出横向滚动条、列与列之间还挤——他截图里指的就是这个。
 * 不给弹性列定宽，容器变窄时是它们缩，而不是整张表溢出。
 */
const COLUMNS = (hasIssue: boolean) => [
  { title: '行', dataIndex: 'line', width: 44 },
  { title: '入库日期', dataIndex: 'date', width: 96, render: (v: string | null) => <span className="wms-num">{fmtDate(v)}</span> },
  { title: '型号', dataIndex: 'model', ellipsis: true },
  { title: 'CPU', dataIndex: 'cpu', width: 104, ellipsis: true },
  { title: '显卡', dataIndex: 'gpu', width: 72, ellipsis: true },
  { title: '内存', dataIndex: 'ram', width: 60, ellipsis: true },
  { title: '硬盘', dataIndex: 'disk', width: 84, ellipsis: true },
  { title: '价格', dataIndex: 'costYuan', width: 72, render: (v: number | null) => (v == null ? '—' : <span className="wms-num">{v}</span>) },
  { title: 'SN', dataIndex: 'sn', width: 116, ellipsis: true },
  { title: '入库人', dataIndex: 'handler', width: 72, ellipsis: true },
  { title: '备注', dataIndex: 'remark', ellipsis: true },
  ...(hasIssue ? [{ title: '问题', dataIndex: 'issue', ellipsis: true }] : []),
];

function errorOf(errors: BatchRowError[], line: number): string {
  return errors.filter((e) => e.line === line).map((e) => e.reason).join('；');
}

export function BatchCard({ batch }: { batch: BatchState }) {
  const { rows, preview, rowErrors, limit, tooMany } = batch;
  const tableRows = rows.map((r) => ({ ...r, key: r.line, issue: errorOf(rowErrors ?? preview, r.line) }));

  return (
    <Card className="wms-card" title={`② 批量核对（${rows.length} 行，一次提交 = 一张单）`}>
      <Flex vertical gap={12}>
        {tooMany && (
          <Alert
            type="error"
            showIcon
            message={`一次最多 ${limit} 台，这次粘了 ${rows.length} 行。请分几次提交，这一批一台都不会入库`}
          />
        )}
        {preview.length > 0 && !rowErrors && (
          <Alert
            type="warning"
            showIcon
            message={`有 ${preview.length} 行看着不对（下表已按行号标出），提交会被整批拦下`}
          />
        )}
        {rowErrors && (
          <Alert
            type="error"
            showIcon
            message={`服务端预检拦下 ${rowErrors.length} 行，这一批一台都没有入库`}
            description={
              <div>
                {rowErrors.slice(0, 20).map((e) => (
                  <div key={`${e.line}-${e.sn}`}>
                    第 {e.line} 行 {e.sn ? `「${e.sn}」` : ''}：{e.reason}
                  </div>
                ))}
                {rowErrors.length > 20 && <div>…另有 {rowErrors.length - 20} 行</div>}
              </div>
            }
          />
        )}

        <Table
          size="small"
          rowKey="key"
          columns={COLUMNS(rows.some((r) => errorOf(rowErrors ?? preview, r.line) !== ''))}
          dataSource={tableRows}
          pagination={localPagination({ pageSize: 20, unit: '行' })}
          tableLayout="fixed"
          rowClassName={(r) => (r.issue ? 'wms-row-error' : '')}
        />

        <Flex wrap gap={12} align="center">
          <Flex align="center" gap={8}>
            <Typography.Text>业务日期</Typography.Text>
            <DatePicker value={batch.bizDate} onChange={batch.setBizDate} allowClear={false} placeholder="选择日期" />
          </Flex>
          <Typography.Text type="secondary">
            入库人逐行取第 8 列（一批可能不止一个人收），所以这里不给整批填一个；
            业务日期整批共用一张单，行里的日期列只用于核对
          </Typography.Text>
        </Flex>
      </Flex>
    </Card>
  );
}

/** 提交那一块排在「③ 选择库位」**下面**，与单机入库同一位置：先选格子再点提交 */
export function BatchSubmit({ batch }: { batch: BatchState }) {
  const { rows, tooMany, rowErrors, busy, submit } = batch;
  const blocked = tooMany || rows.length === 0 || (rowErrors?.length ?? 0) > 0;
  return (
    <Flex vertical gap={6} style={{ marginTop: 16 }}>
      <Button
        type="primary"
        size="large"
        block
        icon={<InboxOutlined />}
        loading={busy}
        disabled={blocked}
        onClick={submit}
        style={{ height: 48, fontSize: 16 }}
      >
        批量入库 {rows.length} 台
      </Button>
      <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
        一行有问题就整批拦下，不会出现"入了一半"；库位用上面选的那一格，装不下同样拦下
      </Typography.Text>
    </Flex>
  );
}

export function BatchSuccessCard({
  result,
  onPrint,
  printing,
  onDismiss,
}: {
  result: BatchResult;
  onPrint: () => void;
  printing: boolean;
  onDismiss: () => void;
}) {
  return (
    // 底部间距与单机那张 SuccessCard 一致：结果卡挂在 Row 之上，页面没有别的机制给它撑开，
    // 少了这一行它就会和「① 粘贴」卡贴在一起
    <Card className="wms-card" style={{ marginBottom: 16 }}>
      <Flex vertical gap={8}>
        <Flex gap={10} align="center" wrap>
          <Typography.Text strong style={{ fontSize: 15 }}>
            已入库 · 单据 {result.orderNo}
          </Typography.Text>
          <Tag color="green">{result.qty} 台</Tag>
          {result.createdProducts > 0 && <Tag>{result.createdProducts} 个新型号</Tag>}
          {/* 环跟着标题那一行走（贴右），不浮在卡片右上角 */}
          <span style={{ marginLeft: 'auto' }}>
            <AutoDismiss onDismiss={onDismiss} />
          </span>
        </Flex>
        <Typography.Text type="secondary">
          {result.qty} 台
          {result.location
            ? <>已放进 <b>{result.location.code}</b>（{result.location.name}）</>
            : '进了「未归位」，之后在库位管理里摆架'}
          · 明细 {result.lineCount} 行
        </Typography.Text>
        <Button icon={<PrinterOutlined />} onClick={onPrint} disabled={printing} loading={printing} style={{ alignSelf: 'flex-start' }}>
          打印这 {result.qty} 张标签{printJobs(result.qty) > 1 ? `（分 ${printJobs(result.qty)} 次）` : ''}
        </Button>
        {/* 说明单独一行：跟在按钮右边会和按钮挤在一起，读起来像按钮文字的一部分 */}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {printJobs(result.qty) > 1
            ? `一次打印作业最多 ${LABEL.printChunkMax} 张，多了会分作业 —— 每个作业弹一次确认框，不是一张贴一次`
            : '一个打印作业出这一批，只弹一次确认框'}
        </Typography.Text>
      </Flex>
    </Card>
  );
}
