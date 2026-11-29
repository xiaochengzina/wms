/**
 * 归还 / 返库 与 续借 两个弹窗（从 `Loans.tsx` 原样搬出，JSX 与文案一字未改）。
 *
 * `form` 由状态层传进来：默认值是那边两条 useEffect 写的（归还表单要重置、续借要在原应还日期上加 30 天），
 * 而 `onOk` 只是 `form.submit()` —— 把 Form 实例搬进弹窗就得反过来暴露句柄，那是为了搬家新增的机制。
 */
import {
  DatePicker,
  Empty,
  Flex,
  Form,
  Modal,
  Select,
  Typography,
  theme,
} from 'antd';
import type { FormInstance } from 'antd';
import dayjs from 'dayjs';
import { ClockCircleOutlined } from '@ant-design/icons';
import { fmtDate } from '../../api';
import { useIsMobile } from '../../hooks/useIsMobile';
import { LoadError, SnText } from '../../ui/Bits';
import { backVerb, kindLabel, type LoanRow } from './types';

/** 归还 / 返库：后端自动生成并确认一张入库单 */
export function ReturnLoanModal({
  returning,
  form,
  pending,
  locationOptions,
  screenFetching,
  screenIsError,
  screenError,
  screenRefetch,
  inboundTypeLabel,
  onCancel,
  onOk,
  onFinish,
}: {
  returning: LoanRow | null;
  form: FormInstance<{ locationId: string }>;
  pending: boolean;
  locationOptions: { value: string; label: string }[];
  screenFetching: boolean;
  screenIsError: boolean;
  screenError: unknown;
  screenRefetch: () => void;
  inboundTypeLabel: string;
  onCancel: () => void;
  onOk: () => void;
  onFinish: (v: { locationId: string }) => void;
}) {
  const { token } = theme.useToken();
  const isMobile = useIsMobile();
  return (
    <Modal
      title={returning ? `${backVerb(returning.kind)} ${returning.sn}` : '归还机器'}
      open={!!returning}
      onCancel={onCancel}
      onOk={onOk}
      okText={`确认${returning ? backVerb(returning.kind) : '归还'}`}
      confirmLoading={pending}
      width={isMobile ? '92%' : 520}
      destroyOnHidden
    >
      {returning && (
        <Flex vertical gap={12}>
          <Flex vertical gap={2}>
            <Typography.Text strong>
              <SnText value={returning.sn} /> · {kindLabel(returning)}
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              {returning.product?.name ?? '未知型号'}
              {returning.customer ? ` · 借给 ${returning.customer}` : ''}
              {` · 应还 ${returning.dueDate ? fmtDate(returning.dueDate) : '未设置'}`}
            </Typography.Text>
            {returning.overdue && (
              <Typography.Text style={{ color: token.colorError, fontSize: 13 }}>
                这台机器已逾期 {returning.overdueDays} 天，{backVerb(returning.kind)}后清单会自动少一条
              </Typography.Text>
            )}
          </Flex>

          <Form form={form} layout="vertical" onFinish={onFinish}>
            <Form.Item
              name="locationId"
              label={`${backVerb(returning.kind)}到的库位`}
              rules={[{ required: true, message: `请选择${backVerb(returning.kind)}到的库位` }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                loading={screenFetching}
                placeholder={returning.kind === 'REPAIR' ? '选一个返库库位' : '选一个归还库位'}
                options={locationOptions}
                notFoundContent={
                  // 归还弹窗里的库位下拉：取数失败说成"没有可选库位，请先去新建"是最坏的一种误导 ——
                  // 操作员正站在要收机的机器前面，看到这句就会去新建一个重复库位。
                  screenIsError ? (
                    <LoadError error={screenError} onRetry={screenRefetch} retrying={screenFetching} what="库位" />
                  ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可选库位，请先到库位管理新建" />
                  )
                }
              />
            </Form.Item>
          </Form>

          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            <ClockCircleOutlined style={{ marginRight: 6 }} />
            确认后自动生成并确认一张「{inboundTypeLabel}」入库单，机器恢复在库并占用所选库位。
          </Typography.Text>
        </Flex>
      )}
    </Modal>
  );
}

/** 续借：改借出单的应还日期 */
export function ExtendLoanModal({
  extending,
  form,
  pending,
  onCancel,
  onOk,
  onFinish,
}: {
  extending: LoanRow | null;
  form: FormInstance<{ dueDate: dayjs.Dayjs }>;
  pending: boolean;
  onCancel: () => void;
  onOk: () => void;
  onFinish: (v: { dueDate: dayjs.Dayjs }) => void;
}) {
  const isMobile = useIsMobile();
  return (
    <Modal
      title={extending ? `续借 ${extending.sn}` : '续借'}
      open={!!extending}
      onCancel={onCancel}
      onOk={onOk}
      okText="确认续借"
      confirmLoading={pending}
      width={isMobile ? '92%' : 460}
      destroyOnHidden
    >
      {extending && (
        <Flex vertical gap={12}>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {extending.product?.name ?? '未知型号'} · 当前应还日期：
            {extending.dueDate ? fmtDate(extending.dueDate) : '未设置'}
          </Typography.Text>
          <Form form={form} layout="vertical" onFinish={onFinish}>
            <Form.Item
              name="dueDate"
              label="新的应还日期"
              rules={[{ required: true, message: '请选择新的应还日期' }]}
              extra="默认在当前应还日期上加 30 天，可自行调整"
            >
              <DatePicker
                style={{ width: '100%' }}
                placeholder="选择新的应还日期"
                disabledDate={(d) => d.isBefore(dayjs().startOf('day'))}
              />
            </Form.Item>
          </Form>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            送修的机器不能续借，修好后请直接点「返库」。
          </Typography.Text>
        </Flex>
      )}
    </Modal>
  );
}
