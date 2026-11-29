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

/** 列表最多渲染多少个（扫得再多也不卡；总数照样准确显示） */
const RENDER_LIMIT = 300;

/**
 * 手机相机扫码。
 *
 * 性能上的两个关键决定（这是"识别慢"的主因）：
 *   1. 预览用 1920×1080，但**识别只在缩小到长边 960 的画布上做** —— 像素少一半以上，
 *      并且画质不受影响（预览还是高清的）。
 *   2. **只认单据上用的一种码制**（默认 CODE128），不试 1D/2D 那十几种格式。
 *      zxing 默认会跑遍所有解码器，单这一个改动通常就能快好几倍。
 *
 * 只有 https / localhost 才允许调用摄像头，从 http 打开时会直接给出提示。
 */
export default function CameraScanner({ open, onClose, onDetect, title = '相机扫码' }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const lastRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const listRef = useRef<HTMLDivElement | null>(null);
  // 用 ref 拿回调，避免父组件每次渲染都重开摄像头
  const onDetectRef = useRef(onDetect);
  useEffect(() => {
    onDetectRef.current = onDetect;
  }, [onDetect]);

  const [error, setError] = useState('');
  const [hits, setHits] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [res, setRes] = useState('');
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  /** 默认只认 CODE128（标签用的就是它）；遇到二维码标签可以切过去 */
  const [mode, setMode] = useState<'barcode' | 'qr'>('barcode');
  const [torchOn, setTorchOn] = useState(false);
  const [torchable, setTorchable] = useState(false);

  useEffect(() => {
    if (!open) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    setError('');
    // 注意这里**不清空 hits**：本 effect 的依赖里有 facing / mode（换摄像头、条码↔二维码
    // 都要重开视频流），跟着一起清会让"已扫到 5 个"整块在点「切换」后凭空消失。
    // 码其实早就通过 onDetect 上报给页面了（没丢），但操作员看到的是列表空了，
    // 于是以为没扫上而重扫一遍 —— 清空只在"重新打开扫码窗"时做，见下面那个 effect。
    setReady(false);
    setRes('');
    setTorchOn(false);
    setTorchable(false);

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
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0] ?? null;
        trackRef.current = track;

        const video = videoRef.current!;
        video.srcObject = stream;
        await video.play().catch(() => undefined);
        if (!video.videoWidth) {
          await new Promise<void>((resolve) => {
            video.onloadedmetadata = () => resolve();
            setTimeout(resolve, 1500);
          });
        }

        const vw = video.videoWidth || 1280;
        const vh = video.videoHeight || 720;
        setRes(`${vw}×${vh}`);

        const { BrowserMultiFormatReader, BarcodeFormat } = await import('@zxing/browser');
        const { DecodeHintType } = await import('@zxing/library');

        const hints = new Map<number, unknown>();
        hints.set(
          DecodeHintType.POSSIBLE_FORMATS,
          mode === 'qr' ? [BarcodeFormat.QR_CODE] : [BarcodeFormat.CODE_128],
        );
        const reader = new BrowserMultiFormatReader(hints);

        // 识别画布：只取画面中心 72%（也就是取景框那一块），再缩到长边不超过 960。
        // 两件事一起做：像素少 4 倍多（识别快），而且条码在识别图里更大（远处的也认得出来）。
        const CROP = 0.72;
        const sw = vw * CROP;
        const sh = vh * CROP;
        const sx = (vw - sw) / 2;
        const sy = (vh - sh) / 2;

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(Math.min(960, sw));
        canvas.height = Math.round((canvas.width * sh) / sw);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });

        setTorchable(!!(track?.getCapabilities?.() as { torch?: unknown } | undefined)?.torch);

        const loop = () => {
          if (stopped) return;
          if (ctx && video.readyState >= 2) {
            try {
              ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
              const result = reader.decodeFromCanvas(canvas);
              const text = result.getText().trim().toUpperCase();
              if (text) {
                const now = Date.now();
                // 同一个码在 1.2 秒内不重复上报
                if (!(text === lastRef.current.code && now - lastRef.current.at < 1200)) {
                  lastRef.current = { code: text, at: now };
                  navigator.vibrate?.(60);
                  setHits((h) => (h.includes(text) ? h : [...h, text]));
                  onDetectRef.current(text);
                }
              }
            } catch {
              // 这一帧没找到码，是常态，继续下一帧
            }
          }
          timer = setTimeout(loop, 70);
        };

        setReady(true);
        loop();
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError') {
          setError('摄像头权限被拒绝。请点浏览器地址栏左边的图标，把摄像头改成「允许」，然后重新打开。');
        } else if (name === 'NotFoundError') {
          setError('没有找到摄像头。');
        } else if (name === 'NotReadableError') {
          setError('摄像头被其它程序占用了，先关掉相机/微信视频等再试。');
        } else if (name === 'OverconstrainedError') {
          setError('这台设备的摄像头不支持请求的分辨率，请重试一次。');
        } else {
          setError(`打开摄像头失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    start();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      trackRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [open, facing, mode]);

  /**
   * 已扫列表只在"这一次打开扫码窗"时清空。
   * 和上面那个 effect 分开写：上面那个还依赖 facing / mode，把清空放进去等于
   * "换个摄像头就把刚扫的码忘掉"（见上面注释）。
   */
  useEffect(() => {
    if (open) setHits([]);
  }, [open]);

  // 每扫到新码，把列表滚到底部，保证看到的是刚扫的那个
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [hits]);

  const toggleTorch = async () => {
    const track = trackRef.current;
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn } as MediaTrackConstraintSet] });
      setTorchOn((v) => !v);
    } catch {
      setTorchable(false);
    }
  };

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
      destroyOnHidden
    >
      <div style={{ position: 'relative', marginTop: 4 }}>
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          style={{
            width: '100%',
            aspectRatio: '16 / 9',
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
              // 取景框就是实际识别区域：中心 72%
              inset: '14%',
              border: '2px solid rgba(255,255,255,0.85)',
              borderRadius: 8,
              boxShadow: '0 0 0 9999px rgba(0,0,0,0.25)',
              pointerEvents: 'none',
            }}
          />
        )}
      </div>

      {error && <Alert type="warning" showIcon style={{ marginTop: 12 }} title="摄像头用不了" description={error} />}

      {!error && (
        <div
          style={{
            marginTop: 10,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {ready ? `对准条码即可${res ? ` · 画面 ${res}` : ''}` : '正在打开摄像头…'}
          </Typography.Text>
          <Space size={8}>
            <Button size="small" onClick={() => setMode((m) => (m === 'barcode' ? 'qr' : 'barcode'))}>
              {mode === 'barcode' ? '扫二维码' : '扫条码'}
            </Button>
            {torchable && (
              <Button size="small" type={torchOn ? 'primary' : 'default'} onClick={toggleTorch}>
                {torchOn ? '关灯' : '补光'}
              </Button>
            )}
            <Button
              size="small"
              onClick={() => {
                setTorchOn(false);
                setFacing((f) => (f === 'environment' ? 'user' : 'environment'));
              }}
            >
              切换
            </Button>
          </Space>
        </div>
      )}

      {hits.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已扫到 {hits.length} 个
            {hits.length > RENDER_LIMIT ? `（列表只显示最近 ${RENDER_LIMIT} 个，扫码框里是全的）` : ''}：
          </Typography.Text>
          <div
            ref={listRef}
            style={{
              marginTop: 4,
              maxHeight: 118,
              overflowY: 'auto',
              overscrollBehavior: 'contain',
              paddingRight: 2,
            }}
          >
            <Space size={[4, 4]} wrap>
              {hits.slice(-RENDER_LIMIT).map((h, i) => (
                <Tag key={`${h}-${i}`} color="green" style={{ fontFamily: 'Consolas, monospace' }}>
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
