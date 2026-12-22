/**
 * 单据中心：一台机器经历了什么，一条线看完。
 *
 * 为什么单独一页：流水接口 `/stock/serial/:sn` 早就写好了（注释里就叫"售后追溯的核心接口"），
 * 但界面上没有任何地方用它 —— 于是"这台机器去年借给过谁、什么时候返修回来、中间搬过几次架子"
 * 只能靠人分别在库位查询、出入库记录、待还清单里翻。
 *
 * 补打标签的入口也搬到这里来了：标签掉了磨损了，本来就是"拿着号来找这台机器"的动作，
 * 和这一页是同一件事。顶栏那个全局入口已移除（批量补打仍然支持，见页底的入口）。
 *
 * 「修改这台机器」也在这里：机器已经入库了还想改配置（32G+1T 改成 16G+512G、改成本、改备注），
 * 只有这一页同时看得见"现在是什么"和"改之前是什么"。SN 不在可改范围（它是实物身份）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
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
  Tooltip,
  Typography,
} from 'antd';
import { CameraOutlined, EditOutlined, PrinterOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, type ApiError } from '../api';
import type { MachineRecord, Options, SerialUndoResult } from '../types';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import { specLine } from '@shared/spec';
import { stockKey } from '../queryKeys';
import { useLabelPrint, labelOfSerial } from '../labelPrint';
import { parseSnStrict } from '../utils';
import { EmptyCell, Money, SerialStatusTag } from '../ui/Bits';
import PageContainer from '../ui/PageContainer';
import CameraScanner from '../components/CameraScanner';
import LabelReprintButton from '../components/LabelReprintButton';
import EditMachineDrawer from './machine/EditMachineDrawer';
import { buildEvents, MachineTimeline } from './machine/MachineTimeline';

const MONO: React.CSSProperties = { fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace" };

export default function Machine() {
  const { message, modal } = AntApp.useApp();
  const { token } = theme.useToken();
  const { can } = useAuth();
  const qc = useQueryClient();
  const { printLabels, printing } = useLabelPrint();
  const [snText, setSnText] = useState('');
  const [sn, setSn] = useState('');
  const [recent, setRecent] = useState<string[]>([]);
  const [scanOpen, setScanOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);

  const q = useQuery({
    queryKey: stockKey('machine', sn),
    queryFn: () => api.get<MachineRecord>(`/stock/serial/${encodeURIComponent(sn)}`),
    enabled: sn.length > 0,
    // 机器档案会被别人的操作改动，缓存久了看到的是旧履历
    staleTime: 5_000,
    retry: 0,
  });

  const r = q.data;
  const canAdjust = can('stock:adjust');

  /** 抽屉里的型号 / CPU / 显卡候选：只在真要改的时候拉（/options 带 5000 条商品） */
  const options = useQuery({
    queryKey: stockKey('options'),
    queryFn: () => api.get<Options>('/options'),
    enabled: editOpen,
    staleTime: 60_000,
    retry: 0,
  });

  const events = useMemo(() => buildEvents(r), [r]);

  const undo = useMutation({
    mutationFn: (batch: string) =>
      api.post<SerialUndoResult>(`/stock/serial/${encodeURIComponent(sn)}/edit/${encodeURIComponent(batch)}/undo`),
    onSuccess: (res) => {
      // 换绑会动两个型号的在库台数，属于"动过库存的写操作"——只刷新这一页不够，
      // 库位查询/大屏/在库机型看到的都是旧数（漏掉不报错，只让人以为数据丢了）
      refreshStockViews(qc);
      message.success(`已退回 ${res.undone}：${res.changes.map((c) => `${c.label} ${c.to}`).join('、')}`);
    },
    // 后端拒得很有信息量（"这批之后又有人把内存改成 16G"），原样弹出来
    onError: (e) => message.error((e as ApiError).message),
  });

  const askUndo = (batch: string) => {
    if (!batch) return;
    modal.confirm({
      title: `退回 ${batch} 这次修改之前的值？`,
      content:
        '这台机器的配置、成本或备注会变回去，同型号的在库台数也跟着变回去（会另记一批，不会抹掉原来那次改动）。'
        + '如果这批之后又有人改过这台机器，系统会拒绝而不是直接覆盖 —— 那种盖掉是没有痕迹的。',
      okText: '确认退回',
      okButtonProps: { danger: true },
      onOk: () => undo.mutateAsync(batch),
    });
  };

  const lookup = (value: string) => {
    const { sns, rejected } = parseSnStrict(value);
    const only = sns[0];
    if (!only) {
      // "框里是空的"与"框里有东西但不是序列号"是两回事，混成一句会让人反复扫同一个错码
      message.warning(rejected.length ? '扫到的内容里没有序列号（不是本系统的标签码，也不像一个序列号）' : '请先扫描或输入序列号');
      return;
    }
    setSnText(only);
    setSn(only);
    // 换一台机器查时把抽屉关掉：里面装的是上一台的值
    setEditOpen(false);
    setRecent((prev) => [only, ...prev.filter((x) => x !== only)].slice(0, 8));
  };

  /**
   * 从「出入库记录」的**库内操作**那一行点「查档案」跳过来时带着 `?sn=`，这里直接查好。
   * 走的是页面自己那个 `lookup`，不在第二处再做一遍归一化（`parseSnStrict` 的口径只有一份）。
   */
  const [params] = useSearchParams();
  const deepSn = (params.get('sn') ?? '').trim();
  useEffect(() => {
    if (deepSn) lookup(deepSn);
    // 只在这一格出现时查一次：lookup 每次渲染都是新函数，放进依赖会变成无限重查
  }, [deepSn]);

  const printOne = () => {
    if (!r) return;
    printLabels([labelOfSerial(r)]);
  };

  return (
    <PageContainer title="单据中心" desc="按序列号查一台机器的完整履历，并在这里补打标签">
      <Card className="wms-card">
        <Row gutter={[12, 12]} align="bottom">
          <Col xs={24} md={12} lg={8}>
            <Input autoComplete="off"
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
          title={(q.error as ApiError)?.status === 404 ? '这台机器查不到' : '这台机器没取到'}
          description={
            <>
              序列号 <b className="wms-num">{sn}</b> ：{(q.error as Error)?.message || '请核对是否扫错或漏了字符'}。
              {(q.error as ApiError)?.status === 404
                ? '系统里查不到的号，标签也不能补打。'
                : '这是取数失败，不代表这台机器不存在——重试或稍后再看。'}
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
              <Space wrap size={6}>
                {canAdjust && (
                  <Tooltip title={r.status === 'VOIDED' ? '档案已作废：要恢复只能重新入库，改配置没有意义' : undefined}>
                    <Button icon={<EditOutlined />} disabled={r.status === 'VOIDED'} onClick={() => setEditOpen(true)}>
                      修改这台机器
                    </Button>
                  </Tooltip>
                )}
                <Button icon={<PrinterOutlined />} onClick={printOne} disabled={printing} loading={printing}>
                  打印这张标签
                </Button>
              </Space>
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
              <Descriptions.Item label="入库日期">{fmtDate(r.inboundAt)}</Descriptions.Item>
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
                    {r.holder.dueDate ? <> · 应还 {fmtDate(r.holder.dueDate)}</> : null}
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
              <MachineTimeline
                events={events}
                canAdjust={canAdjust}
                onUndo={askUndo}
                undoingBatch={undo.isPending ? (undo.variables ?? null) : null}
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

      {r && (
        <EditMachineDrawer
          record={r}
          specs={options.data?.specs}
          open={editOpen}
          onClose={() => setEditOpen(false)}
          // 换绑动的是两个型号的在库台数，属于动过库存 → 整片库存视图一起重取
          onSaved={() => refreshStockViews(qc)}
        />
      )}

      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="相机扫码（序列号）"
        onDetect={(code) => {
          // 相机那条通道已经把标签码还原成序列号了，这里只是取第一个号
          const hit = parseSnStrict(code).sns[0];
          if (hit) lookup(hit);
        }}
      />
    </PageContainer>
  );
}
