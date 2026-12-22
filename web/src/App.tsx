import React from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Button, Result } from 'antd';
import { useAuth } from './auth';
import ErrorBoundary from './components/ErrorBoundary';
import AppShell, { NAV, type NavKey } from './ui/AppShell';
import Login from './pages/Login';
import Decode from './pages/Decode';
import Screen from './pages/Screen';
import Inbound from './pages/Inbound';
import Outbound from './pages/Outbound';
import Query from './pages/Query';
import Machine from './pages/Machine';
import Loans from './pages/Loans';
import Locations from './pages/Locations';
import Stocktake from './pages/Stocktake';
import Settings from './pages/Settings';
import History from './pages/History';
import DataTable from './pages/DataTable';
import ModelStats from './pages/ModelStats';
import Users from './pages/Users';
import Customers from './pages/Customers';
import type { Permission } from '@shared/constants';

/** 权限守卫：直达 URL 时给出明确的 403，而不是空白或报错 */
function RequirePerm({ perm, children }: { perm: Permission; children: React.ReactNode }) {
  const { can } = useAuth();
  if (!can(perm)) {
    return (
      <Result
        status="403"
        title="无访问权限"
        subTitle="当前账号的角色没有该页面的权限，请联系管理员。"
      />
    );
  }
  return <>{children}</>;
}

const PAGES: Record<NavKey, React.ComponentType> = {
  '/screen': Screen,
  '/inbound': Inbound,
  '/outbound': Outbound,
  '/query': Query,
  '/machine': Machine,
  '/loans': Loans,
  '/locations': Locations,
  '/stocktake': Stocktake,
  '/history': History,
  '/models': ModelStats,
  '/table': DataTable,
  '/users': Users,
  '/customers': Customers,
  '/settings': Settings,
};

function Shell() {
  const location = useLocation();
  const navigate = useNavigate();
  const matched = NAV.find((n) => location.pathname.startsWith(n.key));

  if (!matched) {
    return (
      <AppShell>
        <Result
          status="404"
          title="页面不存在"
          subTitle={`路径 ${location.pathname} 没有对应的页面`}
          extra={
            <Button type="primary" onClick={() => navigate('/screen')}>
              返回库存大屏
            </Button>
          }
        />
      </AppShell>
    );
  }

  const Page = PAGES[matched.key];
  return (
    <AppShell>
      <ErrorBoundary key={matched.key}>
        <RequirePerm perm={matched.perm}>
          <Page />
        </RequirePerm>
      </ErrorBoundary>
    </AppShell>
  );
}

/**
 * 不需要登录就能打开的路径。
 * 标签解码页给"拿着手机扫标签"的人用，他们不会先有一个仓库账号；
 * 这一页只把码本身解出来，不读任何库存数据，所以没有可越权的东西。
 */
const PUBLIC_PATHS = ['/decode'];

export default function App() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  if (PUBLIC_PATHS.includes(pathname)) return <Decode />;
  if (!user) return <Login />;
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/screen" replace />} />
      <Route path="*" element={<Shell />} />
    </Routes>
  );
}
