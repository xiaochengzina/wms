import { App, Card, Descriptions, Tag, Tooltip, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDateTime, showError } from '../api';
import { useVersion } from '../version';
import { EmptyCell } from '../ui/Bits';

// ------------------------------------------------------------------ 服务端 DTO 的投影
// 只在"系统状态"这一张卡上用，所以定义在这儿一份；搬进页面文件时一起跟过来，
// 留在 Settings.tsx 会变成"卡片引用页面、页面引用卡片"的循环。

interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  /** 启动项落在哪儿：注册表 Run 项 / 旧的登录脚本 / 没有 */
  mechanism: 'runkey' | 'startup-bat' | null;
  /** 启动项在，但它指向的文件没了 —— 开机不会启动，界面必须单独报这一格 */
  stale: boolean;
  taskName: string;
  detail: string;
  path?: string;
  target?: string | null;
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
  /** http 地址（局域网访问用） */
  lanUrl?: string | null;
  /** 手机相机扫码要的 https 地址；HTTPS=0 时服务端返回 null */
  lanHttpsUrl?: string | null;
  time: string;
}

/**
 * 系统状态一卡：版本 / 运行时长 / 上次体检 / 开机自启 / 访问地址。
 *
 * 从 Settings.tsx 抽出来是因为那一页已经是仓库里最大的页面之一（800 行级），
 * 而这张卡是唯一"读多个只读端点、不写任何东西"的一块 —— 按可见块切，边界最干净。
 */
export default function SystemStatusCard() {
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
  const auto = autostart.data;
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

  // 三态而不是"已开启/未开启"两态：启动项存在但指向的文件没了，说"已开启"就是在骗人，
  // 而那种启动项每次登录都会安静地失败。原因与修正办法在「自启状态说明」那一行里。
  const autostartTag = !auto?.supported ? (
    <EmptyCell />
  ) : auto.stale ? (
    <Tag color="warning">已失效</Tag>
  ) : !auto.enabled ? (
    <Tag>未开启</Tag>
  ) : auto.mechanism === 'startup-bat' ? (
    <Tag>已开启（旧脚本）</Tag>
  ) : (
    <Tag color="success">已开启</Tag>
  );

  return (
    <Card
      className="wms-card"
      title="系统状态"
      loading={autostart.isLoading || health.isLoading}
      // 对账结果放在标题右侧：这是这一页唯一需要别人"看一眼就知道有没有事"的信号
      extra={verifyTag}
    >
      <Descriptions
        size="small"
        column={{ xs: 1, sm: 2, lg: 3 }}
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
          { key: 'autostart', label: '开机自动启动', children: autostartTag },
          {
            key: 'task',
            label: '启动项',
            children: (
              <Typography.Text className="wms-num" style={{ fontSize: 12 }} copyable={auto?.path ? { text: auto.path } : false}>
                {auto?.taskName || <EmptyCell />}
              </Typography.Text>
            ),
          },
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
            // 这里必须是 https：手机相机扫码只在安全上下文下可用，
            // 以前直接拿 lanUrl（http）来显示，标签对不上内容，照着抄的人扫不了码
            children: probe.data?.lanHttpsUrl ? (
              <Typography.Text copyable style={{ fontSize: 12 }}>
                {probe.data.lanHttpsUrl}
              </Typography.Text>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                未启用（服务器 .env 里 HTTPS=0，手机相机扫码不可用）
              </Typography.Text>
            ),
          },
          { key: 'time', label: '服务器时间', children: <span className="wms-num">{fmtDateTime(probe.data?.time)}</span> },
          { key: 'db', label: '数据库', children: <span className="wms-num">SQLite（单文件 data/wms.db）</span> },
          {
            key: 'detail',
            label: '自启状态说明',
            children: <span style={{ fontSize: 12 }}>{auto?.detail || <EmptyCell />}</span>,
          },
        ]}
      />
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        报问题时把服务版本 v{health.data?.version || version || '—'} 一起发出来，方便定位。
      </Typography.Text>
    </Card>
  );
}
