/**
 * 「列」那颗按钮 + 勾选面板：决定这一页（以及导出）显示哪些列。
 *
 * 单独一个文件是因为它同时牵着两头的承诺：勾掉的键既过滤表格的列，
 * 也要原样进导出请求的 `hidden=`。把文案写在这里（"导出与这里一致"）
 * 是为了让这句话和那个参数在同一个 diff 里被看到。
 */
import { Button, Checkbox, Flex, Popover, Typography } from 'antd';
import { TableOutlined } from '@ant-design/icons';
import { HIDABLE_COLUMNS } from '@shared/history-columns';

export default function ColumnPicker({
  hidden,
  onChange,
}: {
  hidden: string[];
  onChange: (keys: string[]) => void;
}) {
  const options = HIDABLE_COLUMNS.map((c) => ({
    value: c.key,
    // 「业务日期」「往来单位」界面上本来就没有这两列（只在导出里），标出来免得人以为勾了表格会变
    label: c.exportOnly ? `${c.label}（仅导出）` : c.label,
  }));
  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      title="显示哪些列"
      content={
        <div style={{ maxWidth: 260 }}>
          <Checkbox.Group
            // 勾上 = 显示；所以这里给的是"没被藏掉的键"
            value={HIDABLE_COLUMNS.map((c) => c.key).filter((k) => !hidden.includes(k))}
            onChange={(v) => {
              const shown = new Set((v as string[]).map(String));
              onChange(HIDABLE_COLUMNS.map((c) => c.key).filter((k) => !shown.has(k)));
            }}
          >
            <Flex vertical gap={4}>
              {options.map((o) => (
                <Checkbox key={o.value} value={o.value}>
                  {o.label}
                </Checkbox>
              ))}
            </Flex>
          </Checkbox.Group>
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 8 }}>
            导出的 Excel / CSV 与这里勾选的一致；「操作时间」「序列号」是认单的锚，不能藏。
            标了「仅导出」的两列表格里本来就没有，只影响导出的表头。
          </Typography.Text>
          {hidden.length > 0 && (
            <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => onChange([])}>
              全部显示
            </Button>
          )}
        </div>
      }
    >
      <Button icon={<TableOutlined />}>
        {/* 那句计数要带量词「个」：走查台账的键名会把"数字 + 量词"归一成 N，
            写成 `已藏 2` 的话键名会随状态变（`按钮|列` ↔ `按钮|列（已藏 2）`），
            基线就成了跟着数据漂的那一类 */}
        列{hidden.length > 0 ? `（已藏 ${hidden.length} 个）` : ''}
      </Button>
    </Popover>
  );
}
