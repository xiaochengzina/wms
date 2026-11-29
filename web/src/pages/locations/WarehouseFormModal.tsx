/**
 * 新建 / 编辑仓库弹窗。从 Locations.tsx 原样搬出（巨页拆分），字段与文案未改。
 *
 * 回填由下面的 `useEffect` 显式同步 —— 与 `LocationFormModal` 同一个原因：
 * 外部 `Form.useForm()` 实例的 store 不随弹窗子树重挂载重置，`key` + `initialValues` 挡不住。
 */
import { useEffect } from 'react';
import { Form, Input, Modal } from 'antd';
import type { WhEditing, WhFormValues } from './types';

export function WarehouseFormModal({
  editing,
  saving,
  onCancel,
  onSave,
}: {
  editing: WhEditing | null;
  saving: boolean;
  onCancel: () => void;
  onSave: (v: WhFormValues & { id?: string }) => void;
}) {
  const [form] = Form.useForm<WhFormValues>();

  // 每次打开（editing 换人）都显式同步一次，否则编辑 B 仓库时表单里还是 A 的编码与名称
  useEffect(() => {
    form.setFieldsValue({
      code: editing?.code ?? '',
      name: editing?.name ?? '',
      address: editing?.address ?? '',
      manager: editing?.manager ?? '',
    });
  }, [editing, form]);

  return (
    <Modal
      title={editing?.id ? '编辑仓库' : '新建仓库'}
      open={!!editing}
      onCancel={onCancel}
      onOk={() => form.submit()}
      okText={editing?.id ? '保存' : '创建'}
      cancelText="取消"
      confirmLoading={saving}
      destroyOnHidden
    >
      <Form<WhFormValues>
        key={`${editing?.id ?? 'new'}`}
        form={form}
        layout="vertical"
        style={{ marginTop: 12 }}
        initialValues={{
          code: editing?.code ?? '',
          name: editing?.name ?? '',
          address: editing?.address ?? '',
          manager: editing?.manager ?? '',
        }}
        onFinish={(v) => editing && onSave({ ...v, id: editing.id })}
      >
        <Form.Item name="code" label="仓库编码" rules={[{ required: true, message: '请输入编码' }]} extra="如 WH-01，全站唯一">
          <Input autoComplete="off" placeholder="WH-01" onPressEnter={() => form.submit()} />
        </Form.Item>
        <Form.Item name="name" label="仓库名称" rules={[{ required: true, message: '请输入名称' }]}>
          <Input autoComplete="off" placeholder="中心仓" onPressEnter={() => form.submit()} />
        </Form.Item>
        <Form.Item name="address" label="地址">
          <Input autoComplete="off" placeholder="选填，如 高新区天府二街 88 号" />
        </Form.Item>
        <Form.Item name="manager" label="负责人">
          <Input autoComplete="off" placeholder="选填" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
