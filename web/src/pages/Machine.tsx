/**
 * 单据中心：一台机器经历了什么，一条线看完。
 *
 * 为什么单独一页：流水接口 `/stock/serial/:sn` 早就写好了（注释里就叫"售后追溯的核心接口"），
 * 但界面上没有任何地方用它 —— 于是"这台机器去年借给过谁、什么时候返修回来、中间搬过几次架子"
 * 只能靠人分别在库位查询、出入库记录、待还清单里翻。
 *
 * 补打标签的入口也搬到这里来了：标签掉了磨损了，本来就是"拿着号来找这台机器"的动作，
 * 和这一页是同一件事。顶栏那个全局入口已移除（批量补打仍然支持，见页底的入口）。
 */
import { useMemo, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Descriptions,
  Empty,
  Flex,
  Input,
  Row,
  Space,
  Spin,
  Tag,
  theme,
  Timeline,
  Tooltip,
  Typography,
} from 'antd';
import { CameraOutlined, PrinterOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDateTime } from '../api';
import type { MachineRecord } from '../types';
import { BIZ_TYPE_LABELS, SERIAL_STATUS } from '@shared/constants';
import { specLine } from '@shared/spec';
import { stockKey } from '../queryKeys';
import { useLabelPrint, labelOfSerial } from '../labelPrint';
import { parseSn } from '../utils';
import { EmptyCell, Money, SerialStatusTag, SnText } from '../ui/Bits';
import PageContainer from '../ui/PageContainer';
import CameraScanner from '../components/CameraScanner';
import LabelReprintButton from '../components/LabelReprintButton';

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace" };

/** 履历里的一条：流水和库位移动是两种东西，合成一条时间线看，但类型要分得清 */
type Event =
  | { kind: 'ledger'; at: string; label: string; bizNo: string | null; where: string; who: string; remark: string | null }
  | { kind: 'move'; at: string; label: string; bizNo: null; where: string; who: string; remark: null };

export default function Machine() {
  const { message } = AntApp.useApp();
  const { token } = theme.useToken();
  const { printLabels, printing } = useLabelPrint();
  const [snText, setSnText] = useState('');
  const [sn, setSn] = useState('');
  const [recent, setRecent] = useState<string[]>([]);
  const [scanOpen, setScanOpen] = useState(false);

  const q = useQuery({
    queryKey: stockKey('machine', sn),
    queryFn: () => api.get<MachineRecord>(`/stock/serial/${encodeURIComponent(sn)}`),
    enabled: sn.length > 0,
    // 机器档案会被别人的操作改动，缓存久了看到的是旧履历
    staleTime: 5_000,
    retry: 0,
  });

  const r = q.data;

  const events = useMemo<Event[]>(() => {
    if (!r) return [];
    const ledgers: Event[] = (r.timeline ?? []).map((l) => ({
      kind: 'ledger',
      at: l.at,
      // 翻不出中文名时原样显示并标出来，别让人对着一串英文猜（也比静默显示空白诚实）
      label: BIZ_TYPE_LABELS[l.bizType as keyof typeof BIZ_TYPE_LABELS] ?? `未登记的流水类型 ${l.bizType}`,
      bizNo: l.bizNo,
      where: l.warehouse,
      who: l.operator,
      // 流水的 remark 常常就是事件名本身（"送修"、"采购入库"），重复一遍只是噪音
      remark: l.remark && l.remark !== BIZ_TYPE_LABELS[l.bizType as keyof typeof BIZ_TYPE_LABELS] ? l.remark : null,
    }));
    const moves: Event[] = (r.moves ?? []).map((m) => ({
      kind: 'move',
      at: m.at,
      label: '库位移动',
      bizNo: null,
      where: `${m.fromCode || '未归位'} → ${m.toCode}`,
      who: m.operatorName,
      remark: null,
    }));
    return [...ledgers, ...moves].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }, [r]);

  const lookup = (value: string) => {
    const only = parseSn(value)[0];
    if (!only) {
      message.warning('请先扫描或输入序列号');
      return;
    }
    setSnText(only);
    setSn(only);
    setRecent((prev) => [only, ...prev.filter((x) => x !== only)].slice(0, 8));
  };

  const printOne = () => {
    if (!r) return;
    printLabels([labelOfSerial(r)]);
  };

  return (
    <PageContainer title="单据中心" desc="按序列号查一台机器的完整履历，并在这里补打标签">
      <Card className="wms-card">
        <Row gutter={[12, 12]} align="bottom">
          <Col xs={24} md={12} lg={8}>
            <Input
              // 带 suffix 时 style 落在 affix wrapper 上，而 wrapper 会被按钮撑高，
              // 所以显式锁回 token.controlHeight（同入库页那条的坑）
              style={{ ...MONO, height: token.controlHeight }}
              size="large"
              placeholder="扫码枪扫一下，或输入 / 粘贴序列号"
              prefix={<SearchOutlined style={{ color: token.colorTextQuaternary }} />}
              value={snText}
              allowClear
              autoFocus
              onChange={(e) => setSnText(e.target.value)}
              onPressEnter={() => lookup(snText)}
              suffix={
                <Tooltip title="相机扫码">
                  <Button
                    type="text"
                    aria-label="单据中心相机扫码"
                    icon={<CameraOutlined />}
                    style={{ width: 28, height: 28, padding: 0 }}
                    onClick={() => setScanOpen(true)}
                  />
                </Tooltip>
              }
            />
          </Col>
          <Col xs={24} md={12} lg={8}>
            <Space wrap size={6}>
              <Button type="primary" icon={<SearchOutlined />} onClick={() => lookup(snText)} loading={q.isFetching}>
                查履历
              </Button>
              {sn && (
                <Button icon={<ReloadOutlined />} onClick={() => q.refetch()} loading={q.isFetching}>
                  刷新
                </Button>
              )}
            </Space>
          </Col>
        </Row>
        {recent.length > 0 && (
          <Flex wrap gap={6} style={{ marginTop: 12 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              最近查过
            </Typography.Text>
            {recent.map((x) => (
              <Tag key={x} style={{ cursor: 'pointer' }} onClick={() => lookup(x)}>
                {x}
              </Tag>
            ))}
          </Flex>
        )}
      </Card>

      {!sn && !q.isFetching && (
        <Card className="wms-card" style={{ marginTop: 16 }}>
          <Empty description="扫一下或输入序列号，这台机器的入库、出库、归还、返修、移库、撤销会按时间排在这里" />
        </Card>
      )}

      {q.isFetching && !r && (
        <Card className="wms-card" style={{ marginTop: 16 }}>
          <Flex justify="center" style={{ padding: 24 }}>
            <Spin />
          </Flex>
        </Card>
      )}

      {q.isError && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 16 }}
          title="这台机器查不到"
          description={
            <>
              序列号 <b className="wms-num">{sn}</b> ：{(q.error as Error)?.message || '请核对是否扫错或漏了字符'}。
              系统里查不到的号，标签也不能补打。
            </>
          }
        />
      )}

      {r && (
        <>
          <Card
            className="wms-card"
            style={{ marginTop: 16 }}
            title={`机器档案 · ${r.sn}`}
            extra={
              <Button icon={<PrinterOutlined />} onClick={printOne} disabled={printing} loading={printing}>
                打印这张标签
              </Button>
            }
          >
            <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} bordered>
              <Descriptions.Item label="状态">
                <SerialStatusTag status={r.status} />
              </Descriptions.Item>
              <Descriptions.Item label="型号">{r.product?.name || <EmptyCell />}</Descriptions.Item>
              <Descriptions.Item label="配置">{specLine(r.product) || <EmptyCell />}</Descriptions.Item>
              <Descriptions.Item label="仓库">{r.warehouse?.name ?? <EmptyCell />}</Descriptions.Item>
              <Descriptions.Item label="库位">{r.location ? `${r.location.code} ${r.location.name}` : '未归位'}</Descriptions.Item>
              <Descriptions.Item label="入库成本">
                <Money cents={r.costCents} />
              </Descriptions.Item>
              <Descriptions.Item label="入库日期">{fmtDateTime(r.inboundAt) || <EmptyCell />}</Descriptions.Item>
              <Descriptions.Item label="入库人">{r.handler || <EmptyCell />}</Descriptions.Item>
              <Descriptions.Item label="当前单据">{r.inboundOrderNo ? <Typography.Text copyable={{ text: r.inboundOrderNo }}>{r.inboundOrderNo}</Typography.Text> : <EmptyCell />}</Descriptions.Item>
              {r.remark && <Descriptions.Item label="备注" span={3}>{r.remark}</Descriptions.Item>}
            </Descriptions>

            {r.holder && (
              <Alert
                type="warning"
                showIcon
                style={{ marginTop: 12 }}
                title="这台机器现在不在库里"
                description={
                  <>
                    {r.holder.typeLabel}
                    {r.holder.partner ? <> · 在 <b>{r.holder.partner}</b> 手上</> : null}
                    {r.holder.dueDate ? <> · 应还 {fmtDateTime(r.holder.dueDate).slice(0, 10)}</> : null}
                    <> · 经手单 <Typography.Text copyable>{r.holder.orderNo}</Typography.Text></>
                  </>
                }
              />
            )}
          </Card>

          <Card className="wms-card" style={{ marginTop: 16 }} title={`履历（共 ${events.length} 条）`}>
            {events.length === 0 ? (
              <Empty description="这台机器还没有任何流水" />
            ) : (
              <Timeline
                items={events.map((e) => ({
                  color: e.kind === 'move' ? 'gray' : e.label.includes('撤销') ? 'red' : e.kind === 'ledger' ? 'blue' : 'gray',
                  children: (
                    <Flex vertical gap={2}>
                      <Space wrap size={6}>
                        <b>{e.label}</b>
                        <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12 }}>
                          {fmtDateTime(e.at)}
                        </Typography.Text>
                      </Space>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {e.where}
                        {e.who && e.who !== '-' ? ` · ${e.who}` : ''}
                        {e.bizNo ? (
                          <>
                            {' · '}
                            <Typography.Text copyable={{ text: e.bizNo }} style={{ fontSize: 12 }}>
                              {e.bizNo}
                            </Typography.Text>
                          </>
                        ) : null}
                      </Typography.Text>
                      {e.remark ? <Typography.Text style={{ fontSize: 12 }}>{e.remark}</Typography.Text> : null}
                    </Flex>
                  ),
                }))}
              />
            )}
          </Card>
        </>
      )}

      <Card className="wms-card" style={{ marginTop: 16 }} title="批量补打标签">
        <Flex vertical gap={8}>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            标签掉了或磨损了：逐台扫码（或粘贴多个号），一次打完。查不到的号会单独列出来，不会静默少打。
          </Typography.Text>
          <LabelReprintButton />
        </Flex>
      </Card>

      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="相机扫码（序列号）"
        onDetect={(code) => {
          const hit = parseSn(code)[0];
          if (hit) lookup(hit);
        }}
      />
    </PageContainer>
  );
}
