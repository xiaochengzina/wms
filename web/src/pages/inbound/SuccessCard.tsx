/**
 * 入库成功后的那张绿卡：放哪一格、贴什么标签，都在这一屏说完。
 *
 * 从 `InboundPanels.tsx` 拆出来（那张卡 72 行，加上其余四张把文件顶过 400 行软上限）。
 * 拆的依据是可见块：这张卡是"成功后"才出现，另外几张是"提交前"的输入与说明，
 * 生命周期不同，改一边不该滚过另一边。
 */
import { Button, Card, Col, Flex, Row, Tag, Typography, theme } from 'antd';
import { CheckCircleFilled, PrinterOutlined } from '@ant-design/icons';
import { LABEL, type LabelData } from '../../label';
import SerialLabel from '../../components/SerialLabel';
import { SnText } from '../../ui/Bits';
import AutoDismiss from '../../ui/AutoDismiss';
import type { QuickResult } from './types';

export function SuccessCard({
  result,
  labelData,
  onPrint,
  onDismiss,
}: {
  result: QuickResult;
  labelData: LabelData | null;
  onPrint: () => void;
  onDismiss: () => void;
}) {
  const { token } = theme.useToken();
  return (
    <Card
      className="wms-card"
      style={{ border: `1px solid ${token.colorSuccessBorder}`, background: token.colorSuccessBg, marginBottom: 16 }}
      styles={{ body: { padding: 20 } }}
    >
      <Row gutter={[16, 16]} align="middle">
        <Col xs={24} lg={16}>
          <Flex align="flex-start" gap={14}>
            <CheckCircleFilled style={{ color: token.colorSuccess, fontSize: 30, marginTop: 2 }} />
            <Flex vertical gap={6} style={{ flex: 1, minWidth: 0 }}>
              <Flex align="center" justify="space-between" gap={10}>
              <Typography.Text strong style={{ fontSize: 15 }}>
                已入库 · 单据 <span className="wms-num">{result.orderNo}</span>
                {result.createdProduct && (
                  <Tag color="blue" style={{ marginLeft: 8 }}>
                    新建了型号
                  </Tag>
                )}
              </Typography.Text>
              {/* 环跟着标题走，不浮在卡片右上角：右边那一栏是标签预览，压上去就挡住了二维码 */}
              <AutoDismiss onDismiss={onDismiss} />
              </Flex>
              {result.location ? (
                <div>
                  <Typography.Text>请放到库位</Typography.Text>
                  <span
                    className="wms-num"
                    style={{ fontSize: 26, fontWeight: 800, color: token.colorPrimary, margin: '0 8px', verticalAlign: -2 }}
                  >
                    {result.location.code}
                  </span>
                  <Typography.Text type="secondary">（{result.location.name}）</Typography.Text>
                </div>
              ) : (
                /* 未归位入库（只有打开那个开关才可能走到这里）：不能显示"请放到库位 （空）"，
                   那会让人以为系统没算出格子，而事实是这台还没决定放哪 */
                <div>
                  <Tag color="orange">未归位</Tag>
                  <Typography.Text type="secondary">这台还没定格子，之后在「库位管理」里摆架</Typography.Text>
                </div>
              )}
              <Typography.Text type="secondary">
                {result.model} · <SnText value={result.sn} />
              </Typography.Text>
              <Flex gap={12} align="center" wrap style={{ marginTop: 6 }}>
                <Button icon={<PrinterOutlined />} onClick={onPrint}>
                  重新打印标签
                </Button>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  标签纸 {LABEL.widthMm}×{LABEL.heightMm}mm 热敏（打印时纸张选 {LABEL.widthMm}×{LABEL.heightMm}
                  mm，方向会自动横向；显示纵向说明纸张还没选对）
                </Typography.Text>
              </Flex>
            </Flex>
          </Flex>
        </Col>
        <Col xs={24} lg={8}>
          <Flex justify="center">
            <SerialLabel data={labelData!} />
          </Flex>
        </Col>
      </Row>
    </Card>
  );
}
