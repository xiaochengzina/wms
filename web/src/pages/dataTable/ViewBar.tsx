/**
 * 「数据表」的视图条：选一张已存好的表、把当前这张存下来、改名/共享/删除。
 *
 * 三条约定值得写明白：
 * - **内置视图只读**。它们随代码走（`shared/data-table.ts`），升级时能一起改一起修；
 *   要改动它就"另存为"成自己的，而不是原地覆盖 —— 否则下一次升级会把用户的改动冲掉。
 * - 认人是按账号 id，不是按显示名。所以"改名"不会把人家的表变成自己的。
 * - 「全员可见」是一道更高的门（`setting:write`）：它改的是别人打开这一页看到的东西。
 */
import { useState } from 'react';
import { App as AntApp, Button, Flex, Input, Modal, Select, Switch, Tag, Tooltip, Typography } from 'antd';
import { api } from '../../api';
import { LIMITS } from '@shared/constants';
import type { ApiError } from '../../api';
import { useAuth } from '../../auth';
import { defEquals, type SavedView, type TableDef } from './types';

interface Props {
  builtin: SavedView[];
  mine: SavedView[];
  shared: SavedView[];
  def: TableDef;
  /** 当前选中的视图 id（没选 = 手动调出来的那张） */
  activeId: string | null;
  onApply: (v: SavedView | null) => void;
  onChanged: () => void;
}

export function ViewBar({ builtin, mine, shared, def, activeId, onApply, onChanged }: Props) {
  const { message, modal } = AntApp.useApp();
  const { can } = useAuth();
  const [saveOpen, setSaveOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const current = [...builtin, ...mine, ...shared].find((v) => v.id === activeId) ?? null;
  const editable = !!current && !current.builtin && mine.some((v) => v.id === current.id);
  const unchanged = !!current && defEquals(current.def, def);

  const all = [
    { label: '内置（随版本更新）', options: builtin.map((v) => ({ value: v.id, label: v.name })) },
    ...(mine.length ? [{ label: '我存的', options: mine.map((v) => ({ value: v.id, label: v.name })) }] : []),
    ...(shared.length ? [{ label: '全员共享', options: shared.map((v) => ({ value: v.id, label: `${v.name}（${v.ownerName}）` })) }] : []),
  ];

  const pick = (id: string) => {
    const v = [...builtin, ...mine, ...shared].find((x) => x.id === id);
    if (v) onApply(v);
  };

  const saveNew = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      message.warning('给这张表起个名字，否则下次还是找不到它');
      return;
    }
    setBusy(true);
    try {
      const r = await api.post<SavedView>('/data-table/views', { name: trimmed, def });
      setSaveOpen(false);
      setName('');
      onChanged();
      onApply({ ...r, builtin: false });
      message.success(`已存为「${trimmed}」`);
    } catch (err) {
      message.error((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  const savePatch = async (patch: Record<string, unknown>, ok: string) => {
    if (!current) return;
    setBusy(true);
    try {
      await api.put(`/data-table/views/${current.id}`, patch);
      onChanged();
      message.success(ok);
    } catch (err) {
      message.error((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = () => {
    if (!current) return;
    modal.confirm({
      title: `删除视图「${current.name}」？`,
      content: '只删这张表的定义，不动任何库存数据。删不掉已经导出的 Excel。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.del(`/data-table/views/${current.id}`).catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        });
        onChanged();
        message.success('已删除');
      },
    });
  };

  return (
    <Flex gap={8} align="center" wrap>
      <Typography.Text type="secondary" style={{ fontSize: 13 }}>
        视图
      </Typography.Text>
      <Select
        aria-label="视图"
        style={{ minWidth: 210 }}
        placeholder="手选的（未存为视图）"
        value={activeId ?? undefined}
        onChange={pick}
        options={all}
        allowClear
        onClear={() => onApply(null)}
      />
      {current?.builtin && (
        <Tooltip title="内置视图随版本走，改动它请「另存为」成自己的">
          <Tag bordered={false}>内置 · 只读</Tag>
        </Tooltip>
      )}
      {!current && <Tag bordered={false}>未保存</Tag>}
      <Button size="small" onClick={() => setSaveOpen(true)}>
        另存为
      </Button>
      {editable && (
        <>
          <Tooltip title={unchanged ? '当前表格与这张视图一致' : '把现在这张表的分组与筛选存回这个视图'}>
            <Button size="small" disabled={unchanged} loading={busy} onClick={() => void savePatch({ def }, '视图已更新')}>
              更新
            </Button>
          </Tooltip>
          <Tooltip title={can('setting:write') ? '让所有人都能打开这张表（他们不能改）' : '把视图开放给全员需要系统设置权限'}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Switch
                size="small"
                checked={!!current?.shared}
                disabled={!can('setting:write')}
                onChange={(v) => void savePatch({ shared: v }, v ? '已设为全员可见' : '已收回全员可见')}
              />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                全员
              </Typography.Text>
            </span>
          </Tooltip>
          <Button size="small" danger onClick={remove}>
            删除
          </Button>
        </>
      )}
      <Modal
        open={saveOpen}
        title="把当前这张表存为视图"
        onCancel={() => setSaveOpen(false)}
        onOk={() => void saveNew()}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        destroyOnHidden
      >
        <Input
          autoComplete="off"
          autoFocus
          maxLength={40}
          placeholder="如「各仓在库台数」「华东的架子余量」"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onPressEnter={() => void saveNew()}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 8 }}>
          存的是分组维度、度量与筛选条件；一个人最多存 {LIMITS.dataViews} 张。
        </Typography.Text>
      </Modal>
    </Flex>
  );
}
