/**
 * 从备份恢复数据库的界面。
 *
 * 这是全站唯一会覆盖真实数据的按钮，所以界面上把门槛做足：
 *   - 只有管理员账号能用（后端还会再查一遍角色）
 *   - 必须重新输入本人密码
 *   - 必须逐字敲「恢复数据」四个字（按钮在此之前是禁用的）
 *   - 风险说在前面：覆盖当前全部数据、恢复期间请停止作业、服务会自动重启
 *
 * 后端还会做两件界面管不到的事：先给当前库留一份安全备份，以及校验选中的文件
 * 确实是合法的 SQLite 库 —— 所以"恢复错了"和"恢复了一个坏文件"都还有退路。
 */
import { useState } from 'react';
import { Alert, App as AntApp, Button, Card, Flex, Input, Radio, Select, Spin, Typography } from 'antd';
import { ExclamationCircleOutlined, UploadOutlined } from '@ant-design/icons';
import { api, type ApiError } from '../api';
import type { BackupFile } from '../types';
import { useAuth } from '../auth';


import { RESTORE_PHRASE as PHRASE } from '@shared/constants';

interface Props {
  files: BackupFile[];
  /** 恢复成功后回调（用于刷新备份列表） */
  onDone?: () => void;
}

export default function RestoreCard({ files, onDone }: Props) {
  const { message, modal } = AntApp.useApp();
  const { user } = useAuth();
  const [kind, setKind] = useState<'existing' | 'upload'>('existing');
  const [name, setName] = useState<string>();
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('');

  const isAdmin = user?.role === 'ADMIN';
  const ready =
    isAdmin &&
    (kind === 'existing' ? !!name : !!file) &&
    password.length > 0 &&
    phrase === PHRASE;

  const run = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      const payload: Record<string, string> = { password, phrase };
      if (kind === 'existing') {
        payload.backupName = name!;
      } else {
        // 两步：先把文件本体流式传到临时区，再用返回的 uploadId 下口令恢复。
        // 口令留在第二次的小 JSON 请求里 —— 它不能放 URL（访问日志整条记），
        // 也不适合放 header（中文口令得自己编解码）。
        setStage(`正在上传 ${file!.name}（${(file!.size / 1048576).toFixed(1)}MB）…`);
        const up = await api.uploadRaw<{ uploadId: string }>('/system/backups/upload', file!);
        setStage('上传完成，正在校验并恢复…');
        payload.uploadId = up.uploadId;
      }
      const r = await api.post<{ source: string; safetyBackup: string }>('/system/backups/restore', payload);
      onDone?.();
      modal.warning({
        title: '恢复已开始，服务正在重启',
        content: (
          <Typography.Text style={{ fontSize: 13 }}>
            数据来源：{r.source}
            <br />
            恢复前的安全备份：<Typography.Text code>{r.safetyBackup}</Typography.Text>
            <br />
            服务会在一两分钟内自动重新起来。这期间页面会连不上，属正常现象；
            等它回来再刷新即可。若长时间起不来，请在服务器本机用托盘「启动服务」。
          </Typography.Text>
        ),
      });
    } catch (err) {
      message.error((err as ApiError).message);
    } finally {
      setBusy(false);
      setStage('');
    }
  };

  const ask = () => {
    modal.confirm({
      title: '确认用备份覆盖当前数据库？',
      okText: '我已了解风险，执行恢复',
      okButtonProps: { danger: true, disabled: !ready },
      cancelText: '取消',
      content: (
        <Flex vertical gap={8}>
          <Typography.Text style={{ fontSize: 13 }}>
            当前库里的<b>全部数据</b>将被「{kind === 'existing' ? name : file?.name}」覆盖，
            覆盖之后的差异无法撤销（系统会先留一份安全备份）。
          </Typography.Text>
          <Typography.Text type="danger" style={{ fontSize: 13 }}>
            请先通知所有人停止入库、出库、归还等操作 —— 正在写的请求会随服务重启中断。
          </Typography.Text>
        </Flex>
      ),
      onOk: run,
    });
  };

  return (
    <Card
      className="wms-card"
      title={
        <span>
          恢复数据
          {!isAdmin && (
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              只有管理员账号可以执行
            </Typography.Text>
          )}
        </span>
      }
    >
      <Alert
        type="warning"
        showIcon
        style={{ marginBottom: 14 }}
        title="恢复会覆盖当前数据库，并且服务会自动重启"
        description={
          <Typography.Text style={{ fontSize: 13 }}>
            恢复期间请<b>停止所有作业</b>：入库、出库、归还、盘点都先停下，别人正在填的表单会中断。
            换文件必须先断开数据库连接，所以服务会重启一次（约一两分钟），期间网页打不开属正常。
            系统会在动手前先给当前库留一份安全备份，选错文件还可以用它退回来。
          </Typography.Text>
        }
      />

      <Flex vertical gap={12}>
        <Radio.Group
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          optionType="button"
          buttonStyle="solid"
          options={[
            { value: 'existing', label: '从备份文件选择' },
            { value: 'upload', label: '上传备份文件' },
          ]}
        />

        {kind === 'existing' ? (
          <Select
            showSearch
            aria-label="要恢复的备份文件"
            placeholder={files.length ? '选择一份备份' : '备份目录里还没有文件'}
            value={name}
            onChange={setName}
            disabled={!isAdmin}
            optionFilterProp="label"
            options={files.map((f) => ({
              value: f.name,
              label: `${f.name}（${f.mtime}，${(f.size / 1024).toFixed(0)} KB）`,
            }))}
          />
        ) : (
          <Flex gap={8} align="center" wrap>
            <Button icon={<UploadOutlined />} disabled={!isAdmin} onClick={() => document.getElementById('restore-file-input')?.click()}>
              选择 .db 文件
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              {file ? `${file.name}（${(file.size / 1024).toFixed(0)} KB）` : '还没选文件'}
            </Typography.Text>
            <input
              id="restore-file-input"
              type="file"
              accept=".db"
              style={{ display: 'none' }}
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </Flex>
        )}

        <Flex gap={12} wrap>
          <Input.Password
            style={{ maxWidth: 220 }}
            placeholder="管理员密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={!isAdmin}
            autoComplete="current-password"
          />
          <Input autoComplete="off"
            style={{ maxWidth: 200 }}
            placeholder={`逐字输入：${PHRASE}`}
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            disabled={!isAdmin}
          />
          <Button danger type="primary" icon={<ExclamationCircleOutlined />} disabled={!ready} loading={busy} onClick={ask}>
            恢复数据
          </Button>
        </Flex>

        {busy && stage && (
        <Flex align="center" gap={8} style={{ marginTop: 10 }}>
          <Spin size="small" />
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {stage}
          </Typography.Text>
        </Flex>
      )}

      {!isAdmin ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            当前账号不是管理员，无法执行恢复。
          </Typography.Text>
        ) : phrase.length > 0 && phrase !== PHRASE ? (
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            确认口令必须逐字输入「{PHRASE}」。
          </Typography.Text>
        ) : null}
      </Flex>
    </Card>
  );
}
