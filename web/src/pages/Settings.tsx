import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  DatePicker,
  Descriptions,
  Empty,
  Flex,
  Form,
  Input,
  InputNumber,
  Row,
  Select,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CloudDownloadOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  FileSearchOutlined,
  HeartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SearchOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Dayjs } from 'dayjs';
import { api, downloadFile, fmtDateTime } from '../api';
import type { ApiError } from '../api';
import type { AuditRow, BackupFile, Paged } from '../types';
import { PAGINATION } from '@shared/constants';
import { useAuth } from '../auth';
import { useVersion } from '../version';
import PageContainer from '../ui/PageContainer';
import { EmptyCell } from '../ui/Bits';
import RestoreCard from '../components/RestoreCard';

// ------------------------------------------------------------------ 类型（对齐服务端 DTO）
// BackupFile 提到 types.ts 了 —— 恢复卡片也要用它，定义在两处就会漂。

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

interface BackupRunResp {
  name: string;
  size: number;
  removed: string[];
}

interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  taskName: string;
  detail: string;
  path?: string;
}

interface HealthReport {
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

interface ProbeResp {
  ok: boolean;
  version: string;
  lanUrl?: string | null;
  time: string;
}

// ------------------------------------------------------------------ 常量与工具

const INTERVAL_OPTIONS = [
  { value: 1, label: '每小时' },
  { value: 6, label: '每 6 小时' },
  { value: 12, label: '每 12 小时' },
  { value: 24, label: '每天' },
  { value: 72, label: '每 3 天' },
];

const sizeText = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

/** 审计动作的中文说明，查不到的动作原样显示，方便排查新加的埋点 */
const ACTION_LABELS: Record<string, string> = {
  LOGIN: '登录',
  LOGOUT: '退出登录',
  LOGIN_FAILED: '登录失败',
  CHANGE_PASSWORD: '修改密码',
  INBOUND_CREATE: '创建入库单',
  INBOUND_UPDATE: '修改入库单',
  INBOUND_CONFIRM: '确认入库单',
  INBOUND_CANCEL: '作废入库单',
  INBOUND_QUICK: '快速入库',
  OUTBOUND_CREATE: '创建出库单',
  OUTBOUND_UPDATE: '修改出库单',
  OUTBOUND_CONFIRM: '确认出库单',
  OUTBOUND_CANCEL: '作废出库单',
  LOAN_EXTEND: '延长借期',
  MOVE_LOCATION: '库位移动',
  PARTNER_CREATE: '新建往来单位',
  PARTNER_UPDATE: '修改往来单位',
  WAREHOUSE_CREATE: '新建仓库',
  WAREHOUSE_UPDATE: '修改仓库',
  LOCATION_CREATE: '新建库位',
  LOCATION_UPDATE: '修改库位',
  LOCATION_DELETE: '删除库位',
  PRODUCT_CREATE: '新建商品',
  PRODUCT_UPDATE: '修改商品',
  STOCKTAKE_CREATE: '创建盘点',
  STOCKTAKE_FINISH: '完成盘点',
  STOCKTAKE_CANCEL: '取消盘点',
  BACKUP_SETTINGS: '保存备份设置',
  BACKUP_RUN: '生成备份',
  BACKUP_DOWNLOAD: '下载备份',
  BACKUP_DELETE: '删除备份',
  AUTOSTART_ENABLE: '开启开机自启',
  AUTOSTART_DISABLE: '关闭开机自启',
  USER_CREATE: '新建用户',
  USER_UPDATE: '修改用户',
  USER_RESET_PASSWORD: '重置密码',
};

const actionColor = (a: string) =>
  /FAILED|CANCEL|DELETE|RESET/.test(a)
    ? 'error'
    : /CREATE|CONFIRM|FINISH|RUN|ENABLE|^LOGIN$/.test(a)
      ? 'success'
      : /UPDATE|EXTEND|MOVE|QUICK/.test(a)
        ? 'processing'
        : 'default';

/** detail 存的是 JSON 文本，翻成 "k=v；k=v" 更好读；不是 JSON 就原样显示 */
const detailText = (d?: string | null) => {
  if (!d) return '';
  try {
    const o = JSON.parse(d);
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      return Object.entries(o)
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
        .join('；');
    }
  } catch {
    /* 非 JSON，原样 */
  }
  return d;
};

/** 查询失败的统一兜底：弹提示并把错误继续抛给 react-query */
const showError = (notify: (content: string) => void) => (err: unknown) => {
  notify((err as ApiError).message);
  throw err;
};

// ------------------------------------------------------------------ 数据备份

function BackupSection() {
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ enabled: boolean; intervalHours: number; keep: number }>();
  const [dirty, setDirty] = useState(false);

  const backups = useQuery({
    queryKey: ['system', 'backups'],
    queryFn: () => api.get<BackupResp>('/system/backups').catch(showError((c) => message.error(c))),
    refetchInterval: 60_000,
  });

  const settings = backups.data?.settings;
  const files = backups.data?.files ?? [];

  // 服务端设置回来后同步到表单；用户正在编辑（dirty）时不打断
  useEffect(() => {
    if (!settings || dirty) return;
    form.setFieldsValue({
      enabled: settings.enabled,
      intervalHours: settings.intervalHours,
      keep: settings.keep,
    });
  }, [settings, dirty, form]);

  const enabled = Form.useWatch('enabled', form);
  const intervalHours = Form.useWatch('intervalHours', form);
  const nextRun = useMemo(() => {
    if (!enabled || !settings?.lastRunAt) return null;
    const t = new Date(settings.lastRunAt).getTime() + (intervalHours ?? 24) * 3_600_000;
    return Number.isFinite(t) ? new Date(t) : null;
  }, [enabled, intervalHours, settings?.lastRunAt]);

  const saveMut = useMutation({
    mutationFn: (v: { enabled: boolean; intervalHours: number; keep: number }) =>
      api.put<BackupSettings>('/system/backup-settings', v),
    onSuccess: () => {
      message.success('备份设置已保存，下个周期起按新设置执行');
      setDirty(false);
      qc.invalidateQueries({ queryKey: ['system', 'backups'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const runMut = useMutation({
    mutationFn: () => api.post<BackupRunResp>('/system/backups/run'),
    onSuccess: (r) => {
      message.success(
        `备份完成：${r.name}（${sizeText(r.size)}）${r.removed?.length ? `，顺带清理了 ${r.removed.length} 份超额旧备份` : ''}`,
      );
      qc.invalidateQueries({ queryKey: ['system', 'backups'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const delMut = useMutation({
    mutationFn: (name: string) => api.del(`/system/backups/${encodeURIComponent(name)}`),
    onSuccess: () => {
      message.success('备份文件已删除');
      qc.invalidateQueries({ queryKey: ['system', 'backups'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const askDelete = (file: BackupFile) => {
    modal.confirm({
      title: `删除备份 ${file.name}？`,
      content:
        '该文件会从服务器备份目录里永久删除，删掉之后就无法再用它恢复数据。确认它不是你最后一份可用的近期备份再操作。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await delMut.mutateAsync(file.name);
        } catch {
          /* onError 已提示 */
        }
      },
    });
  };

  const download = async (file: BackupFile) => {
    try {
      await downloadFile(`/api/system/backups/${encodeURIComponent(file.name)}/download`, file.name);
      message.success(`备份 ${file.name} 已开始下载`);
    } catch (err) {
      message.error((err as ApiError).message);
    }
  };

  return (
    <Flex vertical gap={16}>
      <Card className="wms-card" title="自动备份" loading={backups.isLoading}>
        <Form
          form={form}
          layout="vertical"
          initialValues={{ enabled: false, intervalHours: 24, keep: 30 }}
          onValuesChange={() => setDirty(true)}
          onFinish={(v) => saveMut.mutate(v)}
        >
          <Row gutter={[16, 0]}>
            <Col xs={12} md={8} lg={6}>
              <Form.Item name="enabled" label="自动备份" valuePropName="checked" extra="关掉后到点不再自动备份，手动备份仍可用">
                <Switch checkedChildren="开" unCheckedChildren="关" />
              </Form.Item>
            </Col>
            <Col xs={12} md={8} lg={6}>
              <Form.Item name="intervalHours" label="备份频率" rules={[{ required: true, message: '请选择备份频率' }]}>
                <Select options={INTERVAL_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={8} lg={6}>
              <Form.Item name="keep" label="保留份数" rules={[{ required: true, message: '请输入保留份数' }]}>
                <InputNumber min={1} max={365} suffix="份" style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </Form>
        <Flex justify="space-between" align="flex-end" gap={12} wrap>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            上次备份：
            <span className="wms-num">{settings?.lastRunAt ? fmtDateTime(settings.lastRunAt) : '还没有备份过'}</span>
            {nextRun && (
              <>
                {' · 下次预计：'}
                <span className="wms-num">{fmtDateTime(nextRun.toISOString())}</span>
              </>
            )}
            <br />
            备份目录：<span style={{ fontSize: 12 }}>{backups.data?.dir || '—'}</span>
          </Typography.Text>
          <Flex gap={8}>
            <Button icon={<ThunderboltOutlined />} loading={runMut.isPending} onClick={() => runMut.mutate()}>
              立即备份
            </Button>
            <Button type="primary" icon={<SaveOutlined />} disabled={!dirty} loading={saveMut.isPending} onClick={() => form.submit()}>
              保存设置
            </Button>
          </Flex>
        </Flex>
      </Card>

      <Card
        className="wms-card"
        title={
          <span>
            备份文件
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{files.length}</b> 份，超出保留份数的旧备份会自动清理
            </Typography.Text>
          </span>
        }
        styles={{ body: backups.isLoading || files.length ? { padding: 0 } : { padding: 32 } }}
      >
        {!backups.isLoading && files.length === 0 ? (
          <Empty description="还没有备份文件，点上面的「立即备份」先生成一份" />
        ) : (
          <Table<BackupFile>
            rowKey="name"
            size="middle"
            loading={backups.isLoading}
            dataSource={files}
            pagination={false}
            scroll={{ x: 640 }}
            columns={[
              {
                title: '文件名',
                dataIndex: 'name',
                width: 420,
                render: (v: string) => (
                  <Typography.Text className="wms-num" style={{ fontSize: 12 }}>
                    {v}
                  </Typography.Text>
                ),
              },
              {
                title: '大小',
                dataIndex: 'size',
                width: 100,
                align: 'right',
                render: (v: number) => <span className="wms-num">{sizeText(v)}</span>,
              },
              {
                title: '生成时间',
                dataIndex: 'mtime',
                width: 160,
                render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
              },
              {
                title: '操作',
                width: 170,
                render: (_, f) => (
                  <Flex gap={4}>
                    <Button type="link" size="small" icon={<CloudDownloadOutlined />} onClick={() => download(f)}>
                      下载
                    </Button>
                    <Button type="link" size="small" danger icon={<DeleteOutlined />} onClick={() => askDelete(f)}>
                      删除
                    </Button>
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </Card>

      <RestoreCard files={files} onDone={() => qc.invalidateQueries({ queryKey: ['system', 'backups'] })} />

      <Alert
        type="info"
        showIcon
        icon={<SafetyCertificateOutlined />}
        title="备份是怎么做的、恢复还有哪条路"
        description={
          <Typography.Text style={{ fontSize: 13 }}>
            备份用 SQLite 的一致性快照（VACUUM INTO）生成，服务运行中也能安全备份，不会出现「复制到一半」的坏文件。
            正常恢复就在上面这张卡片里做：选文件 → 输密码 → 逐字输入「恢复数据」，
            系统会先给当前库留一份安全备份、校验文件确实是合法 SQLite 库，然后换库并自动重启服务。
            <br />
            <b>服务已经起不来时</b>才需要在服务器本机手工恢复：把备份文件替换成{' '}
            <Typography.Text code>wms.db</Typography.Text>，删掉同目录的{' '}
            <Typography.Text code>wms.db-wal</Typography.Text> 和 <Typography.Text code>wms.db-shm</Typography.Text>
            ，再用托盘「启动服务」。
          </Typography.Text>
        }
      />
    </Flex>
  );
}

// ------------------------------------------------------------------ 系统状态

function SystemStatusSection() {
  const { message } = App.useApp();
  const version = useVersion();

  const autostart = useQuery({
    queryKey: ['system', 'autostart'],
    queryFn: () => api.get<AutostartStatus>('/system/autostart').catch(showError((c) => message.error(c))),
  });

  const health = useQuery({
    queryKey: ['system', 'health-report'],
    queryFn: () => api.get<HealthReport>('/system/health-report').catch(showError((c) => message.error(c))),
    refetchInterval: 60_000,
  });

  const probe = useQuery({
    queryKey: ['system', 'probe'],
    queryFn: () => api.get<ProbeResp>('/health'),
    refetchInterval: 30_000,
  });

  const h = health.data?.health;
  const uptime = health.data
    ? `${Math.floor(health.data.uptimeMin / 60)} 小时 ${health.data.uptimeMin % 60} 分`
    : '—';

  const verifyTag = !h ? (
    <Tag>等待首次体检</Tag>
  ) : h.verify.ok ? (
    <Tag color="success">对账通过</Tag>
  ) : (
    <Tooltip title={h.reason || undefined}>
      <Tag color="error">{h.verify.issues < 0 ? '对账失败' : `${h.verify.issues} 处差异`}</Tag>
    </Tooltip>
  );

  return (
    <Row gutter={[16, 16]}>
      <Col xs={24} lg={12}>
        <Card
          className="wms-card"
          title="开机自动启动"
          loading={autostart.isLoading}
          extra={autostart.data?.enabled ? <Tag color="success">已开启</Tag> : <Tag>未开启</Tag>}
        >
          <Flex vertical gap={14}>
            <Descriptions
              size="small"
              column={1}
              items={[
                {
                  key: 'task',
                  label: '启动项文件名',
                  children: (
                    <Typography.Text
                      className="wms-num"
                      style={{ fontSize: 12 }}
                      copyable={autostart.data?.path ? { text: autostart.data.path } : false}
                    >
                      {autostart.data?.taskName || <EmptyCell />}
                    </Typography.Text>
                  ),
                },
                { key: 'detail', label: '状态说明', children: autostart.data?.detail || <EmptyCell /> },
              ]}
            />
            <Alert
              type="info"
              showIcon
              title="请在服务器本机操作"
              description={
                <Typography.Text style={{ fontSize: 13 }}>
                  开机自启改的是<b>服务器这台机器</b>的 Windows 启动项，属于本机运维操作。
                  网页在局域网里谁都能打开，放个开关容易被误点，所以这里只读展示状态 ——
                  请在<b>服务器右下角的托盘图标</b>上右键，勾选或取消「开机自动启动」。
                </Typography.Text>
              }
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {autostart.data?.supported
                ? '开启后登录 Windows 会自动在后台启动服务，右下角出现托盘图标，不需要管理员权限。'
                : '当前服务器不是 Windows，开机自启请在系统层面（如 systemd）配置。'}
            </Typography.Text>
          </Flex>
        </Card>
      </Col>

      <Col xs={24} lg={12}>
        <Card className="wms-card" title="系统体检" loading={health.isLoading} extra={verifyTag}>
          <Flex vertical gap={14}>
            <Descriptions
              size="small"
              column={1}
              items={[
                {
                  key: 'version',
                  label: '服务版本',
                  children: <span className="wms-num">v{health.data?.version || version || '—'}</span>,
                },
                { key: 'uptime', label: '已运行', children: <span className="wms-num">{uptime}</span> },
                { key: 'at', label: '上次体检', children: h ? <span className="wms-num">{fmtDateTime(h.at)}</span> : <EmptyCell /> },
                {
                  key: 'sessions',
                  label: '清理过期会话',
                  children: h ? <span className="wms-num">{h.sessionsRemoved} 条</span> : <EmptyCell />,
                },
                {
                  key: 'wal',
                  label: 'WAL 检查点',
                  children: h ? (h.walCheckpoint === 'ok' ? <Tag color="success">正常</Tag> : <Tag color="warning">{h.walCheckpoint}</Tag>) : <EmptyCell />,
                },
              ]}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              服务启动 1 分钟后自动体检一次，之后每 24 小时一次：清理过期会话、合并 WAL、用流水重算余额与账面比对。
              对账发现差异不会自动改账，只报告 —— 请先点「立即备份」保护现场，再联系管理员。
            </Typography.Text>
          </Flex>
        </Card>
      </Col>

      <Col xs={24}>
        <Card className="wms-card" title="访问方式与 HTTPS">
          <Flex vertical gap={14}>
            <Descriptions
              size="small"
              column={{ xs: 1, md: 2 }}
              items={[
                {
                  key: 'origin',
                  label: '当前访问地址',
                  children: (
                    <Typography.Text copyable style={{ fontSize: 12 }}>
                      {window.location.origin}
                    </Typography.Text>
                  ),
                },
                {
                  key: 'lan',
                  label: '局域网 HTTPS 地址',
                  children: probe.data?.lanUrl ? (
                    <Typography.Text copyable style={{ fontSize: 12 }}>
                      {probe.data.lanUrl}
                    </Typography.Text>
                  ) : (
                    <EmptyCell />
                  ),
                },
                {
                  key: 'time',
                  label: '服务器时间',
                  children: <span className="wms-num">{fmtDateTime(probe.data?.time)}</span>,
                },
                { key: 'db', label: '数据库', children: 'SQLite（单文件 data/wms.db）' },
              ]}
            />
            <Alert
              type="info"
              showIcon
              title="HTTPS 在服务器本机配置"
              description={
                <Typography.Text style={{ fontSize: 13 }}>
                  服务首次启动会自动生成自签名证书（存在 <Typography.Text code>data/certs/</Typography.Text>，10 年有效），
                  手机扫码访问必须用 https 地址；浏览器提示「不受信任」属正常，继续访问即可。
                  如不需要 https，在服务器 <Typography.Text code>.env</Typography.Text> 里设{' '}
                  <Typography.Text code>HTTPS=0</Typography.Text> 后重启服务。改证书属于本机运维，网页上不提供开关。
                </Typography.Text>
              }
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              报问题时把服务版本 v{health.data?.version || version || '—'} 一起发出来，方便定位。
            </Typography.Text>
          </Flex>
        </Card>
      </Col>
    </Row>
  );
}

// ------------------------------------------------------------------ 审计日志

interface AuditFormValues {
  action?: string;
  username?: string;
  range?: [Dayjs, Dayjs] | null;
}

interface AuditFilters {
  action?: string;
  username?: string;
  from?: string;
  to?: string;
}

function AuditSection() {
  const { message } = App.useApp();
  const [form] = Form.useForm<AuditFormValues>();
  const [filters, setFilters] = useState<AuditFilters>({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);

  const actions = useQuery({
    queryKey: ['system', 'audit-actions'],
    queryFn: () => api.get<string[]>('/audit/actions'),
    staleTime: 5 * 60_000,
  });

  const params = useMemo(() => ({ page, pageSize, ...filters }), [page, pageSize, filters]);

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['system', 'audit', params],
    queryFn: () => api.get<Paged<AuditRow>>('/audit', params).catch(showError((c) => message.error(c))),
  });

  const rows = data?.items ?? [];

  const submit = (v: AuditFormValues) => {
    setPage(1);
    setFilters({
      action: v.action && v.action !== 'ALL' ? v.action : undefined,
      username: v.username?.trim() || undefined,
      from: v.range?.[0]?.format('YYYY-MM-DD'),
      to: v.range?.[1]?.format('YYYY-MM-DD'),
    });
  };

  const reset = () => {
    form.resetFields();
    setPage(1);
    setFilters({});
  };

  return (
    <Flex vertical gap={16}>
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form form={form} layout="vertical" onFinish={submit}>
          <Row gutter={[16, 0]}>
            <Col xs={12} md={8} lg={6}>
              <Form.Item name="action" label="动作类型">
                <Select
                  placeholder="全部动作"
                  showSearch
                  options={[
                    { value: 'ALL', label: '全部动作' },
                    ...(actions.data ?? []).map((a) => ({ value: a, label: ACTION_LABELS[a] ?? a })),
                  ]}
                />
              </Form.Item>
            </Col>
            <Col xs={12} md={8} lg={5}>
              <Form.Item name="username" label="操作人">
                <Input allowClear placeholder="用户名" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={24} md={8} lg={8}>
              <Form.Item name="range" label="时间范围">
                <DatePicker.RangePicker style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching && !isLoading}>
              查询
            </Button>
            <Button onClick={reset}>重置</Button>
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        title={
          <span>
            操作日志
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{data?.total ?? 0}</b> 条
            </Typography.Text>
          </span>
        }
        styles={{ body: isLoading || rows.length ? { padding: 0 } : { padding: 32 } }}
      >
        {!isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的操作记录，试试放宽时间范围" />
        ) : (
          <Table<AuditRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 960 }}
            pagination={{
              current: page,
              pageSize,
              total: data?.total ?? 0,
              showSizeChanger: true,
              pageSizeOptions: PAGINATION.pageSizes,
              showTotal: (t) => `共 ${t} 条`,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            columns={[
              {
                title: '时间',
                dataIndex: 'at',
                width: 150,
                render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
              },
              {
                title: '操作人',
                dataIndex: 'username',
                width: 110,
                render: (v: string) => v || <EmptyCell />,
              },
              {
                title: '动作',
                dataIndex: 'action',
                width: 150,
                render: (v: string) => <Tag color={actionColor(v)}>{ACTION_LABELS[v] ?? v}</Tag>,
              },
              {
                title: '对象',
                width: 180,
                render: (_, r) =>
                  r.targetType ? (
                    <Flex gap={6} align="center" wrap>
                      <Tag variant="filled">{r.targetType}</Tag>
                      {r.targetId && (
                        <Tooltip title={r.targetId}>
                          <Typography.Text className="wms-num" style={{ fontSize: 12 }}>
                            {r.targetId.slice(0, 8)}…
                          </Typography.Text>
                        </Tooltip>
                      )}
                    </Flex>
                  ) : (
                    <EmptyCell />
                  ),
              },
              {
                title: '详情',
                dataIndex: 'detail',
                ellipsis: { showTitle: false },
                render: (v: string | null) => {
                  const t = detailText(v);
                  return t ? (
                    <Tooltip title={t}>
                      <span style={{ fontSize: 12 }}>{t}</span>
                    </Tooltip>
                  ) : (
                    <EmptyCell />
                  );
                },
              },
              {
                title: 'IP',
                dataIndex: 'ip',
                width: 120,
                render: (v: string | null) => (v ? <span className="wms-num">{v}</span> : <EmptyCell />),
              },
            ]}
          />
        )}
      </Card>
    </Flex>
  );
}

// ------------------------------------------------------------------ 页面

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
      key: 'status',
      label: (
        <Flex gap={6} align="center">
          <HeartOutlined />
          系统状态
        </Flex>
      ),
      children: <SystemStatusSection />,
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
