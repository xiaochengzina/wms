import { useState } from 'react';
import { Button, Card, Form, Input, Typography, App as AntApp } from 'antd';
import { LaptopOutlined, LockOutlined, UserOutlined } from '@ant-design/icons';
import { useAuth } from '../auth';
import { useVersion } from '../version';

export default function Login() {
  const { login } = useAuth();
  const { message } = AntApp.useApp();
  const [loading, setLoading] = useState(false);
  const version = useVersion();

  const onFinish = async (values: { username: string; password: string }) => {
    setLoading(true);
    try {
      await login(values.username, values.password);
      message.success('登录成功');
    } catch (err: any) {
      message.error(err.message ?? '登录失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'linear-gradient(135deg, #001529 0%, #10345e 55%, #1668dc 140%)',
      }}
    >
      <Card
        style={{ width: '100%', maxWidth: 400, margin: '0 16px', boxShadow: '0 12px 40px rgba(0,0,0,0.28)', borderRadius: 10 }}
        styles={{ body: { padding: '36px 32px 28px' } }}
      >
        <div style={{ textAlign: 'center', marginBottom: 28 }}>
          <div
            style={{
              width: 52,
              height: 52,
              borderRadius: 12,
              background: '#1668dc',
              color: '#fff',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 26,
              marginBottom: 12,
            }}
          >
            <LaptopOutlined />
          </div>
          <Typography.Title level={3} style={{ marginBottom: 4 }}>
            笔记本仓库管理系统
          </Typography.Title>
          <Typography.Text type="secondary">序列号级库存 · 出入库 · 借还追溯</Typography.Text>
        </div>

        <Form layout="vertical" onFinish={onFinish} size="large" autoComplete="on">
          <Form.Item name="username" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input prefix={<UserOutlined />} placeholder="用户名" autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password prefix={<LockOutlined />} placeholder="密码" autoComplete="current-password" />
          </Form.Item>
          <Form.Item style={{ marginBottom: 8 }}>
            <Button type="primary" htmlType="submit" block loading={loading}>
              登 录
            </Button>
          </Form.Item>
        </Form>

        <Typography.Paragraph type="secondary" style={{ fontSize: 12, textAlign: 'center', marginBottom: 0 }}>
          局域网内其它电脑请用 <b>http://服务器IP</b> 访问【端口见服务器启动窗口】
        </Typography.Paragraph>
      </Card>

      {version && (
        <div
          style={{
            position: 'fixed',
            bottom: 16,
            left: 0,
            right: 0,
            textAlign: 'center',
            color: 'rgba(255,255,255,0.45)',
            fontSize: 12,
            letterSpacing: 0.5,
          }}
        >
          v{version}
        </div>
      )}
    </div>
  );
}
