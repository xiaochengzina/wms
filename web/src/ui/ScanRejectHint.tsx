/**
 * 「扫到了却取不出序列号」的那句提示，五个扫码入口共用一块。
 *
 * 为什么值得单独一块：这类入口的失败有两种，长得却一样——
 * "这串东西根本不是序列号"（扫错码、扫了别的二维码）与"这台机器不在系统里"（号是对的，库里没有）。
 * 只报后者的话，人会反复扫同一个错码，或以为系统漏了档案。所以**必须分开说**。
 */
import { Alert, Typography } from 'antd';

const SHOW = 3;

export default function ScanRejectHint({ rejected }: { rejected: string[] }) {
  if (rejected.length === 0) return null;
  const head = rejected.slice(0, SHOW);
  return (
    <Alert
      type="warning"
      showIcon
      message={`${rejected.length} 段内容取不出序列号，没有参与查询`}
      description={
        <div>
          {head.map((x) => (
            <Typography.Text key={x} code style={{ fontSize: 12, marginRight: 8 }} copyable={{ text: x }}>
              {x.length > 40 ? `${x.slice(0, 40)}…` : x}
            </Typography.Text>
          ))}
          {rejected.length > SHOW && <Typography.Text type="secondary">…另有 {rejected.length - SHOW} 段</Typography.Text>}
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              系统认得两种：机器上的一维码，和本系统打的标签二维码（含混淆串）。扫到别家的码请手工输入序列号。
            </Typography.Text>
          </div>
        </div>
      }
    />
  );
}
