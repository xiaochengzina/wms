/**
 * 「标签打印」那一块。
 *
 * 0.2.1 起这几项**存在服务器上**（全局一份，见 `src/server/services/ui-settings.ts`）：
 * 换台电脑、换个人登录，看到的都是同一套设置 —— 以前存 localStorage，
 * 症状是"同一批机器贴出来的标签有的有备注有的没有"。
 *
 * 写权限是 `setting:write`（管理员 / 主管）。仓管进不了这一页，但**读得到**当前设置，
 * 入库页与标签预览也跟着这份值走 —— 这是"全局一份"的代价，他 2026-12-22 定的取舍。
 *
 * 这里**没有**"批量入库后自动打印"那只开关：他要求取消，批量入库成功后一律自动调起打印。
 * 也没有预览卡：纸上印什么由下面几项决定，想看效果直接入库一台看标签即可。
 */
import { useState } from 'react';
import { Alert, Button, Card, Flex, InputNumber, Switch, Typography } from 'antd';
import { useAuth } from '../../auth';
import { useLabelPrefs } from '../../label-print/prefs';
import { useAllowNoLocation } from '../inbound/allowNoLocation';
import { useUiSettings } from '../../ui-settings';
import { LABEL_SIZE_DEFAULT, LABEL_SIZE_RANGE, labelSizeError, labelSizeText } from '@shared/label-size';

const ROWS: { key: 'price' | 'handler' | 'remark' | 'barcode'; label: string; hint: string }[] = [
  { key: 'price', label: '纸面印价格', hint: '入库价打在标签上（混淆进二维码的那份价格不受影响，一直有）' },
  { key: 'handler', label: '纸面印入库人', hint: '谁收的这台机器' },
  { key: 'remark', label: '纸面印备注', hint: '掉漆/磕碰这类收货时必须看见的信息（0.2.1 起默认开）' },
  // 关掉 = 第二张模板「仅二维码」：整条短边都给二维码（20.5 → 25.6mm），一维码那一格不画
  { key: 'barcode', label: '纸面印条形码（一维码）', hint: '关掉就是「仅二维码」那一档标签' },
];

export default function LabelSection() {
  const { can } = useAuth();
  const writable = can('setting:write');
  const [prefs, setPref] = useLabelPrefs();
  const [allowNoLocation, setAllowNoLocation] = useAllowNoLocation();
  const [ui, patchUi] = useUiSettings();
  /**
   * 尺寸用"草稿 + 失焦/回车才提交"而不是像开关那样即时写：
   * InputNumber 每按一次数字都会回调，边输 1 0 0 边发请求会打出两次 400。
   */
  const [draft, setDraft] = useState<{ w: number | null; h: number | null } | null>(null);
  const size = { widthMm: draft?.w ?? ui.labelWidthMm, heightMm: draft?.h ?? ui.labelHeightMm };
  const sizeErr = labelSizeError(size);

  /**
   * 不吞错误：填错时人需要知道是哪条几何规则没过（服务端也会再判一次）。
   * 调用方都用 `.catch(() => undefined)` 接掉，避免未处理的 promise  rejection；
   * 这里不加 try/catch 再抛一次 —— 那只是把栈绕了一圈。
   */
  const saveSize = async () => {
    if (!draft || sizeErr) return;
    await patchUi({ labelWidthMm: size.widthMm, labelHeightMm: size.heightMm });
    setDraft(null);
  };

  return (
    <Card title="纸面内容与入库习惯" size="small">
      <Flex vertical gap={10}>
        {!writable && (
          <Alert
            type="info"
            showIcon
            title="这几项由管理员或主管设置，你这里只能看"
            description="它们是全局一份（存在服务器上），你换台电脑登录也是同一套。"
          />
        )}
        {ROWS.map((r) => (
          <Flex key={r.key} justify="space-between" align="center" gap={12} wrap>
            <Typography.Text>{r.label}</Typography.Text>
            <Switch
              checked={prefs[r.key]}
              disabled={!writable}
              onChange={(v) => void setPref(r.key, v)}
              aria-label={r.label}
            />
          </Flex>
        ))}
        <Flex justify="space-between" align="center" gap={12} wrap>
          <Typography.Text>允许不指定库位入库</Typography.Text>
          <Switch
            checked={allowNoLocation}
            disabled={!writable}
            onChange={(v) => void setAllowNoLocation(v)}
            aria-label="允许不指定库位入库"
          />
        </Flex>
        <Flex justify="space-between" align="center" gap={12} wrap>
          <div>
            <Typography.Text>标签纸尺寸（长 × 短，毫米）</Typography.Text>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                当前生效：{labelSizeText({ widthMm: ui.labelWidthMm, heightMm: ui.labelHeightMm })}
                {' · '}
                换纸只改这两个数，纸面排版会自动缩放；打印机驱动里的纸张要设成同样的尺寸
              </Typography.Text>
            </div>
          </div>
          <Flex align="center" gap={6} wrap>
            <InputNumber
              aria-label="标签纸长边（毫米）"
              min={LABEL_SIZE_RANGE.widthMm.min}
              max={LABEL_SIZE_RANGE.widthMm.max}
              step={1}
              precision={0}
              style={{ width: 92 }}
              disabled={!writable}
              value={size.widthMm}
              onChange={(v) => setDraft({ w: typeof v === 'number' ? v : null, h: size.heightMm })}
              onBlur={() => void saveSize().catch(() => undefined)}
              onPressEnter={() => void saveSize().catch(() => undefined)}
            />
            <Typography.Text type="secondary">×</Typography.Text>
            <InputNumber
              aria-label="标签纸短边（毫米）"
              min={LABEL_SIZE_RANGE.heightMm.min}
              max={LABEL_SIZE_RANGE.heightMm.max}
              step={1}
              precision={0}
              style={{ width: 92 }}
              disabled={!writable}
              value={size.heightMm}
              onChange={(v) => setDraft({ w: size.widthMm, h: typeof v === 'number' ? v : null })}
              onBlur={() => void saveSize().catch(() => undefined)}
              onPressEnter={() => void saveSize().catch(() => undefined)}
            />
            <Button
              size="small"
              disabled={!writable || (size.widthMm === ui.labelWidthMm && size.heightMm === ui.labelHeightMm)}
              onClick={() => void saveSize().catch(() => undefined)}
            >
              应用
            </Button>
            <Button
              size="small"
              type="link"
              disabled={!writable}
              onClick={() => void patchUi({ labelWidthMm: LABEL_SIZE_DEFAULT.widthMm, labelHeightMm: LABEL_SIZE_DEFAULT.heightMm }).catch(() => undefined)}
            >
              恢复 {LABEL_SIZE_DEFAULT.widthMm}×{LABEL_SIZE_DEFAULT.heightMm}
            </Button>
          </Flex>
        </Flex>
        {draft && sizeErr && (
          <Alert type="warning" showIcon title="这个尺寸打不出可用的标签" description={sizeErr} />
        )}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          对全部电脑生效。勾上的行会挤占纸面空间，字号由系统自动缩放到不超过标签纸；
          「允许不指定库位」开着时，入库可以不选货架，机器进「未归位」，之后用库位页的按序列号移位上架。
        </Typography.Text>
      </Flex>
    </Card>
  );
}
