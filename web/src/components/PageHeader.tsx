import { Space, Typography } from 'antd';

/**
 * 统一的页面标题区。
 *
 * 成熟系统的每个页面都长得一样：标题 + 一句话说明 + 右侧主操作。
 * 之前每个页面各写各的（有的 h4、有的 Card title、间距也不统一），
 * 这是"不像正式系统"最直观的来源。
 */
export default function PageHeader({
  title,
  desc,
  extra,
}: {
  title: string;
  desc?: React.ReactNode;
  extra?: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        marginBottom: 14,
      }}
    >
      <div style={{ minWidth: 0 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          {title}
        </Typography.Title>
        {desc && (
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {desc}
          </Typography.Text>
        )}
      </div>
      {extra && <Space wrap>{extra}</Space>}
    </div>
  );
}
