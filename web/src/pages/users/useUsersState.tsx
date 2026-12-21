/**
 * 账号管理页的**状态层**（从 `Users.tsx` 切出来，逻辑与文案一字未改）。
 *
 * 分界线同库位页与入库页：这里只有筛选状态、取数、三个变更、两个危险确认与弹窗开关，
 * 一行 JSX 渲染都没有（`askDisable` / `askResetPwd` 里那段文案除外 —— 它本身就是确认框的内容）。
 * 三个 Form 实例也从这里发出：`resetFilters` 要重置筛选表单，
 * 新建/编辑要在打开时显式写值（原因见下面那段注释，是 2026-11-29 真修过的缺陷）。
 */
import { useMemo, useState } from 'react';
import { App as AntApp, Form } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import type { ApiError } from '../../api';
import { useAuth } from '../../auth';
import { PAGINATION } from '@shared/constants';
import type { Role } from '@shared/constants';
import type { FilterValues, UserFormValues, UserRow } from './types';

export function useUsersState() {
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const { user: me } = useAuth();

  const [filterForm] = Form.useForm<FilterValues>();
  const [filters, setFilters] = useState<FilterValues>({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [pwdUser, setPwdUser] = useState<UserRow | null>(null);
  const [form] = Form.useForm<UserFormValues>();
  const [pwdForm] = Form.useForm<{ password: string }>();
  const pickedRole = Form.useWatch('role', form);

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['users'],
    queryFn: () =>
      api.get<UserRow[]>('/users').catch((err) => {
        message.error((err as ApiError).message);
        throw err;
      }),
  });

  /** /users 一次返回全量账号，筛选与分页在前端完成 */
  const rows = useMemo(() => {
    const q = (filters.q ?? '').trim().toLowerCase();
    return (data ?? []).filter((u) => {
      if (q && !`${u.username} ${u.displayName}`.toLowerCase().includes(q)) return false;
      if (filters.role && u.role !== filters.role) return false;
      if (filters.active === 'active' && !u.active) return false;
      if (filters.active === 'inactive' && u.active) return false;
      return true;
    });
  }, [data, filters]);

  const save = useMutation({
    mutationFn: (v: UserFormValues) =>
      editing
        ? api.put(`/users/${editing.id}`, { displayName: v.displayName, role: v.role })
        : api.post('/users', v),
    onSuccess: () => {
      message.success('已保存');
      form.resetFields();
      setOpen(false);
      setEditing(null);
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const toggleActive = useMutation({
    mutationFn: (v: { id: string; active: boolean }) => api.put(`/users/${v.id}`, { active: v.active }),
    onSuccess: (_d, v) => {
      message.success(v.active ? '已启用，该账号可以重新登录' : '已停用，该账号的全部登录会话已失效');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const resetPwd = useMutation({
    mutationFn: (v: { password: string }) =>
      api.post(`/users/${(pwdUser as UserRow).id}/reset-password`, v),
    onSuccess: () => {
      message.success('密码已重置，该用户需要重新登录');
      pwdForm.resetFields();
      setPwdUser(null);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  // 每次打开都显式同步一次表单：`key={editing.id}` + `initialValues` **挡不住这里**。
  // 那个 Form 用的是页面根上的外部实例（`Form.useForm()`），它的 store 不随弹窗子树重挂载而重置 ——
  // 于是"先编辑甲、取消，再编辑乙"时表单里留着甲的姓名与角色（2026-11-29 界面自检第一次跑到这条就抓出来），
  // 直接点保存就会把甲的值写给乙，而角色是带权限的字段。
  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({ username: '', password: '', displayName: '', role: 'WAREHOUSE' });
    setOpen(true);
  };

  const openEdit = (r: UserRow) => {
    setEditing(r);
    form.setFieldsValue({ displayName: r.displayName, role: r.role as Role });
    setOpen(true);
  };

  const closeEdit = () => {
    form.resetFields();
    setOpen(false);
    setEditing(null);
  };

  /** 重置密码属危险操作：先讲清后果，确认后再打开设新密码的弹窗 */
  const askResetPwd = (r: UserRow) => {
    modal.confirm({
      title: `重置密码 · ${r.displayName}`,
      content: `将为「${r.username}」设置新密码。重置后旧密码立即作废，该用户的所有登录会话失效，必须用新密码重新登录。确认继续？`,
      okText: '继续重置',
      onOk: () => setPwdUser(r),
    });
  };

  const askDisable = (r: UserRow) => {
    modal.confirm({
      title: `停用账号 · ${r.displayName}`,
      content: `停用后「${r.username}」将无法登录系统，其当前全部会话立即下线，直到被重新启用。确认停用？`,
      okText: '停用',
      okButtonProps: { danger: true },
      onOk: () => toggleActive.mutateAsync({ id: r.id, active: false }),
    });
  };

  const resetFilters = () => {
    filterForm.resetFields();
    setPage(1);
    setFilters({});
  };

  const isSelf = (r: UserRow) => r.id === me?.id;

  const closePwd = () => {
    pwdForm.resetFields();
    setPwdUser(null);
  };

  return {
    /* 取数与派生 */
    rows,
    totalAccounts: data?.length ?? 0,
    isLoading,
    isError,
    error,
    retry: () => void refetch(),
    isFetching,
    refetch,
    /* 筛选 */
    filterForm,
    onFilter: (v: FilterValues) => {
      setPage(1);
      setFilters(v ?? {});
    },
    resetFilters,
    /* 分页 */
    page,
    pageSize,
    setPage,
    setPageSize,
    /* 新建 / 编辑 */
    form,
    open,
    editing,
    pickedRole,
    savePending: save.isPending,
    // 弹窗的「确定」只是触发校验后的 submit，真正发请求在 Form 的 onFinish 里
    okUser: () => form.submit(),
    saveUser: (v: UserFormValues) => save.mutate(v),
    openCreate,
    openEdit,
    closeEdit,
    isSelf,
    /* 启停与重置密码 */
    enable: (r: UserRow) => toggleActive.mutate({ id: r.id, active: true }),
    askDisable,
    askResetPwd,
    pwdForm,
    pwdUser,
    closePwd,
    resetPwdPending: resetPwd.isPending,
    okPwd: () => pwdForm.submit(),
    savePwd: (v: { password: string }) => resetPwd.mutate(v),
  };
}
