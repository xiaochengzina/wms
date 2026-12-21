/**
 * 「数据备份」那一块（从 `Settings.tsx` 原样搬出，JSX、文案、样式数值一字未改）。
 *
 * 2026-11-29 巨页拆分第十刀：原先它和审计日志那块挤在同一个 631 行文件里，
 * 改一句"保留份数"的说明要滚过另一块的表格列定义。
 */
import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Card, Col, Empty, Flex, Form, InputNumber, Row, Select, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { CloudDownloadOutlined, DeleteOutlined, SafetyCertificateOutlined, SaveOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, downloadFile, fmtDateTime, showError } from '../../api';
import { ApiError } from '../../api';
import { BackupFile } from '../../types';
import RestoreCard from '../../components/RestoreCard';
import { useAuth } from '../../auth';
import { refreshStockViews } from '../../refresh';
import { INTERVAL_OPTIONS, sizeText, type BackupResp, type BackupRunResp, type BackupSettings } from './constants';

function BackupSection() {
  const { message, modal } = App.useApp();
  const { user } = useAuth();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ enabled: boolean; intervalHours: number; keep: number }>();
  const [dirty, setDirty] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);

  const backups = useQuery({
    queryKey: ['system', 'backups'],
    queryFn: () => api.get<BackupResp>('/system/backups').catch(showError((c) => message.error(c))),
    refetchInterval: 60_000,
  });

  const settings = backups.data?.settings;
  const files = backups.data?.files ?? [];
  // 备份文件就是整库（含口令哈希）。服务端已把下载/删除抬到 ADMIN（审查 P1-29），
  // 界面必须同步，否则主管会看到两颗点了只得到 403 的按钮
  const isAdmin = user?.role === 'ADMIN';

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
    setDownloading(file.name);
    try {
      await downloadFile(`/api/system/backups/${encodeURIComponent(file.name)}/download`, file.name);
      message.success(`备份 ${file.name} 已开始下载`);
    } catch (err) {
      message.error((err as ApiError).message);
    } finally {
      setDownloading(null);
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

      {/* 恢复 = 整库被换掉。只失效备份列表的话，库存大屏 / 出入库记录 / 待还清单
          会继续显示**恢复前**的台数与单号（全局 staleTime 10 秒，这些页又没有轮询），
          症状是"恢复没生效"——而事实是界面拿着旧缓存。 */}
      <RestoreCard
        files={files}
        onDone={() => {
          qc.invalidateQueries({ queryKey: ['system', 'backups'] });
          refreshStockViews(qc);
        }}
      />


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
                render: (v: string, f) => (
                  <>
                    <Typography.Text className="wms-num" style={{ fontSize: 12 }}>
                      {v}
                    </Typography.Text>
                    {/* 备份是唯一的兜底。"最新那份其实打不开"这件事必须**当天**就在列表里看见，
                        而不是出事那天才发现（审查 P1-27） */}
                    {f.corrupt && (
                      <Tooltip title="文件头不是 SQLite 数据库（写入中断、磁盘满或被外部改动过）。这份不能用于恢复，建议重新备份一次。">
                        <Tag color="red" style={{ marginLeft: 8 }}>
                          疑似损坏
                        </Tag>
                      </Tooltip>
                    )}
                  </>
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
                width: 184,
                render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
              },
              {
                title: '操作',
                width: 170,
                render: (_, f) => (
                  <Flex gap={4}>
                    <Tooltip
                      title={
                        f.corrupt
                          ? '这份疑似损坏，下载回去也恢复不了'
                          : isAdmin
                            ? undefined
                            : '备份文件包含整库数据，只有管理员账号能下载'
                      }
                    >
                      <Button
                        type="link"
                        size="small"
                        icon={<CloudDownloadOutlined />}
                        disabled={f.corrupt || !isAdmin}
                        loading={downloading === f.name}
                        onClick={() => download(f)}
                      >
                        下载
                      </Button>
                    </Tooltip>
                    <Tooltip title={isAdmin ? undefined : '只有管理员账号能删除备份'}>
                      <Button
                        type="link"
                        size="small"
                        danger
                        disabled={!isAdmin}
                        icon={<DeleteOutlined />}
                        onClick={() => askDelete(f)}
                      >
                        删除
                      </Button>
                    </Tooltip>
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </Card>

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

export default BackupSection;
