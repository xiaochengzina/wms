import { useMemo, useState } from 'react';
import { Alert, App as AntApp, Button, Flex, Input, Modal, Table, Tag, Tooltip, Typography } from 'antd';
import { PrinterOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate } from '../api';
import type { SerialItem } from '../types';
import { SERIAL_STATUS } from '@shared/constants';
import { parseSnStrict } from '../utils';
import ScanRejectHint from '../ui/ScanRejectHint';
import { LABEL } from '../label';
import { specLine } from '@shared/spec';
import { EmptyCell, SnText } from '../ui/Bits';
import { useLabelPrint, labelOfSerial } from '../labelPrint';

/**
 * 顶栏的补打标签入口。
 *
 * 标签掉了、磨损了，不用先找到那台机器在哪个库位、再进库位管理勾选：
 * 在任何页面扫一遍序列号就能重打。查得到的号都允许打印（已售/借出的机器也可能要补标签），
 * 只有系统里查不到的会挑出来提醒。
 */
export default function LabelReprintButton() {
  const { message } = AntApp.useApp();
  const { printLabels, printing } = useLabelPrint();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');

  const { sns, rejected } = useMemo(() => parseSnStrict(text), [text]);
  const resolve = useQuery({
    queryKey: ['label-reprint', sns],
    queryFn: () =>
      api
        .post<{ items: (SerialItem & { found: boolean })[] }>('/stock/resolve', { sns })
        .catch((err) => {
          message.error((err as Error).message);
          throw err;
        }),
    enabled: open && sns.length > 0,
    staleTime: 5_000,
    retry: 0,
  });

  const rows = resolve.data?.items ?? [];
  const printable = rows.filter((r) => r.found);
  const missing = rows.filter((r) => !r.found).map((r) => r.sn);

  const submit = () => {
    if (resolve.isError) {
      // 不能说"没有可打印的机器"：那会让人以为序列号写错了，其实是没取到数据
      message.error('机器信息没取到，请重试');
      return;
    }
    if (!printable.length) {
      message.warning('没有可打印的机器');
      return;
    }
    printLabels(printable.map(labelOfSerial));
    setOpen(false);
    setText('');
    message.success(`正在打印 ${printable.length} 张标签`);
  };

  return (
    <>
      <Tooltip title="补打标签">
        <Button type="text" aria-label="补打标签" icon={<PrinterOutlined />} onClick={() => setOpen(true)} />
      </Tooltip>

      <Modal
        title="补打标签"
        open={open}
        width={800}
        okText={`打印 ${printable.length} 张`}
        okButtonProps={{ disabled: !printable.length || printing }}
        cancelText="取消"
        destroyOnHidden
        onCancel={() => setOpen(false)}
        onOk={submit}
      >
        <Flex vertical gap={14}>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              序列号（扫码枪连续扫，或粘贴多个）
            </Typography.Text>
            <Input.TextArea autoComplete="off"
              autoFocus
              rows={3}
              className="wms-sn"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="逐台扫码，或粘贴多个序列号（换行 / 空格 / 逗号分隔）"
              style={{ marginTop: 6, fontSize: 14 }}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              已识别 <b className="wms-num">{sns.length}</b> 个号 · 标签 {`${LABEL.widthMm}×${LABEL.heightMm}mm`}
            </Typography.Text>
            <div style={{ marginTop: 8 }}>
              <ScanRejectHint rejected={rejected} />
            </div>
          </div>

          {sns.length > 0 && (
            <Table<SerialItem & { found: boolean }>
              rowKey="sn"
              size="small"
              loading={resolve.isFetching && rows.length === 0}
              dataSource={rows}
              pagination={false}
              scroll={{ y: 240 }}
              columns={[
                { title: '序列号', dataIndex: 'sn', width: 150, render: (v) => <SnText value={v} /> },
                { title: '型号', width: 180, ellipsis: true, render: (_, r) => r.product?.name ?? <EmptyCell /> },
                { title: '配置', width: 200, ellipsis: true, render: (_, r) => specLine(r.product) || <EmptyCell /> },
                { title: '入库日期', dataIndex: 'inboundAt', width: 110, render: (v) => <span className="wms-num">{fmtDate(v)}</span> },
                {
                  title: '状态',
                  width: 100,
                  align: 'center',
                  render: (_, r) =>
                    r.found ? <Tag color={SERIAL_STATUS[r.status]?.color}>{SERIAL_STATUS[r.status]?.label ?? r.status}</Tag> : <Tag color="error">不存在</Tag>,
                },
              ]}
            />
          )}

          {missing.length > 0 && (
            <Alert
              type="warning"
              showIcon
              title={`${missing.length} 个号系统里查不到，不会打印`}
              description={
                <Typography.Text style={{ fontSize: 12 }}>{missing.slice(0, 10).join('、')}{missing.length > 10 ? ' …' : ''}</Typography.Text>
              }
            />
          )}

          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            一批一个打印作业（一次确认框打完整批）；打印对话框里请选标签打印机、纸张 {`${LABEL.widthMm}×${LABEL.heightMm}mm`}、缩放 100%。
          </Typography.Text>
        </Flex>
      </Modal>
    </>
  );
}
