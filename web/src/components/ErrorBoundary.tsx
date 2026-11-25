import React from 'react';
import { Button, Result, Typography } from 'antd';

interface State {
  error: Error | null;
}

/**
 * 全局错误边界。
 *
 * 没有它的时候，任何一个组件渲染抛错都会白屏整页 —— 用户只能刷新，
 * 而且不知道发生了什么。正式系统必须把故障"关在一个页面里"：
 * 出错只显示这一块，给出刷新和重试出口，并把错误留在控制台供排查。
 */
export default class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // 留给控制台/以后接监控
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <Result
        status="error"
        title="这个页面出错了"
        subTitle={
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            数据不会因此损坏（所有写操作都在服务端事务里完成）。可以刷新重试，持续出错请把下面的信息发给管理员。
          </Typography.Text>
        }
        extra={
          <div style={{ maxWidth: 720, margin: '0 auto' }}>
            <Button type="primary" onClick={() => this.setState({ error: null })}>
              重试这一页
            </Button>
            <Button style={{ marginLeft: 8 }} onClick={() => window.location.reload()}>
              刷新整个页面
            </Button>
            <pre
              style={{
                marginTop: 16,
                textAlign: 'left',
                fontSize: 12,
                color: '#999',
                background: '#fafafa',
                padding: 12,
                borderRadius: 6,
                maxHeight: 160,
                overflow: 'auto',
              }}
            >
              {String(this.state.error?.message ?? this.state.error)}
            </pre>
          </div>
        }
      />
    );
  }
}
