/**
 * 标签解码页 —— 扫二维码看这台机器的序列号与价格。
 *
 * 标签上的二维码是混淆过的（`src/shared/label-payload.ts`），手机直接扫只会看到
 * 一串大写字母数字。这一页就是那把"看得懂的钥匙"：相机扫，或者把串粘进来。
 *
 * 它**不需要登录**：拿手机扫标签的人多半没有仓库账号，而这一页除了标签本身的内容
 * 不读任何数据（不调接口），所以没有可越权的东西。
 *
 * 密钥固定在前端源码里，能打开页面的人就能读到 —— 这是混淆的固有边界，
 * 定位是挡路人随手扫，不防有心人（同 `label-payload.ts` 的说明）。
 */
import { useEffect, useState } from 'react';
import { Button, Card, Descriptions, Flex, Input, Typography } from 'antd';
import { CameraOutlined, ClearOutlined } from '@ant-design/icons';
import { readLabelCode } from '@shared/label-payload';
import CameraScanner from '../components/CameraScanner';

type Fields = { sn: string; price: string };

export default function Decode() {
  const [raw, setRaw] = useState('');
  const [out, setOut] = useState<Fields | null>(null);
  const [failed, setFailed] = useState(false);
  const [cam, setCam] = useState(false);

  const decode = (code: string) => {
    const clean = code.replace(/\s+/g, '');
    if (!clean) return;
    const hit = readLabelCode(clean);
    setRaw(clean);
    setOut(hit);
    setFailed(!hit);
  };

  useEffect(() => {
    // 从别的系统带一个码跳过来：?c=<密文或明文>
    const c = new URLSearchParams(location.search).get('c');
    if (c) decode(c);
  }, []);

  return (
    <div style={{ maxWidth: 640, margin: '0 auto', padding: 16 }}>
      <Typography.Title level={3}>标签解码</Typography.Title>
      <Flex vertical gap={12}>
        <Card size="small">
          <Flex vertical gap={10}>
            <Button icon={<CameraOutlined />} type="primary" onClick={() => setCam(true)}>
              打开相机扫标签上的二维码
            </Button>
            <Typography.Text type="secondary">需要 https 访问才允许调用摄像头；不行就把码粘到下面。</Typography.Text>
            <Input.TextArea
              rows={3}
              autoComplete="off"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              placeholder="S:…|P:… 或一串大写字母数字"
              spellCheck={false}
            />
            <Flex gap={8}>
              <Button onClick={() => decode(raw)}>解码</Button>
              <Button
                icon={<ClearOutlined />}
                type="text"
                onClick={() => {
                  setRaw('');
                  setOut(null);
                  setFailed(false);
                }}
              >
                清空
              </Button>
            </Flex>
          </Flex>
        </Card>

        {out && (
          <Card size="small" title="解码结果">
            <Descriptions column={1} size="small" items={[
              { key: 'sn', label: '序列号', children: <Typography.Text copyable>{out.sn}</Typography.Text> },
              { key: 'price', label: '价格', children: out.price || '—' },
            ]} />
          </Card>
        )}
        {failed && (
          <Card size="small">
            <Typography.Text type="danger">这串不是本系统打的标签码（或是别的密钥加密的）。</Typography.Text>
          </Card>
        )}
      </Flex>

      <CameraScanner
        open={cam}
        onClose={() => setCam(false)}
        title="扫标签二维码"
        initialMode="qr"
        onDetect={(code) => {
          decode(code);
          setCam(false);
        }}
      />
    </div>
  );
}
