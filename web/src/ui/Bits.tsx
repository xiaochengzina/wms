import React from 'react';
import { Alert, Button, Card, Empty, Flex, Skeleton, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { LIMITS, ORDER_STATUS, SERIAL_STATUS } from '@shared/constants';

/**
 * 通用展示件 —— 状态标签 / 序列号 / 空值 / 金额 / KPI 卡片。
 * 所有页面的同一语义必须用这里的组件，保证全站一致。
 */

export function SerialStatusTag({ status }: { status?: string | null }) {
  if (!status) return <EmptyCell />;
  const meta = SERIAL_STATUS[status];
  return <Tag color={meta?.color}>{meta?.label ?? status}</Tag>;
}

export function OrderStatusTag({ status }: { status?: string | null }) {
  if (!status) return <EmptyCell />;
  const meta = ORDER_STATUS[status];
  return <Tag color={meta?.color}>{meta?.label ?? status}</Tag>;
}

/** 序列号：与正文同一字体族，只加 500 字重让 SN 在整行里跳出来（单据号等仍用 .wms-sn 的常规字重） */
export function SnText({ value }: { value?: string | null }) {
  if (!value) return <EmptyCell />;
  return (
    <span className="wms-sn" style={{ fontWeight: 500 }}>
      {value}
    </span>
  );
}

/** 空值占位：淡色长破折号，不与真实数据混淆 */
export function EmptyCell() {
  return <span style={{ color: 'rgba(0,0,0,0.25)' }}>—</span>;
}

/**
 * 金额：分转元，等宽数字。
 *
 * 空值判断只用 `== null`，**不能用 `!cents`**：服务端在非销售出库（借出/送修/报废/调拨/其它）
 * 和盘亏开单这两条路径上真的会写 `unitPriceCents: 0`（`Outbound.tsx` 的 `type === 'SALE' ? … : 0`、
 * `Stocktake.tsx` 的 `unitPriceCents: 0`）。那种单据的金额本来就是 0 元，显示成"—"就和
 * "这行没填价"完全分不开了 —— 而"没填价"在出库单上是要追责的。
 */
export function Money({ cents }: { cents?: number | null }) {
  if (cents == null) return <EmptyCell />;
  return (
    <span className="wms-num" style={{ fontWeight: 500 }}>
      {`¥${(cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
    </span>
  );
}

/**
 * 取数失败占位 —— 和"确实是空的"必须长得不一样。
 *
 * 这类界面错一次就是一次事故：网络抖一下，有货的库位在弹窗里显示成"这个库位目前是空的"，
 * 操作员就会去重建档案或以为货丢了；库位下拉取不到数据时显示"暂无库位"，操作员以为仓库被删了。
 * 更糟的是它**不报错**，所以事后从日志里根本查不出来。
 * 统一走这个组件：说清是"没取到"、带上原因、给一个「重试」。
 */
export function LoadError({
  error,
  onRetry,
  retrying,
  what,
}: {
  error?: unknown;
  onRetry: () => void;
  retrying?: boolean;
  what: string;
}) {
  return (
    <Flex vertical align="center" gap={6} style={{ padding: '4px 0' }}>
      <Typography.Text type="danger" style={{ fontSize: 13 }}>
        {what}没取到：{(error as Error)?.message ?? '网络或服务异常'}
      </Typography.Text>
      <Button size="small" icon={<ReloadOutlined />} loading={retrying} onClick={onRetry}>
        重试
      </Button>
    </Flex>
  );
}

/** 表格空态：失败给 LoadError + 重试，真的没数据才说"是空的" */
export function TableEmpty({
  isError,
  error,
  onRetry,
  retrying,
  what,
  empty,
}: {
  isError?: boolean;
  error?: unknown;
  onRetry: () => void;
  retrying?: boolean;
  what: string;
  empty: React.ReactNode;
}) {
  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        isError ? <LoadError error={error} onRetry={onRetry} retrying={retrying} what={what} /> : empty
      }
    />
  );
}

/**
 * `/options` 的商品列表被截断时的可见提示。
 * 后端超过 `LIMITS.optionsProducts` 就只回最近这么多条，并置 `productsTruncated`
 * （`src/server/routes/stock.ts`）。这个字段以前**全仓没有任何界面读它**：
 * 于是"找不到那个型号"和"这个型号没建过"在界面上是同一个样子，
 * 人会去新建一个重复型号，撞 `specKey` 唯一约束才知道不对。
 * 没超限时不渲染任何东西，所以平时零视觉影响。
 */
export function OptionsLimitHint({
  truncated,
  total,
  shown,
}: {
  truncated?: boolean;
  total?: number;
  shown?: number;
}) {
  if (!truncated) return null;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 12 }}
      title={`型号档案共 ${total ?? '?'} 个，界面一次只加载最近 ${shown ?? LIMITS.optionsProducts} 个`}
      description="这里没列出某个型号不等于它没建过。请先按名称搜（库位查询 / 单据中心 / 在库机型），确认没有再新建 —— 同一「型号 + CPU + 显卡 + 内存 + 硬盘」只允许一个型号，重复建会被拒绝。"
    />
  );
}

/** KPI 统计卡 */
export function StatCard({
  title,
  value,
  suffix,
  hint,
  accent,
  loading,
}: {
  title: React.ReactNode;
  value: React.ReactNode;
  suffix?: React.ReactNode;
  hint?: React.ReactNode;
  accent?: string;
  loading?: boolean;
}) {
  return (
    <Card className="wms-card" style={{ height: '100%' }} styles={{ body: { padding: 20 } }}>
      <Typography.Text type="secondary" style={{ fontSize: 13 }}>
        {title}
      </Typography.Text>
      {loading ? (
        <Skeleton active paragraph={false} title={{ width: '55%' }} style={{ marginTop: 12 }} />
      ) : (
        <div
          className="wms-num"
          style={{ marginTop: 8, fontSize: 28, fontWeight: 600, lineHeight: 1.3, color: accent, whiteSpace: 'nowrap' }}
        >
          {value}
          {suffix && (
            <Typography.Text type="secondary" style={{ fontSize: 14, marginLeft: 6, fontWeight: 400 }}>
              {suffix}
            </Typography.Text>
          )}
        </div>
      )}
      {hint && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {hint}
        </Typography.Text>
      )}
    </Card>
  );
}
