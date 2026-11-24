/**
 * 生成一段"不同二维码轮流出现"的 Y4M 视频，喂给 Chromium 当假摄像头。
 * 用来端到端验证：相机 → 裁剪 → 解码 → 回调 → 列表显示。
 *
 * 运行：node scripts/make-qr-video.mjs
 */
import { QRCodeWriter, BarcodeFormat } from '@zxing/library';
import fs from 'node:fs';
import path from 'node:path';

const W = 320;
const H = 240;
const QR_SIZE = 200;
const FRAMES_PER_CODE = 6;

export const CODES = Array.from({ length: 12 }, (_, i) => `TST${String(i + 1).padStart(4, '0')}`);

const Y_PLANE = W * H;
const UV_PLANE = (W / 2) * (H / 2);

const u = Buffer.alloc(UV_PLANE, 128);
const v = Buffer.alloc(UV_PLANE, 128);

const writer = new QRCodeWriter();

function frame(text) {
  const y = Buffer.alloc(Y_PLANE, 235); // 白底
  const matrix = writer.encode(text, BarcodeFormat.QR_CODE, QR_SIZE, QR_SIZE, new Map());
  const ox = Math.floor((W - QR_SIZE) / 2);
  const oy = Math.floor((H - QR_SIZE) / 2);

  for (let r = 0; r < QR_SIZE; r++) {
    for (let c = 0; c < QR_SIZE; c++) {
      if (matrix.get(c, r)) y[(oy + r) * W + (ox + c)] = 16; // 黑块
    }
  }

  return Buffer.concat([Buffer.from('FRAME\n'), y, u, v]);
}

const header = Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`);
const frames = [];
for (const code of CODES) {
  const f = frame(code);
  for (let i = 0; i < FRAMES_PER_CODE; i++) frames.push(f);
}

const outDir = path.resolve('.artifacts');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'qr-test.y4m');
fs.writeFileSync(outFile, Buffer.concat([header, ...frames]));

const mb = (fs.statSync(outFile).size / 1024 / 1024).toFixed(1);
console.log(`已生成 ${outFile}`);
console.log(`  ${CODES.length} 个二维码 × ${FRAMES_PER_CODE} 帧 = ${frames.length} 帧，${W}×${H}，${mb} MB`);
console.log(`  内容：${CODES[0]} … ${CODES[CODES.length - 1]}`);
