import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Spin } from 'antd';
import { api, setUnauthorizedHandler } from './api';
import { hydrateUiSettings } from './ui-settings';
import type { CurrentUser } from './types';
import type { Permission } from '@shared/constants';

interface AuthState {
  user: CurrentUser | null;
  roleLabel: string;
  permissions: string[];
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  /**
   * 权限判断收在 `Permission` 联合类型上（唯一出处是 `src/shared/constants.ts` 的 PERMISSIONS）。
   * 原来参数是 `string`：`can('inbound:widte')` 这种打错的权限名 typecheck 全绿，
   * 而 `permissions.includes()` 永远返回 false —— 表现是"这个按钮/菜单就是不出现"，
   * 既不报错也没有日志，只能靠人肉逐字比对。收窄之后当场编译不过。
   */
  can: (perm: Permission) => boolean;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [roleLabel, setRoleLabel] = useState('');
  const [permissions, setPermissions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  const loadMe = useCallback(async () => {
    try {
      const data = await api.get<{ user: CurrentUser | null; roleLabel: string; permissions: string[] }>('/auth/me');
      setUser(data.user ?? null);
      setRoleLabel(data.roleLabel ?? '');
      setPermissions(data.permissions ?? []);
      // 界面偏好（标签印哪几行、允许不允许未归位入库）跟着登录取一次。
      // 放在这里而不是各页面各自 fetch：建标签的代码是同步读的，必须在打印前就落在缓存里。
      if (data.user) void hydrateUiSettings();
    } catch {
      setUser(null);
      setPermissions([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setPermissions([]);
    });
    loadMe();
  }, [loadMe]);

  const login = useCallback(async (username: string, password: string) => {
    const data = await api.post<{ user: CurrentUser; permissions: string[] }>('/auth/login', { username, password });
    setUser(data.user);
    setPermissions(data.permissions ?? []);
    void hydrateUiSettings();
    try {
      const me = await api.get<{ roleLabel: string }>('/auth/me');
      setRoleLabel(me.roleLabel);
    } catch {
      /* ignore */
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setUser(null);
      setPermissions([]);
    }
  }, []);

  const can = useCallback((perm: string) => permissions.includes(perm), [permissions]);

  const value = useMemo(
    () => ({ user, roleLabel, permissions, loading, login, logout, can, refresh: loadMe }),
    [user, roleLabel, permissions, loading, login, logout, can, loadMe],
  );

  if (loading) {
    return (
      <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
        <Spin size="large" />
        <span style={{ color: 'rgba(0,0,0,0.45)' }}>正在加载…</span>
      </div>
    );
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内部使用');
  return ctx;
}
