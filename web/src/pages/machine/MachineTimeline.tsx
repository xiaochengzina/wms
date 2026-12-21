/**
 * 单据中心的履历时间线（从 `Machine.tsx` 按可见块切出来）。
 *
 * 拆的理由很具体：这一页要新带一种事件（档案变更），连同排序与渲染再加 100 多行，
 * 而 `Machine.tsx` 剩下的是"查哪台机器 + 那张档案卡 + 两个动作"。
 *
 * 三种事件合成一条线，但口径不一样：
 * - `ledger`：流水（唯一真相），回答"台数为什么变"
 * - `move`：`LocationMove`，不是库存变动，所以不在流水里
 * - `edit`：`SerialEdit`，回答"配置以前是什么" —— 换绑的两腿流水在账上是两笔真事，
 *   但这一页问的是"这台机器经历了什么"，一次提交记一条才读得懂，所以**把 RESPEC 两腿
 *   折进这条变更里**（批次号就是那两腿的 bizNo，想回到账上按号去「出入库记录」查）。
 */
import { Button, Flex, Space, Timeline, Typography } from 'antd';
import { fmtDate, fmtDateTime } from '../../api';
import { SERIAL_STATUS } from '@shared/constants';
import { BIZ_TYPE_LABELS } from '@shared/ledger-biz';
import { RESPEC_LEG_BIZ_TYPES } from '@shared/serial-edit';
import type { MachineRecord } from '../../types';

interface EventBase {
  at: string;
  /** 这笔记进流水的真实时刻（撤销腿的 `at` 是被撤销那一笔的时间，靠它才排得对） */
  recordedAt: string;
  label: string;
  /** 仓库（库位移动用批次里的仓库快照编码，不给仓库名） */
  where: string;
  /** 库位编码 + 名称，入库/出库/搬架时的那一格 */
  place?: string | null;
  who: string;
  bizNo: string | null;
  partner?: string | null;
  refNo?: string | null;
  dueDate?: string | null;
  /** 当时挂的型号与现在不同才显示 */
  product?: string | null;
  remark: string | null;
}

/** 排序与提示阶段补上 `late`（见下面"记账时间和实际操作差一分钟以上"那段） */
export type MachineEvent =
  | (EventBase & { kind: 'ledger' | 'move'; late?: boolean })
  | (EventBase & {
      kind: 'edit';
      late?: boolean;
      /** 这批改了什么（字段中文名 + 改前 → 改后） */
      changes: { label: string; from: string; to: string }[];
      /** 改之前这台机器是什么状态：不在库的那批本来就不写流水，得说清 */
      serialStatus: string | null;
    });

// 换绑带出来的两条腿：折进「修改档案」那条事件里，不在时间线上重复占两格。
// 清单与走查判据共用 `shared/serial-edit.ts` 那一份（两边各抄一份就会一边折一边不折）
const RESPEC_LEGS: string[] = [...RESPEC_LEG_BIZ_TYPES];

export function buildEvents(r: MachineRecord | null | undefined): MachineEvent[] {
  if (!r) return [];
  const ledgers: MachineEvent[] = (r.timeline ?? [])
    .filter((l) => !RESPEC_LEGS.includes(l.bizType))
    .map((l) => ({
      kind: 'ledger',
      at: l.at,
      recordedAt: l.recordedAt ?? l.at,
      // 翻不出中文名时原样显示并标出来，别让人对着一串英文猜（也比静默显示空白诚实）
      label: BIZ_TYPE_LABELS[l.bizType as keyof typeof BIZ_TYPE_LABELS] ?? `未登记的流水类型 ${l.bizType}`,
      bizNo: l.bizNo,
      where: l.warehouse,
      // 三种情况要分得开：有库位、库位后来被删了、当时就没归位 —— 混显示会把历史读成"机器乱放"
      place: l.location
        ? `${l.location}${l.locationName ? ` ${l.locationName}` : ''}`
        : l.locationGone
          ? '库位已删除'
          : null,
      who: l.operator,
      partner: l.partner,
      refNo: l.refNo,
      dueDate: l.dueDate,
      // 型号只在和现在不一样时才显示 —— 一样就是重复档案卡的信息，不一样才是"这台机器被改挂过"
      product: l.product && l.product !== r.product?.name ? `当时型号：${l.product}` : null,
      // 流水的 remark 常常就是事件名本身（"送修"、"采购入库"），重复一遍只是噪音
      remark: l.remark && l.remark !== BIZ_TYPE_LABELS[l.bizType as keyof typeof BIZ_TYPE_LABELS] ? l.remark : null,
    }));
  const moves: MachineEvent[] = (r.moves ?? []).map((m) => ({
    kind: 'move',
    at: m.at,
    recordedAt: m.at,
    label: '库位移动',
    // 批次是个 UUID，摆在时间线上没人读；要追溯这次移动去「库位移动记录」那页
    bizNo: null,
    where: '',
    place: `${m.fromCode || '未归位'} → ${m.toCode}`,
    who: m.operatorName,
    remark: null,
  }));
  const edits: MachineEvent[] = (r.edits ?? []).map((e) => ({
    kind: 'edit',
    at: e.at,
    recordedAt: e.at,
    // 一批 = 一次提交。"退回上一次"本身也是一次提交，所以它的名字跟着原因走，
    // 不靠猜批次号长短（`undoSerialEdit` 写的原因固定以「撤销 」开头）
    label: (e.reason ?? '').startsWith('撤销') ? '退回这次修改' : '修改档案',
    bizNo: e.batch,
    where: '',
    who: e.operator ?? '未知',
    remark: e.reason,
    changes: (e.items ?? []).map((i) => ({ label: i.label, from: i.from, to: i.to })),
    serialStatus: e.serialStatus,
  }));
  // 倒序按"记账时间"排；两条记账时间相同（撤销腿就是被撤销那一笔的时刻）时，
  // 再按真正写入的那一秒排 —— 没有这一层，撤销和它冲销的那笔谁在上完全是碰运气。
  return [...ledgers, ...moves, ...edits]
    .sort((a, b) => {
      const byAt = new Date(b.at).getTime() - new Date(a.at).getTime();
      if (byAt !== 0) return byAt;
      return new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime();
    })
    // 记账时间与真正写入的那一刻不一致时才提示（正常当天作业两者同一毫秒落下，不显示）：
    // 撤销腿记的是被冲那一笔的时间、补录单记的是业务日期 —— 这两种情况下光看 `at`
    // 会以为"撤销发生在出库之前"，必须把真实时刻写出来才解释得通谁在上
    .map((e) => ({ ...e, late: Math.abs(new Date(e.recordedAt).getTime() - new Date(e.at).getTime()) > 1000 }));
}

export function MachineTimeline({
  events,
  canAdjust,
  onUndo,
  undoingBatch,
}: {
  events: MachineEvent[];
  canAdjust: boolean;
  onUndo: (batch: string) => void;
  undoingBatch: string | null;
}) {
  return (
    <Timeline
      items={events.map((e) => ({
        color: e.kind === 'edit' ? 'orange' : e.kind === 'move' ? 'gray' : e.label.includes('撤销') ? 'red' : 'blue',
        children: (
          <Flex vertical gap={2}>
            <Space wrap size={6}>
              <b>{e.label}</b>
              <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12 }}>
                {fmtDateTime(e.at)}
                {/* 撤销腿记的是被撤销那一笔的时间，不写这句就看不出它为什么排在上面 */}
                {e.late ? ` · 实际操作 ${fmtDateTime(e.recordedAt).slice(5)}` : ''}
              </Typography.Text>
            </Space>

            {e.kind === 'edit' && (
              <>
                {/* 用户要的就是这一行：改之前的配置得看得见，不然"改过"等于没记录 */}
                <Flex vertical gap={0}>
                  {e.changes.map((c) => (
                    <Typography.Text key={c.label} style={{ fontSize: 13 }}>
                      {c.label}：<span style={{ textDecoration: 'line-through' }}>{c.from}</span> → <b>{c.to}</b>
                    </Typography.Text>
                  ))}
                </Flex>
                {e.serialStatus && e.serialStatus !== 'IN_STOCK' && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    当时是「{SERIAL_STATUS[e.serialStatus]?.label ?? e.serialStatus}」，不计在库台数，所以没有配库存流水
                  </Typography.Text>
                )}
              </>
            )}

            {/* 位置单独一行：这一页问得最多的就是"当时放在哪一格" */}
            {e.kind !== 'edit' && (
              <Typography.Text style={{ fontSize: 12 }}>
                {e.kind === 'move' ? (
                  <span className="wms-num">{e.place}</span>
                ) : (
                  <>
                    {e.where}
                    {e.place ? (
                      <>
                        {' · '}
                        <span className="wms-num">{e.place}</span>
                      </>
                    ) : (
                      <> · <Typography.Text type="secondary">未归位</Typography.Text></>
                    )}
                  </>
                )}
              </Typography.Text>
            )}

            {(e.partner || e.dueDate || e.refNo || e.product) && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {e.partner ? <>经 <b style={{ fontWeight: 500 }}>{e.partner}</b></> : null}
                {e.dueDate ? `${e.partner ? ' · ' : ''}应还 ${fmtDate(e.dueDate)}` : ''}
                {e.refNo ? `${e.partner || e.dueDate ? ' · ' : ''}原始单号 ${e.refNo}` : ''}
                {e.product ? `${e.partner || e.dueDate || e.refNo ? ' · ' : ''}${e.product}` : ''}
              </Typography.Text>
            )}

            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {e.who && e.who !== '-' ? `${e.who} 操作` : ''}
              {e.bizNo ? (
                <>
                  {' · '}
                  {e.kind === 'edit' ? '批次 ' : '单据 '}
                  <Typography.Text copyable={{ text: e.bizNo }} style={{ fontSize: 12 }}>
                    {e.bizNo}
                  </Typography.Text>
                </>
              ) : null}
            </Typography.Text>

            {e.kind === 'edit' ? (
              e.remark && <Typography.Text type="secondary" style={{ fontSize: 12 }}>原因：{e.remark}</Typography.Text>
            ) : (
              e.remark && <Typography.Text style={{ fontSize: 12 }}>备注：{e.remark}</Typography.Text>
            )}

            {e.kind === 'edit' && canAdjust && (
              <div>
                <Button size="small" loading={undoingBatch === e.bizNo} onClick={() => onUndo(e.bizNo ?? '')}>
                  退回这次之前
                </Button>
              </div>
            )}
          </Flex>
        ),
      }))}
    />
  );
}
