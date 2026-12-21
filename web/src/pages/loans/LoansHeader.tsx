/**
 * 待还清单顶部的两张卡（从 `Loans.tsx` 原样搬出，标题、单位、文案一字未改）：
 * 六格汇总 + 关键词/到期情况筛选。
 */
import { Button, Card, Col, Flex, Form, Input, Row, Select, Tooltip, Typography, theme } from 'antd';
import { CameraOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import { StatCard } from '../../ui/Bits';
import { unwrapScan } from '@shared/label-payload';
import { INITIAL, type Filters, type LoanSummary } from './types';

export function SummaryCards({ summary, loading }: { summary: LoanSummary | undefined; loading: boolean }) {
  const { token } = theme.useToken();
  return (
    <Row gutter={[16, 16]}>
      <Col xs={12} md={8} xl={4}>
        <StatCard title="外借未还" value={summary?.total ?? 0} suffix="台" hint="借出 + 送修" loading={loading} />
      </Col>
      <Col xs={12} md={8} xl={4}>
        <StatCard title="借出中" value={summary?.loaned ?? 0} suffix="台" hint="走「借出归还」入库" loading={loading} />
      </Col>
      <Col xs={12} md={8} xl={4}>
        <StatCard title="送修中" value={summary?.repair ?? 0} suffix="台" hint="走「维修返库」入库" loading={loading} />
      </Col>
      <Col xs={12} md={8} xl={4}>
        <StatCard
          title="已逾期"
          value={summary?.overdue ?? 0}
          suffix="台"
          hint="优先催还"
          accent={(summary?.overdue ?? 0) > 0 ? token.colorError : undefined}
          loading={loading}
        />
      </Col>
      <Col xs={12} md={8} xl={4}>
        <StatCard
          title="3 天内到期"
          value={summary?.dueSoon ?? 0}
          suffix="台"
          hint="含今天到期"
          accent={(summary?.dueSoon ?? 0) > 0 ? token.colorWarning : undefined}
          loading={loading}
        />
      </Col>
      <Col xs={12} md={8} xl={4}>
        <StatCard title="未设应还日" value={summary?.noDueDate ?? 0} suffix="台" hint="建议续借补上日期" loading={loading} />
      </Col>
    </Row>
  );
}

export function FilterCard({
  form,
  summary,
  fetching,
  loading,
  onScan,
  onFinish,
  onReset,
}: {
  form: FormInstance<Filters>;
  summary: LoanSummary | undefined;
  fetching: boolean;
  loading: boolean;
  onScan: () => void;
  onFinish: (v: Filters) => void;
  onReset: () => void;
}) {
  const { token } = theme.useToken();
  return (
    <Card className="wms-card" style={{ marginTop: 16 }} styles={{ body: { paddingBottom: 12 } }}>
      <Form form={form} layout="vertical" initialValues={INITIAL} onFinish={onFinish}>
        <Row gutter={[16, 0]}>
          <Col xs={24} md={14} lg={10}>
            <Form.Item name="q" label="关键词">
              <Input autoComplete="off"
                // 带 suffix 时 style 落在 affix wrapper 上，会被按钮撑高，锁回 controlHeight
                style={{ height: token.controlHeight }}
                allowClear
                prefix={<SearchOutlined />}
                placeholder="序列号 / 型号 / 客户，留空查全部"
                // 扫码枪扫完会带一个回车：扫到自家标签的混淆码时先换成序列号再提交，
                // 其余内容原样放过（这里同时能搜型号与客户名，不能按"不像序列号"拦下）
                onPressEnter={(e) => {
                  const v = unwrapScan(e.currentTarget.value);
                  if (v !== e.currentTarget.value) form.setFieldValue('q', v);
                  form.submit();
                }}
                suffix={
                  <Tooltip title="相机扫码">
                    <Button
                      type="text"
                      size="small"
                      aria-label="待还清单相机扫码"
                      icon={<CameraOutlined />}
                      style={{ width: 28, height: 28, padding: 0 }}
                      onClick={onScan}
                    />
                  </Tooltip>
                }
              />
            </Form.Item>
          </Col>
          <Col xs={12} md={6} lg={4}>
            <Form.Item name="overdue" label="到期情况">
              <Select
                options={[
                  { value: '', label: '全部机器' },
                  { value: '1', label: '只看逾期' },
                ]}
              />
            </Form.Item>
          </Col>
        </Row>
        <Flex gap={12} align="center" wrap>
          <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={fetching && !loading}>
            查询
          </Button>
          <Button icon={<ReloadOutlined />} onClick={onReset}>
            重置
          </Button>
          {summary && (
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              共 <b className="wms-num">{summary.total}</b> 台在外，其中逾期{' '}
              <b className="wms-num" style={{ color: summary.overdue > 0 ? token.colorError : undefined }}>
                {summary.overdue}
              </b>{' '}
              台
            </Typography.Text>
          )}
        </Flex>
      </Form>
    </Card>
  );
}
