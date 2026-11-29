/**
 * 新建盘点弹窗（从 `Stocktake.tsx` 原样搬出，字段、校验、文案一字未改）。
 *
 * `createForm` 由状态层持有：建单成功后要 `resetFields()` 并立刻打开新建那张单的详情，
 * 把 Form 实例搬进弹窗就得反过来暴露句柄，那是为了搬家新增的机制。
 */
import { Form, Input, Modal, Select } from 'antd';
import type { CreateValues } from './types';
import type { StocktakeState } from './useStocktakeState';

export default function CreateStocktakeModal({ s }: { s: StocktakeState }) {
  return (
    <Modal
      title="新建盘点"
      open={s.createOpen}
      onCancel={s.closeCreate}
      onOk={s.okCreate}
      okText="开始盘点"
      okButtonProps={{ loading: s.createPending }}
      destroyOnHidden
    >
      <Form<CreateValues>
        form={s.createForm}
        layout="vertical"
        style={{ marginTop: 12 }}
        onFinish={s.submitCreate}
      >
        <Form.Item name="warehouseId" label="仓库" rules={[{ required: true, message: '请选择仓库' }]}>
          <Select
            placeholder="选择仓库"
            showSearch
            optionFilterProp="label"
            options={s.warehouseOptions}
            onChange={() => s.createForm.setFieldValue('locationId', undefined)}
          />
        </Form.Item>
        <Form.Item name="locationId" label="库位" extra="不选就是整仓盘点">
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            disabled={!s.pickedWarehouseId}
            placeholder={s.pickedWarehouseId ? '选择库位（可留空）' : '请先选择仓库'}
            options={s.locationOptions}
          />
        </Form.Item>
        <Form.Item
          name="remark"
          label="备注"
          rules={[{ max: 200, message: '备注不能超过 200 字' }]}
        >
          <Input autoComplete="off" placeholder="可选，如：月度盘点 / 抽盘" onPressEnter={s.okCreate} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
