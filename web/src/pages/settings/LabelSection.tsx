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
import { Alert, Card, Flex, Switch, Typography } from 'antd';
import { useAuth } from '../../auth';
import { useLabelPrefs } from '../../label-print/prefs';
import { useAllowNoLocation } from '../inbound/allowNoLocation';

const ROWS: { key: 'price' | 'handler' | 'remark'; label: string; hint: string }[] = [
  { key: 'price', label: '纸面印价格', hint: '入库价打在标签上（混淆进二维码的那份价格不受影响，一直有）' },
  { key: 'handler', label: '纸面印入库人', hint: '谁收的这台机器' },
  { key: 'remark', label: '纸面印备注', hint: '掉漆/磕碰这类收货时必须看见的信息（0.2.1 起默认开）' },
];

export default function LabelSection() {
  const { can } = useAuth();
  const writable = can('setting:write');
  const [prefs, setPref] = useLabelPrefs();
  const [allowNoLocation, setAllowNoLocation] = useAllowNoLocation();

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
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          对全部电脑生效。勾上的行会挤占纸面空间，字号由系统自动缩放到不超过标签纸；
          「允许不指定库位」开着时，入库可以不选货架，机器进「未归位」，之后用库位页的按序列号移位上架。
        </Typography.Text>
      </Flex>
    </Card>
  );
}
