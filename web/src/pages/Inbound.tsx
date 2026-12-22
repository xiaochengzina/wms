/**
 * 收货入库（电脑入库）
 *
 * 操作员流程：从 Excel 复制一行 → 粘贴 → 核对/修正 → 选库位 → 确认入库。
 * 一次入一台；成功后自动生成序列号标签（autoPrint 开关见 web/src/label.ts）。
 * 另外展示系统里的草稿入库单（如借出归还生成的），可就地确认或作废。
 *
 * 这个文件只管渲染：取数、变更、确认框、粘贴解析、扫码落点都在
 * [inbound/useInboundState.tsx](file:///D:/Dev/wms/web/src/pages/inbound/useInboundState.tsx)，
 * 类型在 `inbound/types.ts`，右侧几张卡在 `inbound/InboundPanels.tsx`。
 */
import { type CSSProperties } from 'react';
import {
  Alert, Button, Card, Col, DatePicker, Flex, Form, Input, InputNumber, Row, Switch, Tag, Tooltip, Typography, theme,
} from 'antd';
import { CameraOutlined, RollbackOutlined, ScanOutlined } from '@ant-design/icons';
import CameraScanner from '../components/CameraScanner';
import LocateModal from '../components/LocateModal';
import { LABEL } from '../label';
import { useAuth } from '../auth';
import { useIsMobile } from '../hooks/useIsMobile';
import PageContainer from '../ui/PageContainer';
import { SerialStatusTag, OptionsLimitHint } from '../ui/Bits';
import {
  ColumnHintCard,
  DraftsCard,
  LocationPickerCard,
  ParseResultCard,
} from './inbound/InboundPanels';
import { SuccessCard } from './inbound/SuccessCard';
import { ReturnModal } from './inbound/ReturnModal';
import { BatchCard, BatchSubmit, BatchSuccessCard } from './inbound/BatchCard';
import { unwrapScan } from '@shared/label-payload';
import { useInboundState } from './inbound/useInboundState';

/** Excel 行 → 列序说明（与 @shared/pastedRow 的解析规则一一对应） */
const COLUMN_HINT: [string, string][] = [
  ['1', '入库日期'],
  ['2', '型号'],
  ['3', 'CPU'],
  ['4', '显卡（空 = 核显）'],
  ['5', '内存/硬盘（如 16+512）'],
  ['6', '入库价格'],
  ['7', 'SN'],
  ['8', '入库人'],
  ['9~11', '空列'],
  ['12', '备注'],
];

const MONO: CSSProperties = { fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace" };

export default function Inbound() {
  const s = useInboundState();
  const { token } = theme.useToken();
  const { can } = useAuth();
  const isMobile = useIsMobile();
  const canWrite = can('inbound:write');
  /** 「允许不指定库位」现在是服务器上的全局设置，只有 `setting:write` 的人能翻 */
  const canManageNoLocation = can('setting:write');

  return (
    <PageContainer
      title="电脑入库"
      desc="从 Excel 复制一行（或多行）→ 核对 → 选库位 → 入库"
      extra={
        <Button icon={<RollbackOutlined />} onClick={s.openReturn}>
          客户退货入库
        </Button>
      }
    >
      <OptionsLimitHint
        truncated={s.options.data?.productsTruncated}
        total={s.options.data?.productsTotal}
        shown={s.options.data?.products.length}
      />

      {/* key 绑单号：连续入两台时 React 会复用同一个卡片实例，而自动收场那份状态
          （`done` 与剩余毫秒）一旦留在旧实例里，**第二张卡就再也不会自己消失** */}
      {s.batch.result && (
        <BatchSuccessCard
          key={s.batch.result.orderNo}
          result={s.batch.result}
          printing={s.printingLabels}
          onPrint={() => s.printBatchLabels()}
          onDismiss={s.batch.clearResult}
        />
      )}

      {s.result && (
        <SuccessCard
          key={s.result.orderNo}
          result={s.result}
          labelData={s.labelData}
          onPrint={s.onPrintLabel}
          onDismiss={s.clearResult}
        />
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={16}>
          <Card
            className="wms-card"
            title="① 粘贴 Excel 里的一整行（粘多行即批量入库）"
            extra={
              s.rawText ? (
                <Button size="small" type="link" onClick={() => s.onPaste('')}>
                  清空
                </Button>
              ) : null
            }
          >
            <Input.TextArea autoComplete="off"
              ref={s.pasteRef}
              autoFocus
              value={s.rawText}
              onChange={(e) => s.onPaste(e.target.value)}
              autoSize={{ minRows: 3, maxRows: 6 }}
              placeholder={
                '在这里按 Ctrl+V 粘贴（整行一起复制，包含制表符）\n格式：日期 → 型号 → CPU → 显卡 → 内存/硬盘 → 价格 → SN → 入库人 → 空 → 空 → 空 → 备注\n一次入多台：把 Excel 里连续几行一起选中复制，粘进来就是一张单 N 台'
              }
              style={{ ...MONO, fontSize: 14 }}
            />
            {s.parsed && s.parsed.issues.length > 0 && s.rawText.trim() && (
              <Alert type="warning" showIcon style={{ marginTop: 10 }} title="这行数据有问题" description={s.parsed.issues.join('；')} />
            )}
            {s.dupBlocked && (
              <Alert
                type="error"
                showIcon
                style={{ marginTop: 10 }}
                title={`序列号 ${s.dupHit?.sn} 已经在系统里了`}
                description={
                  <Flex align="center" gap={6} wrap>
                    <span>这台机器当前是有效档案，不能重复入库。</span>
                    <SerialStatusTag status={s.dupHit?.status} />
                    {s.dupHit?.location?.code && <Tag variant="filled">库位 {s.dupHit.location.code}</Tag>}
                  </Flex>
                }
              />
            )}
            {/* 作废档案不是错误：撤销采购入库按底线 4 保留档案，重新采购入库就是把它启用回来。
                以前这里和上面共用一个"重复"判据，结果作废过的机器被拦死在界面上 */}
            {s.voidedHit && (
              <Alert
                type="info"
                showIcon
                style={{ marginTop: 10 }}
                title={`序列号 ${s.dupHit?.sn} 是一份作废档案`}
                description={
                  <Flex align="center" gap={6} wrap>
                    <span>它之前入库后被撤销过。确认入库会把这台机器重新启用，历史流水仍然查得到。</span>
                    <SerialStatusTag status={s.dupHit?.status} />
                  </Flex>
                }
              />
            )}
          </Card>

          {/* 粘到两行以上就切到批量核对：一行仍走上面的"核对信息 → 确认入库" */}
          {s.batch.batchMode ? (
            <BatchCard batch={s.batch} />
          ) : (
            <Card className="wms-card" title="② 核对信息（可直接修改）">
            <Form form={s.form} layout="vertical">
              <Row gutter={[12, 0]}>
                <Col xs={12} md={8} lg={6}>
                  <Form.Item name="date" label="入库日期">
                    <DatePicker style={{ width: '100%' }} placeholder="选择日期" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={16} lg={18}>
                  <Form.Item name="model" label="型号" rules={[{ required: true, message: '型号不能为空' }]}>
                    <Input autoComplete="off" placeholder="例如 ThinkPad X1 Carbon Gen 12" onPressEnter={s.onSubmit} />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="cpu" label="CPU">
                    <Input autoComplete="off" placeholder="i7-1365U" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="gpu" label="显卡" tooltip="留空即核显">
                    <Input autoComplete="off" placeholder="核显" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="ram" label="内存">
                    <Input autoComplete="off" placeholder="16G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="disk" label="硬盘">
                    <Input autoComplete="off" placeholder="512G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="costYuan" label="入库价（元）">
                    <InputNumber min={0} precision={2} style={{ width: '100%' }} className="wms-num" placeholder="3800" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={14} lg={12}>
                  <Form.Item
                    name="sn"
                    label="序列号 SN"
                    // 扫码枪扫到自家标签的二维码会送来一串混淆文本（Base32），它在下面那条
                    // `^[A-Za-z0-9-_.]+$` 校验里是合法的 —— 不换成序列号就等于**建出一台 SN 是乱码的机器**。
                    // 在进表单的那一刻换掉，与相机那条通道同一个判据
                    normalize={(v: string) => unwrapScan(v)}
                    rules={[
                      { required: true, message: '序列号不能为空' },
                      { pattern: /^[A-Za-z0-9\-_.]+$/, message: '只允许字母数字和 - _ .' },
                    ]}
                  >
                    <Input autoComplete="off"
                      // 高度锁在 token.controlHeight：带 suffix 的 Input，style 落在 affix wrapper 上，
                      // 而 wrapper 默认由内容撑高 —— 相机按钮比文字行高，整框就变成 41px，
                      // 比同排其它 36px 的框高 5px，旁边两个框会被衬得"小了"。
                      // 按钮尺寸不动：它是手机上的点击目标，缩到 22px 就不够按了。
                      style={{ ...MONO, height: token.controlHeight }}
                      placeholder="扫码枪扫描或粘贴，也可相机扫码"
                      onPressEnter={s.onSubmit}
                      suffix={
                        <Tooltip title="相机扫码">
                          <Button
                            type="text"
                            size="small"
                            aria-label="相机扫码"
                            icon={<CameraOutlined />}
                            // 手机上的点击目标，别交给组件自己去决定大小（实测主表单 27px、
                            // 退货弹窗里同样的写法只有 20px）。wrapper 高度已经锁在
                            // token.controlHeight，所以这里给到 28px 不会再撑高输入框。
                            style={{ width: 28, height: 28, padding: 0 }}
                            onClick={() => s.openScan('main')}
                          />
                        </Tooltip>
                      }
                    />
                  </Form.Item>
                </Col>
                <Col xs={12} md={5}>
                  <Form.Item name="handler" label="入库人">
                    <Input autoComplete="off" placeholder="从表格带入" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={5}>
                  <Form.Item name="remark" label="备注">
                    <Input autoComplete="off" placeholder="可选" />
                  </Form.Item>
                </Col>
              </Row>
            </Form>
            </Card>
          )}

          <LocationPickerCard
            locations={s.locations}
            locationId={s.locationId}
            selectedLocation={s.selectedLocation}
            warehouses={s.warehouses}
            warehouseId={s.activeWarehouseId}
            screenIsError={s.screen.isError}
            screenError={s.screen.error}
            screenRetrying={s.screen.isFetching}
            onSelect={s.onPickLocation}
            onWarehouseChange={s.onPickWarehouse}
            onRetry={() => s.screen.refetch()}
          />

          {/* 未归位入库的闸门：0.2.1 起这是**服务器上的全局设置**（系统设置 → 纸面内容与入库习惯）。
              有写权限的人在这一页也能直接翻；没有的人只看到当前状态 ——
              给他一个点了只会拿 403 的开关，比不给他开关更糟。
              后端仍要求请求里显式带 allowNoLocation：不是"没传库位就默认未归位"，
              那样界面一出 bug 就会静默造出一堆没落位的机器，而列表里它看着和"还没摆"一样。 */}
          <Flex align="center" gap={8} wrap style={{ marginTop: 12 }}>
            {canManageNoLocation ? (
              <Switch
                checked={s.allowNoLocation}
                onChange={(v) => void s.setAllowNoLocation(v)}
                aria-label="允许不指定库位"
              />
            ) : (
              <Tag color={s.allowNoLocation ? 'warning' : 'default'}>{s.allowNoLocation ? '已允许' : '未允许'}</Tag>
            )}
            <Typography.Text>允许不指定库位（未归位入库）</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {s.allowNoLocation
                ? '没选库位也能入库；机器进「未归位」，之后在库位管理里摆架'
                : '默认必须先选一格才能入库'}
              {!canManageNoLocation && ' · 这项由管理员在「系统设置」里定'}
            </Typography.Text>
          </Flex>

          {s.batch.batchMode && <BatchSubmit batch={s.batch} />}

          {!s.batch.batchMode && (
          <Flex vertical gap={6} style={{ marginTop: 16 }}>
            <Button
              type="primary"
              size="large"
              block
              icon={<ScanOutlined />}
              loading={s.submitting}
              disabled={!canWrite || s.dupBlocked}
              onClick={s.onSubmit}
              style={{ height: 48, fontSize: 16 }}
            >
              确认入库
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
              入库成功后{LABEL.autoPrint ? '自动' : '需手动'}打印序列号标签，贴到机器上即可上架
            </Typography.Text>
          </Flex>
          )}
        </Col>

        <Col xs={24} lg={8}>
          {/*
            整列一起吸顶，而不是只给第一张卡加 sticky。
            只粘第一张会出事：粘性元素是"定位元素"，绘制层级高于普通流的兄弟，
            滚动时它会滑到下面那张「Excel 行解析结果」卡上面盖住它（他截图圈的正是这个）。
            外层能滑动是因为 Row 默认 align-items: stretch，右列被拉到与左列同高，
            于是这一列有行程可走，而卡与卡之间永远保持原来的间距。
          */}
          <div style={isMobile ? undefined : { position: 'sticky', top: 16 }}>
          <Card className="wms-card" title="这行数据按这个顺序读取">
            <ColumnHintCard hint={COLUMN_HINT} />
            <Typography.Paragraph
              type="secondary"
              style={{ fontSize: 12, marginTop: 14, marginBottom: 0, lineHeight: 1.7 }}
            >
              型号不用提前建档：系统按「型号 + CPU + 显卡 + 内存 + 硬盘」自动匹配，没有就创建一个新型号；同一型号再次入库会复用原型号并更新成本价。
            </Typography.Paragraph>
          </Card>

          {s.parsed && s.rawText.trim() && !s.batch.batchMode && (
            <Card className="wms-card" title="Excel 行解析结果">
              <ParseResultCard parsed={s.parsed} />
            </Card>
          )}

          {/* 失败时这张卡也必须在：原来整张卡挂在 `draftRows.length > 0` 上，
              于是查询失败 = 卡片根本不渲染，里面那段"草稿列表没取到 + 重试"永远是死代码，
              用户看到的只是"一张待确认的单都没有"。 */}
          {(s.drafts.isError || s.drafts.total > 0 || s.drafts.rows.length > 0) && (
            <DraftsCard
              rows={s.drafts.rows}
              total={s.drafts.total}
              page={s.drafts.page}
              pageSize={s.drafts.pageSize}
              setPage={s.drafts.setPage}
              setPageSize={s.drafts.setPageSize}
              loading={s.drafts.isLoading}
              fetching={s.drafts.isFetching}
              isError={s.drafts.isError}
              error={s.drafts.error}
              canWrite={canWrite}
              confirmingId={s.confirmingId}
              confirmPending={s.confirmPending}
              onRefresh={s.onRefreshDrafts}
              onRetry={s.onRefreshDrafts}
              onConfirm={s.onConfirmDraft}
              onCancelDraft={s.onCancelDraft}
            />
          )}
          </div>
        </Col>
      </Row>

      <ReturnModal
        form={s.retForm}
        open={s.returnOpen}
        pending={s.returnPending}
        warehouses={s.warehouses}
        locations={s.screen.data?.locations ?? []}
        defaultWarehouseId={s.activeWarehouseId}
        screenIsError={s.screen.isError}
        screenError={s.screen.error}
        screenRetrying={s.screen.isFetching}
        onClose={s.closeReturn}
        onSubmit={s.onReturnSubmit}
        onRetry={() => s.screen.refetch()}
        onScan={() => s.openScan('return')}
      />

      <CameraScanner
        open={s.scanOpen}
        onClose={s.closeScan}
        title="相机扫码（序列号）"
        onDetect={s.onScanDetect}
      />

      {/* 退货入库完成后把机器放进了哪一格顶到眼前（没选库位时服务端沿用它出去时那一格） */}
      <LocateModal hit={s.locateHit} miss={null} onClose={s.closeLocate} />

      {/* 打印出口只有全局队列那一个，本页不再挂 PrintLabel */}
    </PageContainer>
  );
}
