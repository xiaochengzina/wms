/**
 * 「修改这台机器」抽屉 —— 单据中心里改一台已入库机器的档案。
 *
 * 为什么放在单据中心而不是「库位查询」：动手改配置的场景是"拿着这台机器发现录错了"，
 * 人已经在按 SN 查它的路上；那一页也是唯一同时看得见"这台机器现在是什么配置"和
 * "它经历过什么"的地方。
 *
 * 三条口径由后端 `services/stock/respec.ts` 定，界面只负责把它们说清楚：
 * ① 配置住在**型号档案**上，所以"改这一台" = 换绑，同型号其它机器一台都不受影响；
 * ② 目标配置在系统里不存在时会**新建一份型号档案**（成本 0、不定价）——
 *    所以保存完必须把"挂到已有"还是"新建了一个"说出来，这套系统出过两次型号裂号；
 * ③ 机型 / 品牌 / 屏幕 / 颜色这里**改不了**（不进组合键，改了要么落在共享档案上影响
 *    同型号 N 台，要么无处可落），后端对这四个字段是直接拒收的，界面写明去哪儿改。
 */
import { useMemo, useState } from 'react';
import { Alert, App as AntApp, Button, Descriptions, Drawer, Flex, Form, Input, InputNumber, Typography } from 'antd';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../../api';
import { centsToYuan, SERIAL_STATUS, yuanToCents } from '@shared/constants';
import { SERIAL_EDIT_LABELS } from '@shared/serial-edit';
import { specLine } from '@shared/spec';
import { SpecAutoComplete } from '../../ui/SpecAutoComplete';
import { useIsMobile } from '../../hooks/useIsMobile';
import type { MachineRecord, Options, SerialEditResult } from '../../types';

/** 表单里的值（金额用"元"，提交时才换算成分） */
interface Vals {
  name: string;
  cpu: string;
  gpu: string;
  ram: string;
  disk: string;
  cost: number;
  remark: string;
  reason: string;
}

const SPEC_KEYS = ['name', 'cpu', 'gpu', 'ram', 'disk'] as const;
type SpecKey = (typeof SPEC_KEYS)[number];

const trim = (v: unknown) => String(v ?? '').trim();
/** 空值在履历上要写出来，否则"空"看着像"没这一栏" */
const shown = (v: string) => (trim(v) ? trim(v) : '（空）');

/**
 * 这台机器的当前值 → 表单初值。
 * 备注这里取的是**接口已经剥掉「入库人：」前缀**的那份（`attachHandler` 的口径），
 * 所以只改成本时不会把前缀重新写回去 —— 改动清单为空就不提交，这一点由 diff 保证。
 */
function baseOf(r: MachineRecord): Vals {
  return {
    name: r.product?.name ?? '',
    cpu: r.product?.cpu ?? '',
    gpu: r.product?.gpu ?? '',
    ram: r.product?.ram ?? '',
    disk: r.product?.disk ?? '',
    cost: Number(centsToYuan(r.costCents)),
    remark: r.remark ?? '',
    reason: '',
  };
}

export default function EditMachineDrawer({
  record,
  specs,
  open,
  onClose,
  onSaved,
}: {
  record: MachineRecord | null;
  /** `/options` 的型号 / CPU / 显卡候选（只是候选，仍可自由输入新值） */
  specs?: Options['specs'];
  open: boolean;
  onClose: () => void;
  onSaved: (res: SerialEditResult) => void;
}) {
  const isMobile = useIsMobile();
  return (
    <Drawer
      title={record ? `修改这台机器 · ${record.sn}` : '修改这台机器'}
      open={open}
      onClose={onClose}
      size={isMobile ? '100%' : 560}
      destroyOnHidden
    >
      {/* 只在打开时挂载、并按 SN 重挂：抽屉关掉后表单实例若被复用，
          下一台机器会带着上一台的输入值（这个坑在别的编辑弹窗上踩过） */}
      {open && record && <EditBody record={record} specs={specs} onClose={onClose} onSaved={onSaved} />}
    </Drawer>
  );
}

function EditBody({
  record,
  specs,
  onClose,
  onSaved,
}: {
  record: MachineRecord;
  specs?: Options['specs'];
  onClose: () => void;
  onSaved: (res: SerialEditResult) => void;
}) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<Vals>();
  const base = useMemo(() => baseOf(record), [record]);
  const [draft, setDraft] = useState<Vals>(base);

  const specChanges = useMemo<{ key: SpecKey; label: string; from: string; to: string }[]>(
    () =>
      SPEC_KEYS.filter((k) => trim(draft[k]) !== trim(base[k])).map((k) => ({
        key: k,
        label: SERIAL_EDIT_LABELS[k],
        from: shown(base[k]),
        to: shown(draft[k]),
      })),
    [draft, base],
  );
  const costChanged = Number(draft.cost ?? 0) !== Number(base.cost ?? 0);
  const remarkChanged = trim(draft.remark) !== trim(base.remark);
  const respec = specChanges.length > 0;

  const mut = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { reason: trim(draft.reason) || null };
      for (const c of specChanges) body[c.key] = trim(draft[c.key]) || null;
      if (costChanged) body.costCents = yuanToCents(draft.cost);
      if (remarkChanged) body.remark = trim(draft.remark) || null;
      return api.post<SerialEditResult>(`/stock/serial/${encodeURIComponent(record.sn)}/edit`, body);
    },
    onSuccess: (res) => {
      if (!res.batch) message.info('这几项和现在一样，没有产生改动');
      else {
        message.success(
          `已修改 ${res.changes.length} 项` +
            (res.target
              ? res.target.created
                ? ` · 新建了型号档案 ${res.target.sku}「${res.target.name}」（这份档案的售价与档案成本是空的；库存金额算的是每台机器自己的入库成本，不受它影响）`
                : ` · 已挂到型号 ${res.target.sku}「${res.target.name}」`
              : ''),
        );
      }
      onSaved(res);
      if (res.batch) onClose();
    },
    // 后端的拒绝文案都是带具体字段和现值的（LEGACY 键、型号名为空、组合键没变…），
    // 原样弹出来比界面自己编一句"保存失败"有用
    onError: (e) => message.error((e as ApiError).message),
  });

  const askSave = () => {
    if (!specChanges.length && !costChanged && !remarkChanged) {
      message.warning('没有要保存的改动');
      return;
    }
    form.submit();
  };

  return (
    <Form<Vals>
      form={form}
      layout="vertical"
      initialValues={base}
      onValuesChange={(_, all) => setDraft(all as Vals)}
      onFinish={() => mut.mutate()}
    >
      <Flex vertical gap={12}>
        <Alert
          type="info"
          showIcon
          title="这里改的是这一台，不是整个型号"
          description="型号名 / CPU / 显卡 / 内存 / 硬盘 这五项决定一个型号，改它们等于把这台机器换绑到另一个配置：同型号的其它机器一台都不受影响。目标配置系统里还没有时会自动新建一份型号档案。品牌、机型、屏幕、颜色住在共享的型号档案上，改它们会影响同型号所有机器 —— 而本系统没有型号档案页，这四项只能在 API / 对接里改（要 product:write 权限，而本系统没有型号档案页）。"
        />

        {record.status !== 'IN_STOCK' && (
          <Alert
            type="warning"
            showIcon
            title={`这台机器现在不在库里（${SERIAL_STATUS[record.status]?.label ?? record.status}）`}
            description="只改归属档案，不产生库存流水（它现在本来就不计在库台数）。等它归还入库时会按改后的型号入账。"
          />
        )}

        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            现在的配置
          </Typography.Text>
          <div>
            <b>{shown(base.name)}</b>
            <Typography.Text style={{ marginLeft: 8 }}>{specLine(base) || '（配置为空）'}</Typography.Text>
          </div>
          {(respec || costChanged || remarkChanged) && (
            <Flex vertical gap={2} style={{ marginTop: 6 }}>
              {specChanges.map((c) => (
                <Typography.Text key={c.key} style={{ fontSize: 13 }}>
                  {c.label}：<span style={{ textDecoration: 'line-through' }}>{c.from}</span> → <b>{c.to}</b>
                </Typography.Text>
              ))}
              {respec && (
                <Typography.Text style={{ fontSize: 13 }}>
                  换绑后的配置：<b>{specLine(draft) || '（配置为空）'}</b>
                </Typography.Text>
              )}
              {costChanged && (
                <Typography.Text style={{ fontSize: 13 }}>
                  {SERIAL_EDIT_LABELS.costCents}：¥{centsToYuan(yuanToCents(base.cost))} → <b>¥{centsToYuan(yuanToCents(draft.cost))}</b>
                </Typography.Text>
              )}
              {remarkChanged && (
                <Typography.Text style={{ fontSize: 13 }}>
                  {SERIAL_EDIT_LABELS.remark}：{shown(base.remark)} → <b>{shown(draft.remark)}</b>
                </Typography.Text>
              )}
            </Flex>
          )}
        </div>

        <Form.Item
          name="name"
          label={SERIAL_EDIT_LABELS.name}
          // 型号名是组合键第一槽：留空后端会拒（所有"空名"配置会互相撞键），界面先拦住
          rules={[{ required: true, whitespace: true, message: '型号名不能为空，它是型号的身份证' }]}
        >
          <SpecAutoComplete options={specs?.models} placeholder="如 ThinkBook 14 G4" />
        </Form.Item>

        <Flex gap={12} wrap>
          <Form.Item name="cpu" label={SERIAL_EDIT_LABELS.cpu} style={{ flex: 1, minWidth: 200 }}>
            <SpecAutoComplete options={specs?.cpus} placeholder="如 i7-1360P" />
          </Form.Item>
          <Form.Item name="gpu" label={SERIAL_EDIT_LABELS.gpu} style={{ flex: 1, minWidth: 200 }}>
            <SpecAutoComplete options={specs?.gpus} placeholder="留空表示核显" />
          </Form.Item>
        </Flex>

        <Flex gap={12} wrap>
          <Form.Item name="ram" label={SERIAL_EDIT_LABELS.ram} style={{ flex: 1, minWidth: 160 }}>
            <Input autoComplete="off" maxLength={30} placeholder="如 16G" />
          </Form.Item>
          <Form.Item name="disk" label={SERIAL_EDIT_LABELS.disk} style={{ flex: 1, minWidth: 160 }}>
            <Input autoComplete="off" maxLength={30} placeholder="如 1T" />
          </Form.Item>
        </Flex>

        <Flex gap={12} wrap>
          <Form.Item name="cost" label={SERIAL_EDIT_LABELS.costCents} style={{ flex: 1, minWidth: 160 }}>
            <InputNumber autoComplete="off" min={0} max={999_999} precision={2} style={{ width: '100%' }} prefix="¥" />
          </Form.Item>
          <Form.Item
            name="reason"
            label="改动原因"
            // 后端允许留空，界面要求填：换绑会动在库台数，总得留下一句为什么
            rules={[{ required: true, whitespace: true, message: '请写一句为什么改（会留在履历里）' }]}
            style={{ flex: 2, minWidth: 220 }}
          >
            <Input autoComplete="off" maxLength={200} placeholder="如 实物是 16G，入库时录成 32G" />
          </Form.Item>
        </Flex>

        <Form.Item name="remark" label={SERIAL_EDIT_LABELS.remark}>
          <Input.TextArea autoComplete="off" maxLength={500} rows={2} showCount placeholder="这台机器自己的备注" />
        </Form.Item>

        <Descriptions size="small" column={1} items={[
          {
            key: 'sn',
            label: '序列号',
            // SN 是实物身份，全局唯一 —— 这一格永远是只读的，写出来是为了让人知道"这里改不了"
            children: <span className="wms-num">{record.sn}</span>,
          },
          {
            key: 'where',
            label: '仓库 / 库位',
            children: `${record.warehouse?.name ?? '-'} · ${record.location?.code ?? '未归位'}`,
          },
          { key: 'brand', label: '品牌 / 机型', children: `${record.product?.brand ?? '-'} · ${record.product?.model ?? '-'}` },
        ]} />

        <Flex gap={8} justify="flex-end">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={mut.isPending} onClick={askSave}>
            保存
          </Button>
        </Flex>
      </Flex>
    </Form>
  );
}
