/**
 * 客户退货入库弹窗。从 Inbound.tsx 原样搬出（巨页拆分），文案与字段一字未改。
 *
 * `form` 仍由外面传进来（现在住在 `useInboundState` 的 `retForm`）：退货成功时要在
 * mutation 的 onSuccess 里 resetFields，而相机扫码也要按落点写这张表单的 `sn` ——
 * 把 Form 实例搬进弹窗就得反过来暴露一个"重置/写入"句柄，那是为了搬家而新增的机制。
 */
import { useMemo, useState } from 'react';
import {
  Alert, Button, Form, Input, InputNumber, Modal, Segmented, Select, Tooltip, Typography, theme,
} from 'antd';
import type { FormInstance } from 'antd';
import { CameraOutlined } from '@ant-design/icons';
import type { ScreenData } from '../../types';
import { LoadError } from '../../ui/Bits';
import { unwrapScan } from '@shared/label-payload';
import { ReturnBatchPanel } from './ReturnBatchPanel';

const MONO = { fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace" } as const;

export function ReturnModal({
  form,
  open,
  pending,
  warehouses,
  locations,
  defaultWarehouseId,
  screenIsError,
  screenError,
  screenRetrying,
  onClose,
  onSubmit,
  onRetry,
  onScan,
}: {
  form: FormInstance;
  open: boolean;
  pending: boolean;
  warehouses: { id: string; code: string; name: string }[];
  locations: ScreenData['locations'];
  defaultWarehouseId: string | undefined;
  screenIsError: boolean;
  screenError: unknown;
  screenRetrying: boolean;
  onClose: () => void;
  onSubmit: (v: Record<string, unknown>) => void;
  onRetry: () => void;
  onScan: () => void;
}) {
  const { token } = theme.useToken();
  /**
   * 两种收回方式共用这一个弹窗（入口不新增，`Inbound.tsx` 也已经顶在 400 行软上限上）：
   * 一台一台退是「单台」，客户退回一整箱就切到「连扫收回」。
   */
  const [mode, setMode] = useState<'one' | 'batch'>('one');
  const retWarehouseId = Form.useWatch('warehouseId', form);
  const retLocations = useMemo(
    () => locations.filter((l) => l.warehouseId === retWarehouseId),
    [locations, retWarehouseId],
  );

  return (
    <Modal
      title="客户退货入库"
      open={open}
      onCancel={onClose}
      onOk={() => form.submit()}
      okText="确认退货入库"
      confirmLoading={pending}
      destroyOnHidden
      // 连扫那半边自带提交按钮（它要按"能不能发"禁用），所以这一模式里不要弹窗底的按钮
      footer={mode === 'batch' ? null : undefined}
      width={mode === 'batch' ? 620 : 520}
    >
      <Segmented
        block
        value={mode}
        onChange={(v) => setMode(v as 'one' | 'batch')}
        options={[
          { value: 'one', label: '单台' },
          { value: 'batch', label: '连扫收回' },
        ]}
        style={{ marginTop: 12 }}
      />
      {mode === 'batch' ? (
        <ReturnBatchPanel
          warehouses={warehouses}
          locations={locations}
          defaultWarehouseId={defaultWarehouseId}
          screenIsError={screenIsError}
          screenError={screenError}
          screenRetrying={screenRetrying}
          onRetry={onRetry}
          onClose={onClose}
        />
      ) : (
        <>
      <Alert
        type="info"
        showIcon
        style={{ margin: '12px 0 16px' }}
        title="只收「已售出」的机器"
        description={
          <>
            扫码枪扫一下、点输入框右侧的相机，或手填序列号即可。借出的机器请在「待还清单」归还，送修的请在「待还清单」返库。
            <br />
            <b>如果这台机器的配置已经变了（换过内存、硬盘、显卡等），不要走这里</b>
            —— 退货入库沿用机器原来挂的型号，改了配置也不会新建型号，请改走「收货入库」按新配置入。
            <br />
            经手人和备注留空时，自动沿用这台机器当初的值；要改成别的，直接填上即可。
          </>
        }
      />
      <Form form={form} layout="vertical" onFinish={onSubmit} initialValues={{ warehouseId: defaultWarehouseId }}>
        <Form.Item name="sn" label="序列号" normalize={(v: string) => unwrapScan(v)} rules={[{ required: true, message: '请扫描或输入序列号' }]}>
          <Input autoComplete="off"
            // 同主表单那条：带 suffix 后 wrapper 会被按钮撑高，锁回 controlHeight
            style={{ ...MONO, height: token.controlHeight }}
            placeholder="扫码枪扫一下，或手工输入，也可相机扫码"
            autoFocus
            allowClear
            suffix={
              <Tooltip title="相机扫码">
                <Button
                  type="text"
                  size="small"
                  aria-label="相机扫码（退货入库）"
                  icon={<CameraOutlined />}
                  style={{ width: 28, height: 28, padding: 0 }}
                  onClick={onScan}
                />
              </Tooltip>
            }
          />
        </Form.Item>
        <Form.Item name="warehouseId" label="退回哪个仓库" rules={[{ required: true, message: '请选择仓库' }]}>
          <Select
            placeholder="选择仓库"
            onChange={() => form.setFieldValue('locationId', undefined)}
            options={warehouses.map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` }))}
          />
        </Form.Item>
        <Form.Item name="locationId" label="放到哪个库位（留空 = 放回它原来那一格）">
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder={retWarehouseId ? '选择库位' : '先选仓库'}
            options={retLocations.map((l) => ({ value: l.id, label: `${l.code} ${l.name}` }))}
            // 同③卡：大屏数据没取到时不能说"没有库位"
            notFoundContent={
              screenIsError ? (
                <LoadError error={screenError} onRetry={onRetry} retrying={screenRetrying} what="库位" />
              ) : retWarehouseId ? (
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', textAlign: 'center' }}>
                  该仓库还没有库位
                </Typography.Text>
              ) : undefined
            }
          />
        </Form.Item>
        <Form.Item name="priceYuan" label="退回价格（元，可选）">
          <InputNumber style={{ width: '100%' }} min={0} precision={2} placeholder="留空沿用这台机器当初的入库成本" />
        </Form.Item>
        <Form.Item name="handler" label="经手人">
          <Input autoComplete="off" maxLength={60} placeholder="谁收的这台机器" />
        </Form.Item>
        <Form.Item name="remark" label="备注">
          <Input autoComplete="off" maxLength={500} placeholder="退货原因、原单据号等" />
        </Form.Item>
      </Form>
        </>
      )}
    </Modal>
  );
}
