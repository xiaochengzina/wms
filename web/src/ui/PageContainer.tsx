import React from 'react';
import { Flex, Typography } from 'antd';

/**
 * 页面容器 —— 所有业务页面的唯一外壳。
 * 规范：标题 20/600，说明文字 secondary，右侧放页面级操作按钮。
 * 页面内容不要再自己写 padding / 背景 / 标题。
 */
export default function PageContainer({
  title,
  desc,
  extra,
  children,
}: {
  title: React.ReactNode;
  desc?: React.ReactNode;
  extra?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="wms-page">
      <Flex align="flex-start" justify="space-between" gap={16} wrap style={{ marginBottom: 20 }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0, fontSize: 20, lineHeight: 1.5 }}>
            {title}
          </Typography.Title>
          {desc && (
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              {desc}
            </Typography.Text>
          )}
        </div>
        {extra && (
          <Flex gap={8} wrap="nowrap">
            {extra}
          </Flex>
        )}
      </Flex>
      {children}
    </div>
  );
}
