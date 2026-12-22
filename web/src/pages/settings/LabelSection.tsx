/**
 * 「标签打印」那一块。
 *
 * 三项开关与版式档都存在**这台浏览器**的 localStorage（见 `label-print/prefs.ts`）：
 * 它们决定的是"我这台打印机的纸放得下几行、我这把枪吃什么码"，不是业务事实，
 * 所以不进数据库、不进用户档案。
 * 改完立刻生效——入库页的预览、补打、自动打印都读同一份。
 *
 * 这里**没有**"批量入库后自动打印"那只开关：他要求取消，批量入库成功后一律自动调起打印。
 * 也没有预览卡：纸上印什么由下面几项决定，想看效果直接入库一台看标签即可。
 */
import { Card, Flex, Radio, Switch, Typography } from 'antd';
import { LABEL_TEMPLATES, type LabelTemplateId } from '../../label';
import { setLabelPref, setLabelTemplatePref, useLabelPrefs, type UserPrefKey } from '../../label-print/prefs';

const ROWS: { key: UserPrefKey; label: string }[] = [
  { key: 'price', label: '纸面印价格' },
  { key: 'handler', label: '纸面印入库人' },
  { key: 'remark', label: '纸面印备注' },
];

const TEMPLATES = Object.values(LABEL_TEMPLATES);

export default function LabelSection() {
  const [prefs] = useLabelPrefs();

  return (
    <Card title="纸面内容" size="small">
      <Flex vertical gap={10}>
        <Flex vertical gap={6}>
          <Typography.Text>标签版式</Typography.Text>
          {/* 用 Radio.Group 而不是 Segmented：界面自检的控件台账认的是 `.ant-radio-button-wrapper`
              （kind「分段」，与「还原备份」「库位表单」同一写法），Segmented 它扫不到 ——
              扫不到的控件就是补不完欠账、随机漫游也不会点的那一个 */}
          <Radio.Group
            value={prefs.template}
            onChange={(e) => setLabelTemplatePref(e.target.value as LabelTemplateId)}
            optionType="button"
            aria-label="标签版式"
          >
            {TEMPLATES.map((tp) => (
              <Radio.Button key={tp.id} value={tp.id}>
                {tp.name}
              </Radio.Button>
            ))}
          </Radio.Group>
        </Flex>
        {ROWS.map((r) => (
          <Flex key={r.key} justify="space-between" align="center">
            <Typography.Text>{r.label}</Typography.Text>
            <Switch checked={prefs[r.key]} onChange={(v) => setLabelPref(r.key, v)} aria-label={r.label} />
          </Flex>
        ))}
        <Typography.Text type="secondary">
          只对这台电脑生效。勾上的行会挤占纸面空间，字号由系统自动缩放到不超过标签纸；
          换版式只改一维码怎么摆，纸张尺寸与文字方向都不变。
        </Typography.Text>
      </Flex>
    </Card>
  );
}
