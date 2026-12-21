/**
 * 新建盘点弹窗。
 *
 * 除了仓库 / 库位 / 备注，这里还能填**专项条件**（机型 / CPU / 显卡 / 内存 / 硬盘）。
 * 专项的命中数与库位分布是建单前就预览的（`/stocktakes/match-preview`）——
 * 不然点完"开始盘点"打开抽屉才发现这批机器散在 18 个架子上，人已经站在仓库里了。
 *
 * `createForm` 由状态层持有：建单成功后要 `resetFields()` 并立刻打开新建那张单的详情，
 * 把 Form 实例搬进弹窗就得反过来暴露句柄，那是为了搬家新增的机制。
 */
import { Alert, Divider, Form, Input, Modal, Select, Space, Tag, Typography } from 'antd';
import { SpecAutoComplete } from '../../ui/SpecAutoComplete';
import type { CreateValues } from './types';
import type { StocktakeState } from './useStocktakeState';

export default function CreateStocktakeModal({ s }: { s: StocktakeState }) {
  const p = s.matchPreview;
  // 按**预览那一版**的条件算，不按正在输入的框算：防抖窗口里两者不同，
  // 于是会出现「专项条件命中 9 台」而 9 其实是还没筛时的台数（走查抓到，界面说 9、接口给 3）
  const hasFilter = Object.values(s.previewFilter ?? {}).some((v) => String(v ?? '').trim());

  return (
    <Modal
      title="新建盘点"
      open={s.createOpen}
      onCancel={s.closeCreate}
      onOk={s.okCreate}
      okText="开始盘点"
      okButtonProps={{ loading: s.createPending, disabled: !!p && p.qty === 0 }}
      width={560}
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

        <Divider plain style={{ margin: '4px 0 12px' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            专项盘点（可留空）
          </Typography.Text>
        </Divider>
        {/* 条件写在 name={['filter','model']} 上：后端收的是一个 filter 对象，
            摊平成五个顶层字段的话，"model 留空"和"没这个字段"就分不开了 */}
        <Space.Compact block>
          <Form.Item name={['filter', 'model']} label="机型" style={{ flex: 1, marginRight: 8 }}>
            <SpecAutoComplete id="filter_model" options={s.specOptions?.models} placeholder="如 R9000P" />
          </Form.Item>
          <Form.Item name={['filter', 'cpu']} label="CPU" style={{ flex: 1, marginRight: 8 }}>
            <SpecAutoComplete id="filter_cpu" options={s.specOptions?.cpus} placeholder="如 i7-1365U" />
          </Form.Item>
          <Form.Item name={['filter', 'gpu']} label="显卡" style={{ flex: 1 }}>
            <SpecAutoComplete id="filter_gpu" options={s.specOptions?.gpus} placeholder="如 4060" />
          </Form.Item>
        </Space.Compact>
        <Space.Compact block>
          <Form.Item name={['filter', 'ram']} label="内存" style={{ flex: 1, marginRight: 8 }}>
            <Input autoComplete="off" placeholder="如 32G" />
          </Form.Item>
          <Form.Item name={['filter', 'disk']} label="硬盘" style={{ flex: 1 }}>
            <Input autoComplete="off" placeholder="如 1T" />
          </Form.Item>
        </Space.Compact>

        {/* 命中预览。取数失败/正在算都要说出来——静默空着会让人以为"这批没有机器"，
            而事实可能是接口挂了（这仓库为这类"空态说谎"改过好几处） */}
        {s.pickedWarehouseId && (
          <div style={{ marginBottom: 12 }}>
            {s.matchPreviewLoading && !p ? (
              <Typography.Text type="secondary">正在统计这批机器…</Typography.Text>
            ) : s.matchPreviewError ? (
              <Alert type="warning" showIcon message={`命中数没取到：${s.matchPreviewError}`} />
            ) : p ? (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {hasFilter ? '专项条件命中' : '本次范围'} <b className="wms-num">{p.qty}</b> 台 · 分布在{' '}
                  <b className="wms-num">{p.locationCount}</b> 个库位
                  {p.unassigned > 0 && <> · 另有未归位 <b className="wms-num">{p.unassigned}</b> 台</>}
                </Typography.Text>
                {p.locations.length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    {p.locations.slice(0, 12).map((l) => (
                      <Tag key={l.id} style={{ marginBottom: 4 }}>
                        {l.code} <span className="wms-num">{l.qty}</span>
                      </Tag>
                    ))}
                    {p.locations.length > 12 && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        …另 {p.locations.length - 12} 个库位
                      </Typography.Text>
                    )}
                  </div>
                )}
                {p.qty === 0 && (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginTop: 8 }}
                    message={hasFilter ? '这个条件下没有在库机器，先确认机型/CPU/显卡的写法（模糊匹配，不必填全）' : '这个仓库当前没有在库机器'}
                  />
                )}
              </>
            ) : null}
          </div>
        )}

        <Form.Item
          name="remark"
          label="备注"
          rules={[{ max: 200, message: '备注不能超过 200 字' }]}
        >
          <Input autoComplete="off" placeholder="可选，如：月度盘点 / 抽盘 / 只盘 R9000P" onPressEnter={s.okCreate} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
