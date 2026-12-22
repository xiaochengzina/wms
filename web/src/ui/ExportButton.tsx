/**
 * 导出按钮（Excel 为主，旁边小箭头选 CSV）—— 全站唯一的一份。
 *
 * 为什么要有这个文件：这个控件原来在四个地方各写一遍（出入库记录的两个 Tab、
 * 待还清单、在库机型统计）。结果「在库机型」那份漂成了蓝色主按钮 + 只写「导出」，
 * 菜单文案也不一样 —— 用户看到的就是"同一个功能长得不一样"。
 * 样式与文案收在这里，再加导出页面就不可能再漂。
 */
import { Button, Dropdown, Space, Tooltip } from 'antd';
import { DownloadOutlined, DownOutlined } from '@ant-design/icons';
import { LIMITS } from '@shared/constants';

export type ExportKind = 'xlsx' | 'csv';

/** 菜单项文案也只有一份：以前每页自己写，有的写「导出 Excel（.xlsx）」、有的带"推荐" */
export const EXPORT_MENU_ITEMS = [
  { key: 'xlsx', label: '导出 Excel（.xlsx，推荐）' },
  { key: 'csv', label: '导出 CSV（给脚本或别的软件用）' },
];

interface Props {
  /** 正在导出的格式；null / undefined 表示空闲。用它而不是布尔，好让两个按钮各自转圈 */
  loadingKind?: ExportKind | null;
  onPick: (kind: ExportKind) => void;
  /** 悬停说明。默认讲清"导的是当前筛选的全部、不受分页影响"，这是最容易被误解的点 */
  tooltip?: React.ReactNode;
  /**
   * 主按钮的文字。默认「导出 Excel」；日报那两颗传自己的名字。
   * 仍然只有这一份控件 —— 再加导出入口不可能漂成另一种长相（这个文件存在的理由）。
   */
  label?: string;
}

export default function ExportButton({ loadingKind, onPick, tooltip, label = '导出 Excel' }: Props) {
  const busy = loadingKind != null;
  return (
    <Tooltip
      title={
        tooltip ??
        `把当前筛选条件下的全部记录导出（不受分页影响，最多 ${LIMITS.exportRows.toLocaleString('zh-CN')} 条）`
      }
    >
      <Space.Compact>
        <Button icon={<DownloadOutlined />} loading={busy} onClick={() => onPick('xlsx')}>
          {label}
        </Button>
        <Dropdown menu={{ items: EXPORT_MENU_ITEMS, onClick: ({ key }) => onPick(key as ExportKind) }}>
          <Button aria-label="选择导出格式" disabled={busy} loading={loadingKind === 'csv'} icon={<DownOutlined />} style={{ paddingInline: 8 }} />
        </Dropdown>
      </Space.Compact>
    </Tooltip>
  );
}
