/**
 * 大屏的四张核心指标卡（从 `Screen.tsx` 原样搬出，标题、单位、说明文案一字未改）。
 *
 * 通栏一行四张而不是 2×2 是有意为之：拆出今日卡后右侧放不下，见 `Screen.tsx` 里那行注释。
 */
import { Card, Col, Flex, Row, Skeleton, Typography, theme } from 'antd';
import {
  DatabaseOutlined,
  FieldTimeOutlined,
  LaptopOutlined,
  PayCircleOutlined,
} from '@ant-design/icons';
import { CHART_COLORS } from '../../theme';
import type { ScreenData } from '../../types';

export default function StatCards({
  totals,
  modelsTotal,
}: {
  totals: ScreenData['totals'] | undefined;
  modelsTotal: number;
}) {
  const { token } = theme.useToken();

  return (
    <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
      {(
        [
          {
            title: '在库机器',
            value: totals?.qty,
            prefix: undefined,
            suffix: '台',
            icon: <DatabaseOutlined />,
            color: CHART_COLORS[0],
            hint: '当前状态为「在库」的序列号总数',
          },
          {
            title: '在库货值',
            value: totals ? (totals.valueCents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : undefined,
            prefix: '¥',
            suffix: '元',
            icon: <PayCircleOutlined />,
            color: CHART_COLORS[2],
            hint: '按各机入库成本合计',
          },
          {
            title: '在库机型',
            value: totals?.productKinds,
            prefix: undefined,
            suffix: '种',
            icon: <LaptopOutlined />,
            color: CHART_COLORS[4],
            hint: modelsTotal > 0 ? `细分配置 ${modelsTotal} 种` : '含不同 CPU / 显卡配置',
          },
          {
            title: '外借未还',
            value: totals?.loaned,
            prefix: undefined,
            suffix: '台',
            icon: <FieldTimeOutlined />,
            color: (totals?.loaned ?? 0) > 0 ? token.colorWarning : CHART_COLORS[1],
            hint: '借出 + 送修，需走归还流程',
          },
        ] as const
      ).map((k) => (
        <Col xs={12} lg={6} key={k.title}>
          <Card className="wms-card" styles={{ body: { padding: 18 } }} style={{ height: '100%' }}>
            <Flex align="center" gap={8}>
              <span style={{ color: k.color, fontSize: 18 }}>{k.icon}</span>
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                {k.title}
              </Typography.Text>
            </Flex>
            {totals === undefined ? (
              <Skeleton active paragraph={false} title={{ width: '50%' }} style={{ marginTop: 12 }} />
            ) : (
              <div className="wms-num" style={{ marginTop: 6, fontSize: 26, fontWeight: 600, whiteSpace: 'nowrap' }}>
                {k.prefix ?? ''}
                {k.value ?? 0}
                <span style={{ fontSize: 13, fontWeight: 400, color: 'rgba(0,0,0,0.45)', marginLeft: 5 }}>
                  {k.suffix}
                </span>
              </div>
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {k.hint}
            </Typography.Text>
          </Card>
        </Col>
      ))}
    </Row>
  );
}
