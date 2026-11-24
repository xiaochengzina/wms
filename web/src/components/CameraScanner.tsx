import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal, Space, Tag, Typography } from 'antd';
import { CameraOutlined } from '@ant-design/icons';

interface Props {
  open: boolean;
  onClose: () => void;
  /** 每扫到一个码回调一次（已去重、已转大写） */
  onDetect: (code: string) => void;
  title?: string;
}

/**
 * 手机相机扫码。
 *
 * 依赖浏览器的安全上下文：只有 https:// 或 localhost 下才允许调用摄像头。
 * 所以从 http://192.168.x.x 打开时这里会直接给出提示，不会白屏。
 *
 * 解码库用 @zxing/browser（纯 JS，iOS Safari 也能用），并且**动态加载**，
 * 不扫码的人不会为它多下载几百 KB。
 */
export default function CameraScanner({ open, onClose, onDetect, title = '相机扫码' }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controlsRef = useRef<{ stop: () => void } | null>(null);
  const lastRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  // 用 ref 拿回调，避免父组件每次渲染都重开摄像头
  const onDetectRef = useRef(onDetect);
  useEffect(() => {
    onDetectRef.current = onDetect;
  }, [onDetect]);

  const [error, setError] = useState('');
  const [hits, setHits] = useState<string[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!open) return;
    let stopped = false;

    setError('');
    setHits([]);
    setReady(false);

    const start = async () => {
      if (typeof window === 'undefined') return;

      if (!window.isSecureContext) {
        setError('当前是 http 访问，浏览器不允许调用摄像头。请用 https:// 地址打开本系统（见启动窗口里的「手机扫码」地址）。');
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('这个浏览器不支持调用摄像头，请换用 Chrome / Edge / Safari。');
        return;
      }

      try {
        const { BrowserMultiFormatReader } = await import('@zxing/browser');
        const reader = new BrowserMultiFormatReader(undefined, { delayBetweenScanAttempts: 150 });

        const controls = await reader.decodeFromVideoDevice(undefined, videoRef.current ?? undefined, (result) => {
          if (!result) return;
          const text = result.getText().trim().toUpperCase();
          if (!text) return;
          const now = Date.now();
          // 同一个码在 1.2 秒内不重复上报（摄像头会连续识别到同一个条码）
          if (text === lastRef.current.code && now - lastRef.current.at < 1200) return;
          lastRef.current = { code: text, at: now };

          navigator.vibrate?.(60);
          setHits((h) => (h.includes(text) ? h : [...h, text].slice(-6)));
          onDetectRef.current(text);
        });

        if (stopped) {
          controls.stop();
          return;
        }
        controlsRef.current = controls;
        setReady(true);
      } catch (err: any) {
        const name = err?.name ?? '';
        if (name === 'NotAllowedError') {
          setError('摄像头权限被拒绝。请点浏览器地址栏左边的图标，把摄像头改成「允许」，然后重新打开。');
        } else if (name === 'NotFoundError') {
          setError('没有找到摄像头。');
        } else if (name === 'NotReadableError') {
          setError('摄像头被其它程序占用了，先关掉相机/微信视频等再试。');
        } else {
          setError(`打开摄像头失败：${err?.message ?? err}`);
        }
      }
    };

    start();

    return () => {
      stopped = true;
      controlsRef.current?.stop();
      controlsRef.current = null;
    };
  }, [open]);

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={
        <Space>
          <CameraOutlined />
          {title}
        </Space>
      }
      footer={
        <Button type="primary" onClick={onClose}>
          完成
        </Button>
      }
      width={460}
      centered
      destroyOnClose
    >
      <div style={{ position: 'relative', marginTop: 4 }}>
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          style={{
            width: '100%',
            aspectRatio: '4 / 3',
            objectFit: 'cover',
            background: '#000',
            borderRadius: 8,
            display: error ? 'none' : 'block',
          }}
        />
        {!error && (
          <div
            style={{
              position: 'absolute',
              inset: '18% 10%',
              border: '2px solid rgba(255,255,255,0.85)',
              borderRadius: 8,
              boxShadow: '0 0 0 9999px rgba(0,0,0,0.25)',
              pointerEvents: 'none',
            }}
          />
        )}
      </div>

      {error && <Alert type="warning" showIcon style={{ marginTop: 12 }} message="摄像头用不了" description={error} />}

      {!error && (
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 10 }}>
          {ready ? '把条码对准框内，识别成功会自动填到扫码框里，可以连续扫多个。' : '正在打开摄像头…'}
        </Typography.Text>
      )}

      {hits.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已扫到 {hits.length} 个：
          </Typography.Text>
          <div style={{ marginTop: 4 }}>
            <Space size={[4, 4]} wrap>
              {hits.map((h) => (
                <Tag key={h} color="green" style={{ fontFamily: 'Consolas, monospace' }}>
                  {h}
                </Tag>
              ))}
            </Space>
          </div>
        </div>
      )}
    </Modal>
  );
}
