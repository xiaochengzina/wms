/**
 * 「数据表」的定义区：按什么分组、算什么、看哪些机器。
 *
 * 这里的每个选项都直接对应后端的一份目录（`shared/data-table.ts`），
 * 页面**不另存一份可选值** —— 抄一份的后果是"界面有这项、后端说参数不对"。
 *
 * 一改即查：这张表没有"提交"这一步（不写任何数据），而等人点「查询」再看到结果
 * 会让人觉得那堆下拉是坏的。唯一的例外是关键字，它走防抖。
 */
import { App as AntApp, Col, Flex, Input, Row, Segmented, Select, Switch, Tag, Tooltip, Typography } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import {
  DATA_DIMENSIONS,
  DATA_MEASURES,
  DATA_SPLIT_STATUSES,
  dataStatusLabel,
  type DimKey,
  type MeasureKey,
  type TableDef,
} from '@shared/data-table';
import { LIMITS } from '@shared/constants';
import { useDebounced } from '../../hooks/useDebounced';

interface Props {
  def: TableDef;
  onDef: (next: TableDef) => void;
  warehouses: { id: string; name: string }[];
  /** 关键字单独走防抖，不并进 def.filters 的即时更新 */
  keyword: string;
  onKeyword: (v: string) => void;
}

/** 维度按 group 分节（型号属性 / 现在在哪 / 时间属性），比 14 项平铺好找 */
function dimOptions() {
  const groups = [...new Set(DATA_DIMENSIONS.map((d) => d.group))];
  return groups.map((g) => ({
    label: g,
    options: DATA_DIMENSIONS.filter((d) => d.group === g).map((d) => ({ value: d.key, label: d.label })),
  }));
}

export function Controls({ def, onDef, warehouses, keyword, onKeyword }: Props) {
  const { message } = AntApp.useApp();
  const byName = new Map(DATA_MEASURES.map((m) => [m.key, m]));

  const toggleDim = (keys: DimKey[]) => {
    if (!keys.length) {
      message.warning('至少要留一个分组维度，否则这张表只有一行合计');
      return;
    }
    if (keys.length > LIMITS.dataTableDims) {
      message.warning(`最多同时按 ${LIMITS.dataTableDims} 个维度分组（再多的列界面放不下，也没人读得完）`);
      return;
    }
    // 移除维度时把它带来的度量一起撤掉：留着就是一句"后端 400"
    const dropped = def.dims.filter((d) => !keys.includes(d));
    let measures = def.measures;
    if (dropped.length) {
      measures = measures.filter((m) => {
        const need = byName.get(m)?.needsDim;
        return !need || keys.includes(need as DimKey);
      });
    }
    onDef({ ...def, dims: keys, measures: measures.length ? measures : ['count'] });
  };

  const toggleMeasure = (keys: MeasureKey[]) => {
    onDef({ ...def, measures: keys.length ? keys : ['count'] });
  };

  return (
    <Row gutter={[16, 0]}>
      <Col xs={24} md={12} lg={7}>
        <Field label="分组维度" hint={`最多 ${LIMITS.dataTableDims} 个，从左到右就是列的先后`}>
          <Select
            mode="multiple"
            aria-label="分组维度"
            value={def.dims}
            onChange={toggleDim}
            options={dimOptions()}
            placeholder="选一个或多个"
            maxTagCount="responsive"
            style={{ width: '100%' }}
          />
        </Field>
      </Col>
      <Col xs={12} md={6} lg={5}>
        <Field label="算什么">
          <Select
            mode="multiple"
            aria-label="算什么"
            value={def.measures}
            onChange={toggleMeasure}
            maxTagCount="responsive"
            style={{ width: '100%' }}
            options={DATA_MEASURES.map((m) => {
              // 「库位容量 / 还能放几台」只有按库位分组时才有意义（一台机器散在十几个架子上，
              // 取 max 还是 sum 都说不清），所以这里先禁用并说明原因，而不是让人试出 400
              const blocked = !!m.needsDim && !def.dims.includes(m.needsDim);
              return {
                value: m.key,
                disabled: !!blocked,
                label: blocked ? (
                  <Tooltip title={`要先按「${DATA_DIMENSIONS.find((d) => d.key === m.needsDim)?.label ?? ''}」分组才有这一列`}>
                    <span>{m.label}</span>
                  </Tooltip>
                ) : (
                  m.label
                ),
              };
            })}
          />
        </Field>
      </Col>
      <Col xs={12} md={6} lg={4}>
        <Field label="按状态拆列" hint="台数拆成各状态一列；拆了就不再单独出台数列">
          <Switch
            checked={!!def.splitStatus}
            onChange={(v) => onDef({ ...def, splitStatus: v })}
            checkedChildren="拆"
            unCheckedChildren="合"
          />
        </Field>
      </Col>
      <Col xs={12} md={6} lg={4}>
        <Field label="仓库">
          <Select
            mode="multiple"
            allowClear
            aria-label="仓库"
            maxTagCount="responsive"
            style={{ width: '100%' }}
            placeholder="全部仓库"
            value={def.filters?.warehouseIds ?? []}
            onChange={(v: string[]) => onDef({ ...def, filters: { ...def.filters, warehouseIds: v.length ? v : undefined } })}
            options={warehouses.map((w) => ({ value: w.id, label: w.name }))}
          />
        </Field>
      </Col>
      <Col xs={12} md={6} lg={5}>
        <Field
          label="算哪些机器"
          hint="不选 = 只在库（这一页默认只数还在仓库里的机器）。要把已售、借出、维修、报废的也算进来就在这里勾上——它们此刻仍在档案里，但不算库存。"
        >
          <Select
            mode="multiple"
            allowClear
            aria-label="算哪些机器"
            maxTagCount="responsive"
            style={{ width: '100%' }}
            placeholder="只在库（默认）"
            value={def.filters?.statuses ?? []}
            onChange={(v: string[]) => onDef({ ...def, filters: { ...def.filters, statuses: v.length ? v : undefined } })}
            options={DATA_SPLIT_STATUSES.map((s) => ({ value: s, label: dataStatusLabel(s) }))}
          />
        </Field>
      </Col>
      <Col xs={12} md={6} lg={4}>
        <Field label="归位情况">
          <Segmented
            value={def.filters?.atLocation ?? 'ANY'}
            onChange={(v) => onDef({ ...def, filters: { ...def.filters, atLocation: v === 'ANY' ? undefined : (v as 'NONE' | 'HAS') } })}
            options={[
              { value: 'ANY', label: '全部' },
              { value: 'NONE', label: '未归位' },
              { value: 'HAS', label: '已上架' },
            ]}
          />
        </Field>
      </Col>
      <Col xs={24} md={12} lg={8}>
        <Field label="关键字" hint="序列号 / 型号名 / SKU 包含即算">
          <Input
            autoComplete="off"
            allowClear
            prefix={<SearchOutlined style={{ opacity: 0.35 }} />}
            placeholder="如 LN00 或 ThinkPad"
            value={keyword}
            onChange={(e) => onKeyword(e.target.value)}
          />
        </Field>
      </Col>
      <Col xs={24} md={12} lg={4}>
        <Flex vertical gap={4} style={{ marginTop: 8 }}>
          <Tag bordered={false} style={{ width: 'fit-content' }}>
            最多 {LIMITS.dataTableRows.toLocaleString('zh-CN')} 组
          </Tag>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            此刻的库存，不是历史
          </Typography.Text>
        </Flex>
      </Col>
    </Row>
  );
}

/** 统一的"标签 + 控件 + 说明"小块（说明只在需要解释口径的地方给） */
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
        {hint ? <Tooltip title={hint}><span style={{ borderBottom: '1px dotted' }}>{label}</span></Tooltip> : label}
      </Typography.Text>
      {children}
    </div>
  );
}

/** 防抖后的关键字（父组件用它发请求，输入框用原始值，否则打字会卡） */
export function useSettledKeyword(keyword: string) {
  return useDebounced(keyword, 300);
}

/** settled 值与定义里的 q 同步用：抽出来是为了让页面只在"停下来之后"重查一次 */
export function withKeyword(def: TableDef, q: string): TableDef {
  const trimmed = q.trim();
  const same = (def.filters?.q ?? '') === trimmed;
  if (same) return def;
  return { ...def, filters: { ...def.filters, q: trimmed || undefined } };
}
