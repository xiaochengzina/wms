/**
 * ① 扫描要出库的机器（从 `Outbound.tsx` 原样搬出，文案与样式数值未改）。
 */
import type { RefObject } from 'react';
import { Button, Card, Flex, Input, Tag } from 'antd';
import type { InputRef } from 'antd';
import { CameraOutlined, ClearOutlined } from '@ant-design/icons';

export default function ScanCard({
  snText,
  count,
  snRef,
  onSnTextChange,
  onClear,
  onScan,
}: {
  snText: string;
  count: number;
  snRef: RefObject<InputRef | null>;
  onSnTextChange: (v: string) => void;
  onClear: () => void;
  onScan: () => void;
}) {
  return (
    <Card
      className="wms-card"
      title="① 扫描要出库的机器"
      extra={
        <Flex align="center" gap={8}>
          {snText && (
            <Button size="small" type="text" icon={<ClearOutlined />} onClick={onClear}>
              清空
            </Button>
          )}
          <Button size="small" icon={<CameraOutlined />} onClick={onScan}>
            相机扫码
          </Button>
          <Tag color={count > 0 ? 'blue' : 'default'} className="wms-num">
            {count} 台
          </Tag>
        </Flex>
      }
    >
      <Input.TextArea autoComplete="off"
        ref={snRef}
        autoFocus
        value={snText}
        onChange={(e) => onSnTextChange(e.target.value)}
        autoSize={{ minRows: 4, maxRows: 10 }}
        placeholder={'把光标放在这里，逐台扫码\n系统会立刻显示这是哪台机器、当前在哪个库位'}
        className="wms-sn"
        style={{ fontSize: 14 }}
      />
    </Card>
  );
}
