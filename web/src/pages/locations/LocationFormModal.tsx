/**
 * 新建 / 编辑库位弹窗。从 Locations.tsx 原样搬出（巨页拆分），表单字段与文案未改。
 *
 * 回填由下面的 `useEffect` 显式同步，**不是**靠 `key` + `initialValues`：那个组合挡不住
 * 外部 `Form.useForm()` 实例的 store（它不随弹窗子树重挂载重置）。本文件头一句话以前写的是
 * "`key` 用「目标 id + 仓库 id」：没有它，连续编辑两个库位时 antd 会复用同一段表单状态" ——
 * 那句判断是错的，2026-11-29 界面自检实测到：新建 TEZL2 之后再去编辑 A-01-01，弹窗回填的还是
 * TEZL2，点保存就把错的编码与容量写进这个库位。`key` 保留（换目标时字段状态确实是新的），
 * 但真正负责回填的是 effect。
 */
import { useEffect } from 'react';
import { Form, Input, InputNumber, Modal, Radio } from 'antd';
import type { LocEditing, LocFormValues } from './types';

export function LocationFormModal({
  editing,
  saving,
  onCancel,
  onSave,
}: {
  editing: LocEditing | null;
  saving: boolean;
  onCancel: () => void;
  onSave: (v: LocFormValues & LocEditing) => void;
}) {
  const [form] = Form.useForm<LocFormValues>();

  // 每次打开（editing 换人）都显式同步一次：见文件头那段，`key` + `initialValues` 挡不住外部实例。
  useEffect(() => {
    form.setFieldsValue({
      code: editing?.code ?? '',
      name: editing?.name ?? '',
      // 编辑时按现有值回填：null 才是"无限制"，别把没设过和设成 0 混成一类
      capacityMode: editing?.capacity == null ? 'unlimited' : 'limited',
      capacity: editing?.capacity ?? 50,
    });
  }, [editing, form]);

  return (
    <Modal
      title={editing?.id ? '编辑库位' : '新建库位'}
      open={!!editing}
      onCancel={onCancel}
      onOk={() => form.submit()}
      okText={editing?.id ? '保存' : '创建'}
      cancelText="取消"
      confirmLoading={saving}
      destroyOnHidden
    >
      <Form<LocFormValues>
        key={`${editing?.id ?? 'new'}-${editing?.warehouseId ?? ''}`}
        form={form}
        layout="vertical"
        style={{ marginTop: 12 }}
        initialValues={{
          code: editing?.code ?? '',
          name: editing?.name ?? '',
          // 编辑时按现有值回填：null 才是"无限制"，别把没设过和设成 0 混成一类
          capacityMode: editing?.capacity == null ? 'unlimited' : 'limited',
          capacity: editing?.capacity ?? 50,
        }}
        onFinish={(v) => editing && onSave({ ...v, warehouseId: editing.warehouseId, id: editing.id })}
      >
        <Form.Item
          name="code"
          label="库位编码"
          rules={[{ required: true, message: '请输入编码' }]}
          extra="建议用 区-架-层，如 A-03-01"
        >
          <Input autoComplete="off" placeholder="A-03-01" onPressEnter={() => form.submit()} />
        </Form.Item>
        <Form.Item name="name" label="库位名称" rules={[{ required: true, message: '请输入名称' }]}>
          <Input autoComplete="off" placeholder="A区 3号架 1层" onPressEnter={() => form.submit()} />
        </Form.Item>
        <Form.Item name="capacityMode" label="库位容量">
          <Radio.Group
            optionType="button"
            buttonStyle="solid"
            options={[
              { value: 'unlimited', label: '无限制' },
              { value: 'limited', label: '指定数量' },
            ]}
          />
        </Form.Item>
        <Form.Item shouldUpdate={(a, b) => a.capacityMode !== b.capacityMode} noStyle>
          {({ getFieldValue }) =>
            getFieldValue('capacityMode') === 'limited' ? (
              <Form.Item
                name="capacity"
                label="最多可放（台）"
                rules={[{ required: true, message: '请输入台数，或改回「无限制」' }]}
                extra="超出这个台数后，入库、移库、撤销归位都不会再把机器放进这个库位；已在架上的不会被赶走，等自然疏散"
              >
                <InputNumber min={1} max={9999} precision={0} style={{ width: '100%' }} addonAfter="台" />
              </Form.Item>
            ) : null
          }
        </Form.Item>
      </Form>
    </Modal>
  );
}
