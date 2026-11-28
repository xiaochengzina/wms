/**
 * 按序列号移位弹窗。从 Locations.tsx 原样搬出（巨页拆分），核对与筛选逻辑未改。
 *
 * 这一块的内部状态（粘贴文本、目标库位、核对结果）只有它自己用，所以跟着组件一起搬进来；
 * 跨页共享的只有"移完之后刷新库存视图"，那用 `onMoved` 回调交回父组件。
 */
import { useState } from 'react';
import { App as AntApp, Alert, Button, Flex, Input, Modal, Select, Table, Tag, Typography } from 'antd';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../../api';
import type { ScreenLocation, SerialItem } from '../../types';
import { SERIAL_STATUS } from '@shared/constants';
import { specLine } from '@shared/spec';
import { EmptyCell, SerialStatusTag, SnText, TableEmpty } from '../../ui/Bits';
import { useSnResolve, type ResolvedSn } from '../../hooks/useSnResolve';

export function MoveBySnModal({
  open,
  locations,
  warehouseId,
  onClose,
  onMoved,
}: {
  open: boolean;
  locations: ScreenLocation[];
  warehouseId: string | undefined;
  onClose: () => void;
  onMoved: () => void;
}) {
  const { message } = AntApp.useApp();
  const [snText, setSnText] = useState('');
  const [snTarget, setSnTarget] = useState<string>();

  /**
   * 核对这一批序列号：去抖、`LIMITS.serialResolve` 预检、失败可见都在 `useSnResolve` 里，
   * 和出库页共用同一套（原来这里是裸 `useQuery`：每敲一个字符重发整批、超 500 个只收到
   * 一句后端 400、而且全文没有 isError 分支 —— 实测贴 600 个号，弹窗只剩
   * "已识别 600 个号 / 移动 0 台" + 空表格，用户得不到任何原因）。
   */
  const snView = useSnResolve(snText, {
    view: 'locations-move-by-sn',
    enabled: open,
    staleTime: 5_000,
  });
  const { sns: snList, tooMany: snTooMany, query: snResolve } = snView;
  const snRows = snView.items;

  /**
   * 可以移动的：查得到、在库、且现在不在目标库位上；其余都列成问题，让用户先看清再提交。
   * 还要同仓库 —— 目标库位是当前仓库里的，跨仓的机器后端会整批拒绝（跨仓要走「调拨出库」），
   * 原来这里不筛，扫一批混进别仓的机器就只看到一句笼统的失败。
   */
  const snMovable = snRows.filter(
    (r): r is SerialItem & { found: true } =>
      r.found && r.status === 'IN_STOCK' && r.warehouse?.id === warehouseId && (!snTarget || r.location?.id !== snTarget),
  );
  const snProblems = snRows
    .filter((r) => !r.found || r.status !== 'IN_STOCK' || r.warehouse?.id !== warehouseId || (!!snTarget && r.location?.id === snTarget))
    .map((r) =>
      !r.found
        ? `${r.sn}：系统里没有这台机器（是否没走进库流程？）`
        : r.status !== 'IN_STOCK'
          ? `${r.sn}：当前状态「${SERIAL_STATUS[r.status]?.label ?? r.status}」，只有在库机器可以移动`
          : r.warehouse?.id !== warehouseId
            ? `${r.sn}：在「${r.warehouse?.name ?? '其它仓库'}」，不在当前仓库 —— 跨仓请改用「发货出库 · 调拨」`
            : `${r.sn}：已经在目标库位里了`,
    );

  const moveBySn = useMutation({
    mutationFn: (v: { serialIds: string[]; locationId: string }) =>
      api.post<{ moved: number; location: { code: string } }>('/stock/move-location', v),
    onSuccess: (res) => {
      message.success(`已把 ${res.moved} 台移到库位 ${res.location.code}`);
      setSnText('');
      setSnTarget(undefined);
      onClose();
      onMoved();
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const submitSnMove = () => {
    if (!snTarget) {
      message.warning('请选择目标库位');
      return;
    }
    if (!snMovable.length) {
      message.warning('没有可以移动的机器');
      return;
    }
    moveBySn.mutate({ serialIds: snMovable.map((m) => m.id), locationId: snTarget });
  };

  return (
    <Modal
      title="按序列号移位"
      open={open}
      width={760}
      okText={`移动 ${snMovable.length} 台`}
      okButtonProps={{ disabled: !snMovable.length || !snTarget }}
      cancelText="取消"
      confirmLoading={moveBySn.isPending}
      destroyOnHidden
      onCancel={onClose}
      onOk={submitSnMove}
    >
      <Flex vertical gap={14}>
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            序列号（扫码枪连续扫，或粘贴多个）
          </Typography.Text>
          <Input.TextArea
            autoFocus
            rows={3}
            className="wms-sn"
            value={snText}
            onChange={(e) => setSnText(e.target.value)}
            placeholder={'逐台扫码，或粘贴多个序列号（换行 / 空格 / 逗号分隔）'}
            style={{ marginTop: 6, fontSize: 14 }}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已识别 <b className="wms-num">{snView.typedCount}</b> 个号
            {snList.length > 0 && snView.typedCount !== snList.length ? '（核对中…）' : ''}
            {' · 一次最多 '}
            <b className="wms-num">{snView.maxResolve}</b> 个
          </Typography.Text>
        </div>
        <Select
          style={{ width: '100%' }}
          placeholder="选择目标库位（这一批全部移到这里）"
          value={snTarget}
          onChange={setSnTarget}
          showSearch
          optionFilterProp="label"
          options={locations.map((l) => ({ value: l.id, label: `${l.code}　${l.name}（现有 ${l.qty} 台）` }))}
        />
        {snTooMany && (
          <Alert
            type="warning"
            showIcon
            title={`一次最多核对 ${snView.maxResolve} 个序列号，现在是 ${snList.length} 个`}
            description="请分批移动：这一批移完再扫剩下的。"
          />
        )}
        {!snTooMany && snResolve.isError && (
          <Alert
            type="error"
            showIcon
            title="序列号核对失败"
            description={
              <Flex vertical gap={6}>
                <Typography.Text style={{ fontSize: 12 }}>
                  {(snResolve.error as Error)?.message ?? '网络或服务异常'} —— 下面这张表是空的<b>不代表这些机器不存在</b>，请重试。
                </Typography.Text>
                <Button size="small" loading={snResolve.isFetching} onClick={() => snResolve.refetch()}>
                  重试
                </Button>
              </Flex>
            }
          />
        )}
        {snList.length > 0 && (
          <Table<ResolvedSn>
            rowKey="sn"
            size="small"
            loading={snResolve.isFetching}
            dataSource={snRows}
            pagination={false}
            scroll={{ y: 220 }}
            locale={{
              emptyText: (
                <TableEmpty
                  isError={snResolve.isError}
                  error={snResolve.error}
                  onRetry={() => snResolve.refetch()}
                  retrying={snResolve.isFetching}
                  what="这批序列号"
                  empty={
                    snView.pending
                      ? '正在核对…'
                      : '没有核对到任何机器（系统里查不到这些序列号，或它们还没走进库流程）'
                  }
                />
              ),
            }}
            columns={[
              { title: '序列号', dataIndex: 'sn', width: 150, render: (v) => <SnText value={v} /> },
              { title: '型号', width: 200, ellipsis: true, render: (_, r) => (r.found ? r.product?.name ?? <EmptyCell /> : <EmptyCell />) },
              { title: '配置', width: 220, ellipsis: true, render: (_, r) => (r.found ? specLine(r.product) || <EmptyCell /> : <EmptyCell />) },
              {
                title: '当前库位',
                width: 120,
                render: (_, r) => (r.found ? r.location?.code ?? <Tag color="warning">未归位</Tag> : <EmptyCell />),
              },
              {
                title: '状态',
                width: 100,
                align: 'center',
                render: (_, r) => (r.found ? <SerialStatusTag status={r.status} /> : <Tag color="error">不存在</Tag>),
              },
            ]}
          />
        )}
        {snProblems.length > 0 && (
          <Alert
            type="warning"
            showIcon
            title={`${snProblems.length} 台不会被移动`}
            description={
              <Flex vertical gap={2}>
                {snProblems.slice(0, 8).map((line) => (
                  <Typography.Text key={line} style={{ fontSize: 12 }}>
                    {line}
                  </Typography.Text>
                ))}
                {snProblems.length > 8 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    还有 {snProblems.length - 8} 条…
                  </Typography.Text>
                )}
              </Flex>
            }
          />
        )}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          只改库位归属，不影响库存数量，也不需要重新入库；跨仓请走出库里的「调拨」。
        </Typography.Text>
      </Flex>
    </Modal>
  );
}
