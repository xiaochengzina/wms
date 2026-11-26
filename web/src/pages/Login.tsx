import { useState } from 'react';
import { App as AntApp, Button, Flex, Form, Input, Typography, theme } from 'antd';
import {
  DatabaseOutlined,
  FieldTimeOutlined,
  HistoryOutlined,
  LaptopOutlined,
  LockOutlined,
  ScanOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useAuth } from '../auth';
import { useIsMobile } from '../hooks/useIsMobile';
import { useVersion } from '../version';
import { BRAND } from '../theme';

const FEATURES = [
  { icon: <ScanOutlined />, title: '序列号级库存', desc: '每一台笔记本全程可追溯' },
  { icon: <DatabaseOutlined />, title: '库位热力分布', desc: '扫一下，立刻知道机器在哪' },
  { icon: <FieldTimeOutlined />, title: '借还闭环管理', desc: '外借逾期自动提醒' },
  { icon: <HistoryOutlined />, title: '出入库流水', desc: '单据、审计、一键导出' },
];

export default function Login() {
  const { login } = useAuth();
  const { message } = AntApp.useApp();
  const { token } = theme.useToken();
  const [loading, setLoading] = useState(false);
  const isMobile = useIsMobile();
  const version = useVersion();

  const onFinish = async (values: { username: string; password: string }) => {
    setLoading(true);
    try {
      await login(values.username, values.password);
      message.success('登录成功');
    } catch (err) {
      message.error((err as Error).message ?? '登录失败');
    } finally {
      setLoading(false);
    }
  };

  const brandPanel = (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        padding: '48px 56px',
        color: '#fff',
        background: `linear-gradient(150deg, ${BRAND.siderFrom} 0%, ${BRAND.siderMid} 45%, ${BRAND.siderWide} 100%)`,
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* 装饰层：光晕 + 网格 */}
      <div
        style={{
          position: 'absolute',
          width: 560,
          height: 560,
          right: -160,
          top: -160,
          borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(22,119,255,0.45), transparent 65%)',
          filter: 'blur(4px)',
          pointerEvents: 'none',
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.045) 1px, transparent 1px)',
          backgroundSize: '44px 44px',
          maskImage: 'radial-gradient(ellipse at 30% 20%, #000 0%, transparent 70%)',
          WebkitMaskImage: 'radial-gradient(ellipse at 30% 20%, #000 0%, transparent 70%)',
          pointerEvents: 'none',
        }}
      />

      <Flex align="center" gap={14} style={{ position: 'relative' }}>
        <span className="wms-logo-badge" style={{ width: 44, height: 44, fontSize: 24, borderRadius: 14 }}>
          <LaptopOutlined />
        </span>
        <div>
          <div style={{ fontSize: 19, fontWeight: 600, letterSpacing: 1 }}>笔记本仓库管理系统</div>
          <div style={{ fontSize: 12, letterSpacing: 3, color: 'rgba(255,255,255,0.45)' }}>
            LAPTOP WAREHOUSE · WMS
          </div>
        </div>
      </Flex>

      <div style={{ position: 'relative' }}>
        <Typography.Title level={2} style={{ color: '#fff', fontSize: 34, lineHeight: 1.35, maxWidth: 460 }}>
          让每一台机器
          <br />
          都在该在的位置
        </Typography.Title>
        <div style={{ marginTop: 36, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '22px 28px', maxWidth: 560 }}>
          {FEATURES.map((f) => (
            <Flex key={f.title} gap={12} align="flex-start">
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 36,
                  height: 36,
                  flex: 'none',
                  borderRadius: 10,
                  fontSize: 17,
                  color: BRAND.primaryLight,
                  background: 'rgba(22,119,255,0.16)',
                  border: '1px solid rgba(105,177,255,0.25)',
                }}
              >
                {f.icon}
              </span>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.5 }}>{f.title}</div>
                <div style={{ fontSize: 12, lineHeight: 1.6, color: 'rgba(255,255,255,0.55)' }}>{f.desc}</div>
              </div>
            </Flex>
          ))}
        </div>
      </div>

      <div style={{ position: 'relative', fontSize: 12, color: 'rgba(255,255,255,0.4)', letterSpacing: 0.5 }}>
        {version ? `WMS v${version}` : ''} · 局域网多端协同 · 扫码即查
      </div>
    </div>
  );

  const formPanel = (
    <div
      style={{
        width: isMobile ? '100%' : 460,
        flex: isMobile ? 1 : 'none',
        minWidth: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: isMobile ? '24px 20px' : 48,
        background: token.colorBgContainer,
        position: 'relative',
      }}
    >
      <div style={{ width: '100%', maxWidth: 340 }}>
        {isMobile && (
          <Flex align="center" gap={10} style={{ marginBottom: 28, justifyContent: 'center' }}>
            <span className="wms-logo-badge" style={{ background: BRAND.primary }}>
              <LaptopOutlined />
            </span>
            <Typography.Title level={4} style={{ margin: 0 }}>
              笔记本仓库管理系统
            </Typography.Title>
          </Flex>
        )}
        <Typography.Title level={3} style={{ marginBottom: 4 }}>
          欢迎回来
        </Typography.Title>
        <Typography.Text type="secondary">登录后可进行出入库、盘点与查询</Typography.Text>

        <Form layout="vertical" size="large" style={{ marginTop: 28 }} onFinish={onFinish} autoComplete="on">
          <Form.Item name="username" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input prefix={<UserOutlined style={{ color: token.colorTextQuaternary }} />} placeholder="用户名" autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password
              prefix={<LockOutlined style={{ color: token.colorTextQuaternary }} />}
              placeholder="密码"
              autoComplete="current-password"
            />
          </Form.Item>
          <Form.Item style={{ marginBottom: 16 }}>
            <Button type="primary" htmlType="submit" block loading={loading}>
              登 录
            </Button>
          </Form.Item>
        </Form>

        <Typography.Paragraph type="secondary" style={{ fontSize: 12, textAlign: 'center', marginBottom: 0 }}>
          局域网内其它电脑请用 <b>http://服务器IP</b> 访问（端口见服务器启动窗口）
        </Typography.Paragraph>
      </div>
    </div>
  );

  return (
    <div style={{ minHeight: '100vh', display: 'flex', background: token.colorBgContainer }}>
      {!isMobile && brandPanel}
      {formPanel}
    </div>
  );
}
