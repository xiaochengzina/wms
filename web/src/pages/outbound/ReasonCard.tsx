/**
 * ③ 选择出库原因并确认那张卡（从 `Outbound.tsx` 原样搬出，六段文案与两个必填星号一字未改）。
 *
 * 卡片在桌面上 `position: sticky`（左列比它高得多，跟着滚才不会右下空到底），窄屏不粘。
 */
import { useState } from 'react';
import { Button, Card, Divider, Flex, Radio, Select, Typography, theme } from 'antd';
import { ScanOutlined } from '@ant-design/icons';
import { useIsMobile } from '../../hooks/useIsMobile';
import { Money } from '../../ui/Bits';
import { OUTBOUND_TYPES } from '@shared/constants';
import { TYPE_KEYS, type SnGroup } from './types';

/** 下拉里那条「＋ 新建客户」的 value 前缀（不是真客户 id，提交时换成 partnerName 发给后端） */
const NEW_PREFIX = 'new:';

export default function ReasonCard({
  type,
  onTypeChange,
  needPartner,
  partnerOptions,
  partnerId,
  newPartnerName,
  onNewPartnerName,
  onPartnerChange,
  optionsPending,
  optionsFetching,
  onGoCustomers,
  needTargetWarehouse,
  targetWarehouseId,
  onTargetWarehouseChange,
  targetWarehouseOptions,
  itemCount,
  grouped,
  totalAmountCents,
  ready,
  submitting,
  canWrite,
  onConfirm,
  snsCount,
  tooMany,
}: {
  type: string;
  onTypeChange: (v: string) => void;
  needPartner: boolean;
  partnerOptions: { value: string; label: string }[];
  partnerId: string | undefined;
  /** 已提交的那个"新建客户"名字（下拉框靠它把选中值显示出来，见下面 value 那一段） */
  newPartnerName: string | undefined;
  /** 输入了一个不存在的客户名 → 出库时由服务端顺手建档案（不必先去客户管理点一遍） */
  onNewPartnerName: (name: string | undefined) => void;
  onPartnerChange: (v?: string) => void;
  optionsPending: boolean;
  optionsFetching: boolean;
  onGoCustomers: () => void;
  needTargetWarehouse: boolean;
  targetWarehouseId: string | undefined;
  onTargetWarehouseChange: (v?: string) => void;
  targetWarehouseOptions: { value: string; label: string }[];
  itemCount: number;
  grouped: Map<string, SnGroup>;
  totalAmountCents: number;
  ready: boolean;
  submitting: boolean;
  canWrite: boolean;
  onConfirm: () => void;
  snsCount: number;
  tooMany: boolean;
}) {
  const { token } = theme.useToken();
  const isMobile = useIsMobile();
  /** 正在输入但档案里没有的名字：非空时下拉顶上多一条「＋ 新建客户」 */
  const [typed, setTyped] = useState('');

  return (
    <Card
      className="wms-card"
      title="③ 选择出库原因并确认"
      style={isMobile ? undefined : { position: 'sticky', top: 16 }}
    >
      <Flex vertical gap={14}>
        <Radio.Group value={type} onChange={(e) => onTypeChange(e.target.value)} style={{ width: '100%' }}>
          <Flex vertical gap={6}>
            {TYPE_KEYS.map((key) => {
              const meta = OUTBOUND_TYPES[key];
              const hint = [meta?.description, meta?.requiresReturn ? '公司资产，之后需归还入库' : '']
                .filter(Boolean)
                .join(' · ');
              return (
                <Radio key={key} value={key} style={{ width: '100%', padding: '4px 0' }}>
                  <Flex align="baseline" gap={8} wrap>
                    <Typography.Text strong>{meta?.label ?? key}</Typography.Text>
                    {hint && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {hint}
                      </Typography.Text>
                    )}
                  </Flex>
                </Radio>
              );
            })}
          </Flex>
        </Radio.Group>

        {needPartner && (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              <span style={{ color: token.colorError, marginRight: 4 }}>*</span>客户
            </Typography.Text>
            <Select
              style={{ width: '100%', marginTop: 6 }}
              // 上面那行「*客户」是 Typography.Text 画的，不是 label —— 补 aria-label
              aria-label="出库客户"
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder={partnerOptions.length ? '选择客户' : '暂无客户档案，先去客户管理新建'}
              /**
               * `value` 不能只看 `partnerId`：选了「＋ 新建客户」那一条之后 partnerId 是空的
               * （档案还没建），框里就会回落到「选择客户」—— 人看不出这单要发给谁，
               * 而它其实已经记住了名字（2026-12-22 走查那条流程第一次跑就撞在这）。
               * 已提交的新客户名同样当成选中值；下面的候选也要带上它，
               * 否则 antd 找不到 value 对应的 label，会把原样的 `new:xxx` 显示出来。
               */
              value={partnerId ?? (newPartnerName ? NEW_PREFIX + newPartnerName : undefined)}
              onChange={(v) => {
                const val = String(v ?? '');
                if (val.startsWith(NEW_PREFIX)) {
                  onPartnerChange(undefined);
                  onNewPartnerName(val.slice(NEW_PREFIX.length));
                } else {
                  onPartnerChange(val || undefined);
                  onNewPartnerName(undefined);
                }
              }}
              loading={optionsPending}
              onSearch={(v) => setTyped(v.trim())}
              options={[
                ...(newPartnerName
                  ? [{ value: NEW_PREFIX + newPartnerName, label: `＋ 新建客户「${newPartnerName}」` }]
                  : []),
                // 打出来的名字已经是一个现存客户时不再冒「＋ 新建客户」——
                // 两条一样的人名并列，选哪条都建不出区别，只会让人以为系统要建重名档案
                ...(typed && typed !== newPartnerName && !partnerOptions.some((o) => o.label === typed)
                  ? [{ value: NEW_PREFIX + typed, label: `＋ 新建客户「${typed}」` }]
                  : []),
                ...partnerOptions,
              ]}
              notFoundContent={
                optionsFetching ? (
                  '加载中…'
                ) : (
                  <Flex vertical align="center" gap={4} style={{ padding: '6px 0' }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      还没有客户档案
                    </Typography.Text>
                    <Button size="small" type="link" onClick={onGoCustomers}>
                      去客户管理新建
                    </Button>
                  </Flex>
                )
              }
            />
          </div>
        )}

        {needTargetWarehouse && (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              <span style={{ color: token.colorError, marginRight: 4 }}>*</span>目标仓库
            </Typography.Text>
            <Select
              style={{ width: '100%', marginTop: 6 }}
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="调到哪个仓库"
              value={targetWarehouseId}
              onChange={onTargetWarehouseChange}
              loading={optionsPending}
              options={targetWarehouseOptions}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              调拨会同时记一出一进两条流水，时间相同；机器到目标仓后仍是「在库」
            </Typography.Text>
          </div>
        )}

        {/*
          这里原来是一个「备注（可选）：经手人、快递单号等」输入框，已按他的要求去掉。
          备注改成**跟着机器走**：出库记录上显示的是这台机器档案里原有的备注
          （`history/query.ts` 的 `attachMachineFacts`），而不是发货时临时写的一句。
          要留痕的信息（快递单号等）请写在机器备注里 —— 它本来就该跟着这台机器。
        */}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          出库不再填写备注；记录上的备注沿用这台机器档案里原有的说明。
        </Typography.Text>

        <Divider style={{ margin: '4px 0' }} />

        <Flex justify="space-between" align="baseline">
          <Typography.Text type="secondary">本次出库</Typography.Text>
          <span className="wms-num" style={{ fontSize: 22, fontWeight: 700, color: token.colorPrimary }}>
            {itemCount} 台
          </span>
        </Flex>

        {grouped.size > 0 && (
          <Flex vertical gap={4}>
            {Array.from(grouped.entries()).map(([id, g]) => (
              <Flex key={id} justify="space-between" gap={12}>
                <Typography.Text type="secondary" ellipsis style={{ fontSize: 13, maxWidth: '70%' }}>
                  {g.name}
                </Typography.Text>
                <Typography.Text className="wms-num" style={{ fontSize: 13 }}>
                  {g.sns.length} 台
                </Typography.Text>
              </Flex>
            ))}
            {type === 'SALE' && (
              <Flex justify="space-between" align="baseline" style={{ marginTop: 4 }}>
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  预计出库金额
                </Typography.Text>
                <Money cents={totalAmountCents} />
              </Flex>
            )}
          </Flex>
        )}

        <Button
          type="primary"
          size="large"
          block
          icon={<ScanOutlined />}
          loading={submitting}
          disabled={!ready || !canWrite}
          onClick={onConfirm}
          style={{ height: 48, fontSize: 16 }}
        >
          确认出库
        </Button>

        {!canWrite ? (
          <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
            当前角色没有出库操作权限
          </Typography.Text>
        ) : (
          !ready &&
          snsCount > 0 &&
          !tooMany && (
            <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
              所有机器都存在、都在库、且同属一个仓库时才能出库
            </Typography.Text>
          )
        )}
      </Flex>
    </Card>
  );
}
