/**
 * 「标签打印」那一块。
 *
 * 三项开关存在**这台浏览器**的 localStorage（见 `label-print/prefs.ts`）：
 * 它们决定的是"我这台打印机的纸放得下几行"，不是业务事实，所以不进数据库、不进用户档案。
 * 改完立刻生效——入库页的预览、补打、自动打印都读同一份。
 *
 * 这里**没有**"批量入库后自动打印"那只开关：他要求取消，批量入库成功后一律自动调起打印。
 * 也没有预览卡：纸上印什么由下面三项决定，想看效果直接入库一台看标签即可。
 * 更没有"标签版式"选择：旧版（一维码横放、最多 6 位）已在 0.2.1 删除，只留一档。
 */
import { Card, Flex, Switch, Typography } from 'antd';
import { setLabelPref, useLabelPrefs, type UserPrefKey } from '../../label-print/prefs';

const ROWS: { key: UserPrefKey; label: string }[] = [
  { key: 'price', label: '纸面印价格' },
  { key: 'handler', label: '纸面印入库人' },
  { key: 'remark', label: '纸面印备注' },
];


export default function LabelSection() {
  const [prefs] = useLabelPrefs();

  return (
    <Card title="纸面内容" size="small">
      <Flex vertical gap={10}>
        {ROWS.map((r) => (
          <Flex key={r.key} justify="space-between" align="center">
            <Typography.Text>{r.label}</Typography.Text>
            <Switch checked={prefs[r.key]} onChange={(v) => setLabelPref(r.key, v)} aria-label={r.label} />
          </Flex>
        ))}
        <Typography.Text type="secondary">
          只对这台电脑生效。勾上的行会挤占纸面空间，字号由系统自动缩放到不超过标签纸；
         
        </Typography.Text>
      </Flex>
    </Card>
  );
}
