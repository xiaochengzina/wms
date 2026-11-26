import React from 'react';
import { Card, Skeleton, Tag, Typography } from 'antd';
import { ORDER_STATUS, SERIAL_STATUS } from '@shared/constants';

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

/** 金额：分转元，等宽数字 */
export function Money({ cents }: { cents?: number | null }) {
  if (!cents) return <EmptyCell />;
  return (
    <span className="wms-num" style={{ fontWeight: 500 }}>
      {`¥${(cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
    </span>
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
