import React from 'react';
import { Button, Card, Flex, Typography } from 'antd';
import { ExclamationCircleOutlined, ReloadOutlined } from '@ant-design/icons';

interface State {
  error: Error | null;
}

/** 路由级错误兜底：出错不再白屏，给出可操作的恢复入口 */
export default class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Card className="wms-card" style={{ maxWidth: 560, margin: '80px auto' }}>
        <Flex vertical align="center" gap={12} style={{ padding: '24px 0 8px', textAlign: 'center' }}>
          {/* 类组件拿不到 theme.useToken()，这里只能用字面色值；它就是 antd 的 warning 色 */}
          <ExclamationCircleOutlined style={{ fontSize: 40, color: '#faad14' }} />
          <Typography.Title level={4} style={{ margin: 0 }}>
            页面出了点问题
          </Typography.Title>
          <Typography.Text type="secondary">{error.message || '未知错误'}</Typography.Text>
          <Button type="primary" icon={<ReloadOutlined />} onClick={() => this.setState({ error: null })}>
            重试
          </Button>
          <Typography.Link onClick={() => window.location.reload()}>刷新整个页面</Typography.Link>
        </Flex>
      </Card>
    );
  }
}
