/**
 * 系统设置
 *
 * 四个 Tab 各自是一块：备份在 `settings/BackupSection.tsx`、审计在 `settings/AuditSection.tsx`、
 * 标签纸面开关在 `settings/LabelSection.tsx`，状态与升级/恢复三张卡早就在 `components/` 里。这里只剩 Tab 装配。
 *
 * 备份频率的选项文案（每小时 / 每 6 小时 / … / 每 3 天）住在 `settings/constants.ts` 的
 * `INTERVAL_OPTIONS`，界面自检 `settings-backup` 那条按文案核对、不从文案反推小时数。
 */
import { Button, Flex, Tabs } from 'antd';
import { DatabaseOutlined, FileSearchOutlined, HeartOutlined, QrcodeOutlined, ReloadOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../auth';
import PageContainer from '../ui/PageContainer';
import SystemStatusCard from '../components/SystemStatusCard';
import AuditSection from './settings/AuditSection';
import BackupSection from './settings/BackupSection';
import LabelSection from './settings/LabelSection';

export default function Settings() {
  const qc = useQueryClient();
  const { can } = useAuth();

  const items = [
    {
      key: 'backup',
      label: (
        <Flex gap={6} align="center">
          <DatabaseOutlined />
          数据备份
        </Flex>
      ),
      children: <BackupSection />,
    },
    {
      key: 'label',
      label: (
        <Flex gap={6} align="center">
          <QrcodeOutlined />
          标签打印
        </Flex>
      ),
      children: <LabelSection />,
    },
    {
      key: 'status',
      label: (
        <Flex gap={6} align="center">
          <HeartOutlined />
          系统状态
        </Flex>
      ),
      children: <SystemStatusCard />,
    },
    ...(can('audit:read')
      ? [
          {
            key: 'audit',
            label: (
              <Flex gap={6} align="center">
                <FileSearchOutlined />
                审计日志
              </Flex>
            ),
            children: <AuditSection />,
          },
        ]
      : []),
  ];

  return (
    <PageContainer
      title="系统设置"
      desc="管好数据库备份与服务器状态，改完立即生效"
      extra={
        <Button icon={<ReloadOutlined />} onClick={() => qc.invalidateQueries({ queryKey: ['system'] })}>
          刷新
        </Button>
      }
    >
      <Tabs defaultActiveKey="backup" items={items} />
    </PageContainer>
  );
}
