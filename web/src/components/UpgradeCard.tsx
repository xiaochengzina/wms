/**
 * 系统升级的界面（系统设置 → 备份与升级 里那张卡）。
 *
 * 三步走，界面上顺序和后端一一对应：选包 → **检查升级包**（只读）→ 执行升级。
 * 中间那步单独存在，是因为"看一眼"不该要口令：要了口令，人就学会不看结论直接点确认。
 * 执行那一档的门槛与「恢复数据」同级 —— ADMIN + 本人密码 + 逐字口令，
 * 而且**后端还会查"这个包刚预检过"**，所以界面上的按钮顺序不只是好看。
 *
 * 确认词从 `@shared/upgrade` 取而不是在这里再打一遍：界面文案和后端比对的是同一个字符串,
 * 抄两份就是"界面放行、后端 400"的成因（`LIMITS` 那条规矩管的是同一类事）。
 */
import { useState } from 'react';
import { Alert, App as AntApp, Button, Card, Descriptions, Flex, Input, Tag, Typography } from 'antd';
import { CloudUploadOutlined, HistoryOutlined, SafetyOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api, type ApiError } from '../api';
import type { UpgradeInspect, UpgradeState } from '../types';
import { useAuth } from '../auth';
import { ROLLBACK_PHRASE, UPGRADE_PHRASE } from '@shared/upgrade';

const PHASE_LABEL: Record<string, string> = {
  staged: '已核对包内容',
  swapping: '正在换程序文件',
  'backed-up': '已给数据库留快照',
  migrating: '正在执行数据库迁移',
  verifying: '正在重新启动服务',
  done: '已完成',
  'failed-rolled-back': '失败，已自动退回升级前的代码与数据库',
  'failed-needs-human': '失败，且自动退回没能完成 —— 需要人工处理',
};

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

export default function UpgradeCard() {
  const { message, modal } = AntApp.useApp();
  const { user } = useAuth();
  const [file, setFile] = useState<File | null>(null);
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<UpgradeInspect | null>(null);
  const [password, setPassword] = useState('');
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState<'inspect' | 'apply' | 'rollback' | ''>('');

  const state = useQuery({
    queryKey: ['system', 'upgrade', 'state'],
    queryFn: () => api.get<UpgradeState>('/system/upgrade/state'),
    // 升级完成后服务会换一版代码，这张卡要能在人回到页面上时说出上次结果
    refetchOnMount: 'always',
  });
  const s = state.data;
  const isAdmin = user?.role === 'ADMIN';
  const pending = s?.pending ?? null;
  const stillRunning = pending !== null && !['done', 'failed-rolled-back', 'failed-needs-human'].includes(pending.phase);
  const readyToApply = !!uploadId && verdict?.ok === true && password.length > 0 && phrase === UPGRADE_PHRASE && isAdmin && !stillRunning;

  const fail = (err: unknown) => {
    message.error((err as ApiError).message);
  };

  const pick = (f: File | null) => {
    setFile(f);
    // 换包就必须重新预检：凭据是按 uploadId 发的，留着旧结论点确认会升成一个没看过的包
    setUploadId(null);
    setVerdict(null);
  };

  const inspect = async () => {
    if (!file) {
      message.warning('先选择升级包（wms-<版本>-upgrade-win.tar 或 -linux.tar）');
      return;
    }
    setBusy('inspect');
    try {
      const up = await api.uploadRaw<{ uploadId: string }>('/system/upgrade/upload', file, 'application/x-tar');
      setUploadId(up.uploadId);
      setVerdict(await api.post<UpgradeInspect>('/system/upgrade/inspect', { uploadId: up.uploadId }));
    } catch (err) {
      setUploadId(null);
      setVerdict(null);
      fail(err);
    } finally {
      setBusy('');
    }
  };

  const apply = async () => {
    if (!readyToApply || !uploadId) return;
    setBusy('apply');
    try {
      const r = await api.post<{ from: string; to: string; message: string }>('/system/upgrade/apply', {
        uploadId,
        password,
        phrase,
      });
      modal.warning({
        title: `正在升级到 v${r.to}，服务会重启`,
        content: (
          <Typography.Text style={{ fontSize: 13 }}>
            这一两分钟里页面会连不上，属正常现象。
            <br />
            系统会自动把程序文件换掉、执行需要的数据库迁移，并在跑迁移之前给数据库留一份快照；
            <b>中途失败会自动退回现在这一版</b>，不需要你救场。
            <br />
            服务回来之后刷新页面即可。若长时间起不来，请在服务器本机用托盘「启动服务」。
          </Typography.Text>
        ),
      });
      pick(null);
      setPassword('');
      setPhrase('');
    } catch (err) {
      fail(err);
    } finally {
      setBusy('');
    }
  };

  const rollback = () => {
    if (!s?.rollback.canRollback) return;
    let pw = '';
    let ph = '';
    modal.confirm({
      title: `回到上一版 v${s.rollback.prevVersion}`,
      width: 460,
      content: (
        <Flex vertical gap={10} style={{ marginTop: 8 }}>
          <Typography.Text style={{ fontSize: 13 }}>
            程序文件与数据库**一起**退回升级前那份（只退代码会让结构和程序对不上）。
            服务会重启一到两分钟。退回后就不能再连续退第二次。
          </Typography.Text>
          <Input
            autoComplete="off"
            type="password"
            placeholder="你的登录密码"
            onChange={(e) => {
              pw = e.target.value;
            }}
          />
          <Input
            autoComplete="off"
            placeholder={`请逐字输入「${ROLLBACK_PHRASE}」`}
            onChange={(e) => {
              ph = e.target.value;
            }}
          />
        </Flex>
      ),
      onOk: async () => {
        try {
          const r = await api.post<{ to: string }>('/system/upgrade/rollback', { password: pw, phrase: ph });
          modal.warning({
            title: `正在退回 v${r.to}`,
            content: <Typography.Text style={{ fontSize: 13 }}>服务会在一两分钟内重新起来，期间页面连不上属正常现象。</Typography.Text>,
          });
        } catch (err) {
          fail(err);
          throw err; // 让弹窗别关，用户能改完再试
        }
      },
    });
  };

  return (
    <Card
      className="wms-card"
      id="wms-upgrade-card"
      loading={state.isLoading}
      title={
        <span>
          系统升级
          <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
            上传薄升级包（约 7MB），先看结论再执行；失败会自动退回
          </Typography.Text>
        </span>
      }
    >
      {state.isError && (
        <Alert
          type="error"
          showIcon
          message="读不到这台机器的升级状态"
          description={(state.error as Error).message}
          style={{ marginBottom: 12 }}
        />
      )}

      {s && (
        <Descriptions size="small" column={2} style={{ marginBottom: 12 }} items={[
          { key: 'v', label: '当前版本', children: <Typography.Text className="wms-num" strong>v{s.version}</Typography.Text> },
          { key: 'p', label: '平台', children: s.platform === 'win32' ? 'Windows' : 'Linux' },
          { key: 'n', label: 'Node', children: <Typography.Text className="wms-num">{s.nodeVersion}</Typography.Text> },
          {
            key: 'm',
            label: '迁移历史',
            children: s.hasMigrationHistory ? (
              <Typography.Text className="wms-num">{s.appliedMigrations.length} 条已登记</Typography.Text>
            ) : (
              <Tag color="orange">没有迁移历史（早期 db push 建库）</Tag>
            ),
          },
        ]} />
      )}

      {stillRunning && pending && (
        <Alert
          type="info"
          showIcon
          icon={<ThunderboltOutlined />}
          style={{ marginBottom: 12 }}
          title={`上一次操作还在进行：${PHASE_LABEL[pending.phase] ?? pending.phase}`}
          description={<Typography.Text style={{ fontSize: 13 }}>v{pending.from} → v{pending.to}，页面先别刷新，等它跑完。</Typography.Text>}
        />
      )}
      {pending?.phase === 'failed-rolled-back' && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="上一次升级失败，已自动退回"
          description={
            <Typography.Text style={{ fontSize: 13 }}>
              代码与数据库都退回 v{pending.from}，服务照常可用。原因：
              <Typography.Text code>{String(pending.error ?? '').split('\n')[0]}</Typography.Text>
            </Typography.Text>
          }
        />
      )}
      {pending?.phase === 'failed-needs-human' && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title="上一次操作没能自动退回，需要人工处理"
          description={
            <Flex vertical gap={4}>
              <Typography.Text style={{ fontSize: 13 }} type="secondary">{String(pending.error ?? '').slice(0, 500)}</Typography.Text>
              <Typography.Text style={{ fontSize: 13 }}>
                手工步骤：1) 托盘「停止服务」 2) 把 <Typography.Text code>data/upgrade/prev</Typography.Text> 里的文件放回原位
                3) 需要时把 <Typography.Text code>data/upgrade/{pending.snapshot}</Typography.Text> 复制成{' '}
                <Typography.Text code>data/wms.db</Typography.Text> 并删掉 <Typography.Text code>-wal</Typography.Text>/
                <Typography.Text code>-shm</Typography.Text> 4) 启动服务
              </Typography.Text>
            </Flex>
          }
        />
      )}
      {pending?.phase === 'done' && !stillRunning && (
        <Alert
          type="success"
          showIcon
          icon={<HistoryOutlined />}
          style={{ marginBottom: 12 }}
          title={`上次${pending.mode === 'rollback' ? '退回' : '升级'}：v${pending.from} → v${pending.to}（${pending.updatedAt.slice(0, 10)}）`}
          description={
            <Typography.Text style={{ fontSize: 13 }}>
              {pending.pendingMigrations.length ? `执行了 ${pending.pendingMigrations.length} 条数据库迁移；` : '没有结构变更；'}
              {pending.mode === 'upgrade' && s?.rollback.canRollback
                ? `可以再退回 v${s.rollback.prevVersion}（只能退这一次）`
                : '这一步不可再次退回，需要更早的版本请手工换整包'}
            </Typography.Text>
          }
        />
      )}

      <Flex vertical gap={10}>
        <Flex gap={10} align="center" wrap>
          <input
            id="wms-upgrade-file"
            type="file"
            accept=".tar"
            style={{ display: 'none' }}
            onChange={(e) => pick(e.target.files?.[0] ?? null)}
          />
          <Button icon={<CloudUploadOutlined />} onClick={() => document.getElementById('wms-upgrade-file')?.click()} disabled={!isAdmin}>
            选择升级包
          </Button>
          <Typography.Text type={file ? undefined : 'secondary'} style={{ fontSize: 13 }}>
            {file ? `${file.name}（${mb(file.size)}）` : `不选包就只能看状态；上限 ${s ? mb(s.maxUploadBytes) : '—'}`}
          </Typography.Text>
          <Button onClick={inspect} loading={busy === 'inspect'} disabled={!file || !isAdmin}>
            检查升级包
          </Button>
        </Flex>

        {verdict && (
          <>
            <Alert
              type={verdict.ok ? 'success' : 'error'}
              showIcon
              title={verdict.ok ? `可以升级：${verdict.summary}` : `这个包不能用来升级：${verdict.summary}`}
              description={
                <Flex vertical gap={6}>
                  {verdict.problems.map((p) => (
                    <Typography.Text key={p} style={{ fontSize: 13 }}>
                      · {p}
                    </Typography.Text>
                  ))}
                  {verdict.warnings.map((w) => (
                    <Typography.Text key={w} type="secondary" style={{ fontSize: 13 }}>
                      · {w}
                    </Typography.Text>
                  ))}
                  {verdict.pendingMigrations.length > 0 && (
                    <Flex gap={6} wrap>
                      {verdict.pendingMigrations.map((m) => (
                        <Tag key={m} className="wms-num">
                          {m}
                        </Tag>
                      ))}
                    </Flex>
                  )}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    来源：{verdict.source} · {verdict.files} 个文件 · {mb(verdict.bytes)}
                  </Typography.Text>
                </Flex>
              }
            />
            <Flex gap={10} align="center" wrap>
              <Input.Password
                id="wms-upgrade-password"
                autoComplete="current-password"
                placeholder="你的登录密码"
                style={{ width: 180 }}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Input
                id="wms-upgrade-phrase"
                autoComplete="off"
                placeholder={`逐字输入「${UPGRADE_PHRASE}」`}
                style={{ width: 200 }}
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
              />
              <Button
                id="wms-upgrade-apply"
                type="primary"
                danger
                icon={<SafetyOutlined />}
                disabled={!readyToApply}
                loading={busy === 'apply'}
                onClick={apply}
              >
                执行升级
              </Button>
              {!verdict.ok && <Typography.Text type="secondary" style={{ fontSize: 13 }}>预检没过，这个按钮不会放开</Typography.Text>}
            </Flex>
          </>
        )}

        <Flex gap={10} align="center" wrap>
          <Button id="wms-upgrade-rollback" onClick={rollback} disabled={!s?.rollback.canRollback || !isAdmin}>
            回到上一版
          </Button>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {s?.rollback.canRollback ? `退回 v${s.rollback.prevVersion}（程序与数据库一起退）` : s?.rollback.whyNot ?? '读状态中…'}
          </Typography.Text>
        </Flex>

        {!isAdmin && (
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            升级只能由管理员账号执行（当前账号看得到状态，按钮是灰的）。
          </Typography.Text>
        )}
      </Flex>
    </Card>
  );
}
