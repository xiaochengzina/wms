/**
 * 「标签打印」那一块。
 *
 * 三项开关存在**这台浏览器**的 localStorage（见 `label-print/prefs.ts`）：
 * 它决定的是"我这台打印机的纸上多印哪几行"，不是业务事实，所以不进数据库、不进用户档案。
 * 改完立刻生效——入库页的预览、补打、下一次自动打印都读同一份。
 */
import { Card, Flex, Switch, Typography } from 'antd';
import SerialLabel from '../../components/SerialLabel';
import { useBatchPrint, useLabelPrefs, setLabelPref, type UserPrefKey } from '../../label-print/prefs';

/** 预览用的样例机器：只为看"勾上之后多印哪一行"，不取任何真实数据 */
const SAMPLE = {
  sn: 'AB123',
  model: 'ThinkPad X1 Carbon Gen 12',
  cpu: 'i7-1365U',
  gpu: '',
  ram: '32G',
  disk: '1T',
  inboundAt: '2026-12-21',
  handler: '张三',
  priceYuan: 8999,
  remark: '客户预留 自提',
};

const ROWS: { key: UserPrefKey; label: string }[] = [
  { key: 'price', label: '纸面印价格' },
  { key: 'handler', label: '纸面印入库人' },
  { key: 'remark', label: '纸面印备注' },
];

export default function LabelSection() {
  const [prefs] = useLabelPrefs();
  const [batchPrint, setBatchPrint] = useBatchPrint();

  return (
    <Flex vertical gap={16}>
      <Card title="纸面内容" size="small">
        <Flex vertical gap={10}>
          {ROWS.map((r) => (
            <Flex key={r.key} justify="space-between" align="center">
              <Typography.Text>{r.label}</Typography.Text>
              <Switch
                checked={prefs[r.key]}
                onChange={(v) => setLabelPref(r.key, v)}
                aria-label={r.label}
              />
            </Flex>
          ))}
          <Typography.Text type="secondary">
            只对这台电脑生效。勾上的行会挤占纸面空间，字号由系统自动缩放到不超过标签纸。
          </Typography.Text>
        </Flex>
      </Card>
      <Card title="批量入库" size="small">
        <Flex justify="space-between" align="center">
          <Typography.Text>批量入库后自动打印标签</Typography.Text>
          <Switch checked={batchPrint} onChange={setBatchPrint} aria-label="批量入库后自动打印标签" />
        </Flex>
        <Typography.Text type="secondary">
          默认关闭：一批可能上百台，自动打印就是直接出上百张纸。关掉时结果卡上有「打印这 N 张标签」。
        </Typography.Text>
      </Card>
      <Card title="预览" size="small">
        <SerialLabel data={SAMPLE} />
      </Card>
    </Flex>
  );
}
