/**
 * 在库机型页的筛选卡：仓库范围 + 细分维度 + 排序方向 + 型号/CPU/显卡初步筛选。
 *
 * 从 `ModelStats.tsx` 原样搬出（文案、栅格、占位符一字未改），只是把"读页面 state"
 * 改成"从 props 接"—— 这一整块是纯展示（没有 query、没有 mutation、没有自己的 useState），
 * 而统计页剩下的部分是取数、表格与导出。同 `pages/inbound/InboundPanels.tsx` 的拆法。
 */
import { Button, Card, Col, Flex, Row, Segmented, Select, Switch, theme, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import type { Options } from '../../types';
import { OptionsLimitHint, SpecsTruncatedHint } from '../../ui/Bits';
import { SpecAutoComplete } from '../../ui/SpecAutoComplete';

export interface ModelStatsValue {
  /** '' = 全部仓库（用空串而不是 undefined：调用方靠"键有没有出现"判断改动，
   *  Select 清空给的是 undefined，拿它当值就分不清"没改"还是"改成全部"） */
  warehouseId: string;
  /** 初步筛选三个框的**当前输入值**；是否已经发给服务端由调用方的防抖决定 */
  model: string;
  cpu: string;
  gpu: string;
  byRam: boolean;
  byDisk: boolean;
  sort: 'asc' | 'desc';
}

const SPEC_FIELDS = [
  { key: 'model', label: '型号', ph: '如 ThinkPad X1 Carbon', pick: (s?: Options['specs']) => s?.models },
  { key: 'cpu', label: 'CPU', ph: '如 i7-1365U', pick: (s?: Options['specs']) => s?.cpus },
  { key: 'gpu', label: '显卡', ph: '如 RTX 4050 / 核显', pick: (s?: Options['specs']) => s?.gpus },
] as const;

export function FilterCard({
  options,
  optionsLoading,
  value,
  onChange,
}: {
  options?: Options;
  optionsLoading: boolean;
  value: ModelStatsValue;
  /** 调用方负责"任何条件改动都回到第一页" */
  onChange: (next: Partial<ModelStatsValue>) => void;
}) {
  const { token } = theme.useToken();
  const specs = options?.specs;
  const whOptions = (options?.warehouses ?? []).map((w) => ({ value: w.id, label: w.name }));
  const specActive = !!(value.model || value.cpu || value.gpu);
  const labelStyle = { fontSize: 13, whiteSpace: 'nowrap', color: token.colorTextSecondary } as const;

  return (
    <Card className="wms-card" style={{ marginTop: 16 }} styles={{ body: { padding: 20 } }}>
      {/* /options 的商品列表超过 LIMITS.optionsProducts 会被截断（后端置 productsTruncated）。
          这一页正是"看看到底有哪些型号"的地方，缺项最容易被误读成"这个型号没建过"，
          所以提示放在这里（以及入库页）。以前这个字段全仓没有任何界面读。 */}
      <OptionsLimitHint
        truncated={options?.productsTruncated}
        total={options?.productsTotal}
        shown={options?.products.length}
      />
      <Row gutter={[24, 16]} align="middle">
        <Col xs={24} md={12} lg={8}>
          <Flex align="center" gap={10}>
            {/* 用 label + htmlFor 而不是裸 Text：Select/AutoComplete 的输入框没有 placeholder
                属性（v6 的占位符是单独一层 div），读屏软件拿不到名字，只能靠关联的 label */}
            <label htmlFor="ms-warehouse" style={labelStyle}>
              仓库
            </label>
            <Select
              allowClear
              showSearch
              id="ms-warehouse"
              optionFilterProp="label"
              placeholder="全部仓库"
              style={{ flex: 1, minWidth: 140 }}
              value={value.warehouseId || undefined}
              loading={optionsLoading}
              options={whOptions}
              onChange={(v: string | undefined) => onChange({ warehouseId: v ?? '' })}
            />
          </Flex>
        </Col>
        <Col xs={24} md={12} lg={9}>
          <Flex align="center" gap={16} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
              细分维度
            </Typography.Text>
            <Flex align="center" gap={6}>
              <Switch size="small" checked={value.byRam} onChange={(v) => onChange({ byRam: v })} />
              <Typography.Text style={{ fontSize: 13 }}>按内存</Typography.Text>
            </Flex>
            <Flex align="center" gap={6}>
              <Switch size="small" checked={value.byDisk} onChange={(v) => onChange({ byDisk: v })} />
              <Typography.Text style={{ fontSize: 13 }}>按硬盘</Typography.Text>
            </Flex>
          </Flex>
        </Col>
        <Col xs={24} lg={7}>
          <Flex align="center" gap={10}>
            <Typography.Text type="secondary" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
              数量排序
            </Typography.Text>
            <Segmented
              value={value.sort}
              onChange={(v) => onChange({ sort: v as 'asc' | 'desc' })}
              options={[
                // 这里的「正序/倒序」按仓库的使用习惯定：**正序 = 数量由多到少**（默认，
                // 也就是统计报表的正常看法），倒序 = 由少到多。
                // 值本身是服务端排序方向：desc / asc，别把标签和值搞反。
                { value: 'desc', label: '正序' },
                { value: 'asc', label: '倒序' },
              ]}
            />
          </Flex>
        </Col>
      </Row>
      {/* 初步筛选：型号 / CPU / 显卡。候选来自 /options 的 specs，仍可自由输入子串。
          放在第二行是因为这三个控件各要 8 格，和上面那行（8+9+7）挤不进同一行。 */}
      <Row gutter={[24, 16]} align="middle" style={{ marginTop: 16 }}>
        {SPEC_FIELDS.map((f) => (
          <Col xs={24} md={12} lg={8} key={f.key}>
            <Flex align="center" gap={10}>
              <label htmlFor={`ms-${f.key}`} style={labelStyle}>
                {f.label}
              </label>
              <SpecAutoComplete
                id={`ms-${f.key}`}
                value={value[f.key]}
                onChange={(v) => onChange({ [f.key]: v })}
                options={f.pick(specs)}
                placeholder={f.ph}
              />
            </Flex>
          </Col>
        ))}
      </Row>
      {(specActive || specs?.truncated) && (
        <Flex gap={12} align="center" wrap style={{ marginTop: 12 }}>
          {specActive && (
            <Button size="small" icon={<ReloadOutlined />} onClick={() => onChange({ model: '', cpu: '', gpu: '' })}>
              清空初步筛选
            </Button>
          )}
          <SpecsTruncatedHint truncated={specs?.truncated} />
        </Flex>
      )}
    </Card>
  );
}
