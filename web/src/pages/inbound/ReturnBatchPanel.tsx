/**
 * 连扫收回（批量退货入库）——「客户退货入库」弹窗里的第二个模式。
 *
 * 为什么开这一条：标签是我们**入库时才打印**的，所以收货时扫到自家标签，
 * 意味着这台机器已经在档案里、只是不在库（已售 / 借出 / 维修）。
 * 一台一台走原来的退货弹窗没问题，但客户退回一箱 20 台时要点 20 次 ——
 * 这里让扫码枪连扫一串号，一次生成一张退货入库单。
 *
 * 三条口径和单机那条刻意不同，都是"一批只有一个答案"逼出来的：
 * - **库位留空 = 整批未归位**，不再"沿用每台出去时那一格"（一张单只有一个 locationId，
 *   20 台来自不同格子时没有"那一格"可言）；返回里未归位的台数会直接说出来。
 * - **一行错整批不入**（与批量入库同一条规矩）：界面上先把查不到的、状态不对的摊出来并禁用按钮，
 *   服务端再兜一次。
 * - 价格与经手人留空时**逐台**沿用各自当初的值，不取第一台的填整批。
 */
import { useMemo, useState } from 'react';
import {
  Alert, Button, Form, Input, Select, Space, Table, Tag, Typography, theme,
} from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { api } from '../../api';
import type { ApiError } from '../../api';
import type { ScreenData } from '../../types';
import { useSnResolve } from '../../hooks/useSnResolve';
import { refreshStockViews } from '../../refresh';
import { LoadError, SerialStatusTag } from '../../ui/Bits';

const MONO = { fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace" } as const;

interface BatchResult {
  id: string;
  orderNo: string;
  qty: number;
  unplaced: number;
  location: { code: string; name: string } | null;
}

export function ReturnBatchPanel({
  warehouses,
  locations,
  defaultWarehouseId,
  screenIsError,
  screenError,
  screenRetrying,
  onRetry,
  onClose,
}: {
  warehouses: { id: string; code: string; name: string }[];
  locations: ScreenData['locations'];
  defaultWarehouseId: string | undefined;
  screenIsError: boolean;
  screenError: unknown;
  screenRetrying: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { message } = AntApp.useApp();
  const { token } = theme.useToken();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [form] = Form.useForm<{ warehouseId: string; locationId?: string; handler?: string; remark?: string }>();
  const warehouseId = Form.useWatch('warehouseId', form);
  const resolve = useSnResolve(text, { view: 'return-batch' });
  const [done, setDone] = useState<BatchResult | null>(null);

  const scoped = useMemo(() => locations.filter((l) => l.warehouseId === warehouseId), [locations, warehouseId]);
  /** 只有「已售」能从这里回来（借出/维修各有自己的入口，混用会让单据类型与流水错位） */
  const blocked = useMemo(
    () => resolve.hits.filter((h) => h.status !== 'SOLD'),
    [resolve.hits],
  );

  const submit = useMutation({
    mutationFn: (v: Record<string, unknown>) => api.post<BatchResult>('/inbound/return-batch', v),
    onSuccess: (r) => {
      setDone(r);
      setText('');
      resolve.reset();
      refreshStockViews(qc);
      message.success(`已收回 ${r.qty} 台，单号 ${r.orderNo}`);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const finish = () => {
    if (done) onClose();
  };

  const canSend = resolve.sns.length > 0
    && !resolve.tooMany
    && resolve.rejected.length === 0
    && resolve.misses.length === 0
    && blocked.length === 0
    && !!warehouseId
    && !resolve.pending;

  return (
    <div style={{ marginTop: 12 }}>
      <Typography.Text type="secondary" style={{ fontSize: 13, display: 'block', marginBottom: 6 }}>
        扫码枪对着机器上的标签连扫即可，每扫一下会自动换一行；也可以从 Excel 粘一串号。
      </Typography.Text>
      <Input.TextArea
        autoComplete="off"
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        // 占位符刻意不含换行：走查的 `fill()` 按"台账标签的前 12 个字符"回查输入框，
        // 标签会把空白压掉而占位符里的真实换行压不掉，两边就对不上了（写成一行的文案没这个问题）
        placeholder="每行一个序列号，也可以直接贴扫出来的标签码"
        autoSize={{ minRows: 3, maxRows: 7 }}
        style={MONO}
      />
      <Space size={8} wrap style={{ marginTop: 8 }}>
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          已识别 <b className="wms-num">{resolve.sns.length}</b> 个号
        </Typography.Text>
        {resolve.rejected.length > 0 && (
          <Typography.Text type="danger" style={{ fontSize: 13 }}>
            {resolve.rejected.length} 串取不出序列号（不是自家标签码，也不像一个号）：
            {resolve.rejected.slice(0, 2).join('、')}
          </Typography.Text>
        )}
        {resolve.tooMany && (
          <Typography.Text type="danger" style={{ fontSize: 13 }}>
            一次最多 {resolve.maxResolve} 个号，请分批
          </Typography.Text>
        )}
      </Space>

      {resolve.items.length > 0 && (
        <Table
          size="small"
          style={{ marginTop: 10 }}
          rowKey="sn"
          dataSource={resolve.items}
          pagination={false}
          scroll={{ y: 180 }}
          columns={[
            {
              title: '序列号', dataIndex: 'sn', width: 140,
              render: (v: string) => <span className="wms-num">{v}</span>,
            },
            { title: '型号', dataIndex: ['product', 'name'], ellipsis: true, render: (v: string) => v || '—' },
            {
              title: '状态', dataIndex: 'status', width: 92,
              render: (v: string, r) => (r.found ? <SerialStatusTag status={v} /> : <Tag color="error">查不到</Tag>),
            },
          ]}
        />
      )}
      {blocked.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 10 }}
          message={`${blocked.length} 台不是「已售」状态`}
          description={`借出的请在「待还清单」归还、维修中的请在那里返库：${blocked.slice(0, 3).map((b) => b.sn).join('、')}${blocked.length > 3 ? ' 等' : ''}`}
        />
      )}
      {resolve.misses.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 10 }}
          message={`${resolve.misses.length} 个号不在系统里`}
          description={`新机器请走「采购入库」：${resolve.misses.slice(0, 3).map((m) => m.sn).join('、')}${resolve.misses.length > 3 ? ' 等' : ''}`}
        />
      )}

      <Form
        form={form}
        layout="vertical"
        style={{ marginTop: 12 }}
        initialValues={{ warehouseId: defaultWarehouseId }}
        onFinish={(v) => submit.mutate({ ...v, sns: resolve.sns })}
      >
        <Form.Item name="warehouseId" label="退回哪个仓库" rules={[{ required: true, message: '请选择仓库' }]}>
          <Select
            placeholder="选择仓库"
            onChange={() => form.setFieldValue('locationId', undefined)}
            options={warehouses.map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` }))}
          />
        </Form.Item>
        <Form.Item
          name="locationId"
          label="放到哪个库位（留空 = 这批先未归位）"
          tooltip="一批机器来自不同格子，一张单只能落一格，所以这里不再沿用每台原来那一格。留空的话，收回后请在「库位管理」里上架。"
        >
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder={warehouseId ? '选择库位' : '先选仓库'}
            options={scoped.map((l) => ({ value: l.id, label: `${l.code} ${l.name}` }))}
            notFoundContent={
              screenIsError ? (
                <LoadError error={screenError} onRetry={onRetry} retrying={screenRetrying} what="库位" />
              ) : warehouseId ? (
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', textAlign: 'center' }}>
                  该仓库还没有库位
                </Typography.Text>
              ) : undefined
            }
          />
        </Form.Item>
        <Form.Item name="handler" label="经手人（留空 = 每台沿用当初的入库人）">
          <Input autoComplete="off" maxLength={60} placeholder="谁收的这批机器" />
        </Form.Item>
        <Form.Item name="remark" label="备注">
          <Input autoComplete="off" maxLength={500} placeholder="退货批次、原单据号等" />
        </Form.Item>
      </Form>

      {done ? (
        <Alert
          type="success"
          showIcon
          message={`已收回 ${done.qty} 台，单号 ${done.orderNo}`}
          description={done.unplaced
            ? `其中 ${done.unplaced} 台没有落库位（未归位），请在「库位管理」里上架。`
            : `已全部放到「${done.location?.code} ${done.location?.name}」。`}
          action={(
            <Space direction="vertical">
              <Button size="small" onClick={() => setDone(null)}>再扫一批</Button>
              <Button size="small" type="primary" onClick={finish}>完成</Button>
            </Space>
          )}
        />
      ) : (
        <div style={{ textAlign: 'right', marginTop: 4 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12, marginRight: 10, color: token.colorTextTertiary }}>
            一行错整批不入
          </Typography.Text>
          <Button
            type="primary"
            loading={submit.isPending}
            disabled={!canSend}
            onClick={() => form.submit()}
          >
            收回 {resolve.sns.length} 台
          </Button>
        </div>
      )}
    </div>
  );
}
