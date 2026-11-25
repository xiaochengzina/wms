import { useEffect, useMemo, useState } from 'react';
import PageHeader from '../components/PageHeader';
import {
  Alert, App as AntApp, Button, Card, Col, Empty, InputNumber, Row, Select, Space, Switch, Table, Tag, Typography,
} from 'antd';
import {
  CloudDownloadOutlined,
  DeleteOutlined,
  PoweroffOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDateTime } from '../api';
import { useVersion } from '../version';

interface BackupFile {
  name: string;
  size: number;
  mtime: string;
}

interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  keep: number;
  lastRunAt: string | null;
}

interface BackupResp {
  settings: BackupSettings;
  dir: string;
  files: BackupFile[];
}

interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  taskName: string;
  detail: string;
}

interface HealthResp {
  version: string;
  startedAt: string;
  uptimeMin: number;
  health: null | {
    at: string;
    reason: string;
    sessionsRemoved: number;
    walCheckpoint: string;
    verify: { ok: boolean; checked: number; issues: number };
    ms: number;
  };
}

const INTERVALS = [
  { value: 1, label: '每小时' },
  { value: 6, label: '每 6 小时' },
  { value: 12, label: '每 12 小时' },
  { value: 24, label: '每天' },
  { value: 72, label: '每 3 天' },
];

const sizeText = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

export default function Settings() {
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const version = useVersion();

  const [draft, setDraft] = useState<BackupSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [toggling, setToggling] = useState(false);

  const backups = useQuery({
    queryKey: ['system-backups'],
    queryFn: () => api.get<BackupResp>('/system/backups'),
    refetchInterval: 60_000,
  });

  const autostart = useQuery({
    queryKey: ['system-autostart'],
    queryFn: () => api.get<AutostartStatus>('/system/autostart'),
  });

  const health = useQuery({
    queryKey: ['system-health'],
    queryFn: () => api.get<HealthResp>('/system/health-report'),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    if (backups.data?.settings && !draft) setDraft(backups.data.settings);
  }, [backups.data, draft]);

  const nextRun = useMemo(() => {
    if (!draft?.enabled || !draft.lastRunAt) return null;
    const t = new Date(draft.lastRunAt).getTime() + draft.intervalHours * 3_600_000;
    return new Date(t);
  }, [draft]);

  const saveSettings = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await api.put('/system/backup-settings', {
        enabled: draft.enabled,
        intervalHours: draft.intervalHours,
        keep: draft.keep,
      });
      message.success('备份设置已保存');
      qc.invalidateQueries({ queryKey: ['system-backups'] });
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const runBackup = async () => {
    setRunning(true);
    try {
      const r = await api.post<{ name: string; size: number; removed: string[] }>('/system/backups/run');
      message.success(`备份完成：${r.name}（${sizeText(r.size)}）`);
      qc.invalidateQueries({ queryKey: ['system-backups'] });
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setRunning(false);
    }
  };

  const removeBackup = (file: BackupFile) => {
    modal.confirm({
      title: `删除备份 ${file.name}？`,
      content: '只删除这个备份文件，不影响当前数据库。',
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await api.del(`/system/backups/${file.name}`);
          message.success('已删除');
          qc.invalidateQueries({ queryKey: ['system-backups'] });
        } catch (err: any) {
          message.error(err.message);
        }
      },
    });
  };

  const download = (file: BackupFile) => {
    window.open(`/api/system/backups/${file.name}/download`, '_blank');
  };

  const toggleAutostart = async (enable: boolean) => {
    setToggling(true);
    try {
      const s = await api.post<AutostartStatus>('/system/autostart', { enable });
      message.success(s.enabled ? '已设置开机自动启动' : '已取消开机自启');
      qc.invalidateQueries({ queryKey: ['system-autostart'] });
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setToggling(false);
    }
  };

  const files = backups.data?.files ?? [];

  return (
    <div>
      <PageHeader
        title="系统设置"
        desc={
          <span>
            自动备份和开机自动启动，改完立即生效，不用改配置文件
          </span>
        }
      />

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <Card
            size="small"
            title="自动备份"
            extra={
              <Space>
                <Button size="small" icon={<ThunderboltOutlined />} loading={running} onClick={runBackup}>
                  立即备份
                </Button>
                <Button size="small" type="primary" icon={<SaveOutlined />} loading={saving} onClick={saveSettings}>
                  保存设置
                </Button>
              </Space>
            }
            loading={backups.isLoading}
          >
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
              <Space size={12} wrap>
                <span>自动备份</span>
                <Switch
                  checked={draft?.enabled ?? false}
                  onChange={(v) => setDraft((d) => (d ? { ...d, enabled: v } : d))}
                  checkedChildren="开"
                  unCheckedChildren="关"
                />
                <span style={{ marginLeft: 8 }}>频率</span>
                <Select
                  style={{ width: 130 }}
                  value={draft?.intervalHours ?? 24}
                  options={INTERVALS}
                  onChange={(v) => setDraft((d) => (d ? { ...d, intervalHours: v } : d))}
                />
                <span style={{ marginLeft: 8 }}>保留</span>
                <InputNumber
                  style={{ width: 80 }}
                  min={1}
                  max={365}
                  value={draft?.keep ?? 30}
                  onChange={(v) => setDraft((d) => (d ? { ...d, keep: Number(v ?? 30) } : d))}
                  addonAfter="份"
                />
              </Space>

              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                上次备份：{backups.data?.settings.lastRunAt ? fmtDateTime(backups.data.settings.lastRunAt) : '还没有备份过'}
                {nextRun && ` · 下次预计：${fmtDateTime(nextRun.toISOString())}`}
                <br />
                备份目录：{backups.data?.dir ?? '-'}
              </Typography.Text>

              <Table<BackupFile>
                rowKey="name"
                size="small"
                dataSource={files}
                pagination={false}
                locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有备份文件" /> }}
                columns={[
                  { title: '备份文件', dataIndex: 'name', render: (v) => <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}>{v}</span> },
                  { title: '大小', dataIndex: 'size', width: 90, align: 'right', render: (v) => sizeText(v) },
                  { title: '时间', dataIndex: 'mtime', width: 160, render: (v) => fmtDateTime(v) },
                  {
                    title: '操作',
                    width: 120,
                    render: (_, f) => (
                      <Space size={0}>
                        <Button size="small" type="link" icon={<CloudDownloadOutlined />} onClick={() => download(f)}>
                          下载
                        </Button>
                        <Button size="small" type="link" danger icon={<DeleteOutlined />} onClick={() => removeBackup(f)} />
                      </Space>
                    ),
                  },
                ]}
              />

              <Alert
                type="info"
                showIcon
                message="备份是怎么做的"
                description={
                  <span>
                    用 SQLite 的一致性快照（VACUUM INTO）生成，服务运行中也能安全备份，
                    不会出现&quot;复制到一半&quot;的坏文件。恢复方法：停掉服务，把备份文件复制成
                    <code style={{ margin: '0 4px' }}>data/wms.db</code>，删掉同目录的 <code>wms.db-wal</code> / <code>wms.db-shm</code> 再启动。
                  </span>
                }
              />
            </Space>
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card size="small" title="开机自动启动" loading={autostart.isLoading}>
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
              <Space>
                <span>当前状态：</span>
                {autostart.data?.enabled ? <Tag color="success">已启用</Tag> : <Tag>未启用</Tag>}
              </Space>

              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {autostart.data?.detail}
              </Typography.Text>

              {autostart.data?.supported ? (
                <Button
                  type={autostart.data?.enabled ? 'default' : 'primary'}
                  danger={autostart.data?.enabled}
                  icon={<PoweroffOutlined />}
                  loading={toggling}
                  onClick={() => toggleAutostart(!autostart.data?.enabled)}
                  block
                >
                  {autostart.data?.enabled ? '取消开机自启' : '开启开机自启'}
                </Button>
              ) : (
                <Alert type="warning" showIcon message="当前系统不支持" description={autostart.data?.detail} />
              )}

              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                原理：在<b>当前用户</b>的「启动」文件夹里放一个{' '}
                <code>{autostart.data?.taskName ?? 'WMS-Laptop.bat'}</code>，登录 Windows 时自动执行。
                <br />
                <b>启动后是任务栏右下角的一个托盘图标，没有窗口</b>：右键图标可以打开系统、
                查看日志、重启或停止服务、立即备份、开关开机自启。这个操作不需要管理员权限；
                如果需要「开机即启、不用登录」，得改成 Windows 服务（需要管理员）。
              </Typography.Text>
            </Space>
          </Card>

          <Card size="small" title="关于" style={{ marginTop: 16 }}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: '#888' }}>版本</span>
                <b style={{ fontFamily: 'Consolas, monospace' }}>{version ? `v${version}` : '-'}</b>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: '#888' }}>数据库</span>
                <span>SQLite（单文件 data/wms.db）</span>
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                遇到问题时把这个版本号一起发出来，方便定位。
              </Typography.Text>
            </Space>
          </Card>

          <Card size="small" title="系统体检" style={{ marginTop: 16 }} loading={health.isLoading}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: '#888' }}>账目一致性</span>
                <span>
                  {health.data?.health ? (
                    health.data.health.verify.ok ? (
                      <Tag color="success">对账通过</Tag>
                    ) : (
                      <Tag color="error">
                        {health.data.health.verify.issues < 0 ? '对账失败' : `${health.data.health.verify.issues} 处差异`}
                      </Tag>
                    )
                  ) : (
                    <Tag>等待首次体检</Tag>
                  )}
                </span>
              </div>
              {health.data?.health && (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#888' }}>上次体检</span>
                    <span>{fmtDateTime(health.data.health.at)}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#888' }}>清理过期会话</span>
                    <span>{health.data.health.sessionsRemoved} 条</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#888' }}>WAL 检查点</span>
                    <span>{health.data.health.walCheckpoint === 'ok' ? '正常' : health.data.health.walCheckpoint}</span>
                  </div>
                </>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: '#888' }}>已运行</span>
                <span>{health.data ? `${Math.floor(health.data.uptimeMin / 60)} 小时 ${health.data.uptimeMin % 60} 分` : '-'}</span>
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                服务启动 1 分钟后自动体检一次，之后每 24 小时一次：清理过期会话、合并 WAL、用流水重算余额比对。
                对账若发现差异不会自动改账，只报告 —— 请先到「立即备份」保护现场，再联系管理员。
              </Typography.Text>
            </Space>
          </Card>
        </Col>
      </Row>
    </div>
  );
}
