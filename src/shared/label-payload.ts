/**
 * 入库标签二维码的载荷与混淆 —— 打印侧、解码页、扫码入口共用这一份。
 *
 * 明文形状是 `S:<序列号>|P:<价格>`。**用键名而不是固定位置**：以后增删字段时，
 * 已经贴出去的旧标签仍能被同一个解码页读出来；纯位置约定一改就全废。
 *
 * 混淆 = RC4 流加密 + Base32 输出（只含 `A-Z2-7`，扫码枪与手机键盘仿真都不会吐乱码）。
 * 定位是"挡路人手机随手扫"，不防有心人：密钥就写在这里，能打开页面的人就能读到 ——
 * 这是对称混淆的固有边界，不是漏了加固。
 *
 * 换 `QR_KEY` 或 `SALT` 的后果：已经贴出去的标签**永久解不开**。正常情况下别动。
 *
 * 本文件不 import 任何东西（`src/shared` 的规矩：要能被浏览器端直接打包）。
 */

/** 与桌面皮肤 `wms-label-print` 1.1.0 同密钥，旧标签也解得开 */
const QR_KEY = 'wms-label-default';
/** 固定域分隔盐：没填密钥时也不会退化成"明文直通" */
const SALT = 'wms-label-v1';
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const enc8 = (s: string) => new TextEncoder().encode(s);
const dec8 = (b: Uint8Array) => new TextDecoder().decode(b);

/**
 * RC4：用 key 生成密钥流并与 data 异或（加解密同一函数）。
 * 下面的 `?? 0` 只为过 `noUncheckedIndexedAccess`：S 是填满 0..255 的表，
 * 所有下标都 `& 0xff`，取到 undefined 的分支不存在。
 */
function rc4Xor(data: Uint8Array, keyBytes: Uint8Array): Uint8Array {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + (S[i] ?? 0) + (keyBytes[i % keyBytes.length] ?? 0)) & 0xff;
    const t = S[i] ?? 0;
    S[i] = S[j] ?? 0;
    S[j] = t;
  }
  const out = new Uint8Array(data.length);
  let a = 0;
  let b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + 1) & 0xff;
    b = (b + (S[a] ?? 0)) & 0xff;
    const t = S[a] ?? 0;
    S[a] = S[b] ?? 0;
    S[b] = t;
    out[k] = (data[k] ?? 0) ^ (S[((S[a] ?? 0) + (S[b] ?? 0)) & 0xff] ?? 0);
  }
  return out;
}

/** 短密钥先经 RC4 自扩散，避免密钥太短导致密钥流早期高度相关 */
function keyBytes(key: string): Uint8Array {
  const raw = enc8(`${SALT}\u0000${key}`);
  return rc4Xor(raw, raw);
}

function b32(bytes: Uint8Array): string {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHA[(acc >> (bits - 5)) & 31] ?? '';
      bits -= 5;
    }
  }
  if (bits) out += ALPHA[(acc << (5 - bits)) & 31] ?? '';
  return out;
}

function unb32(s: string): Uint8Array {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((acc >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/** 明文 → Base32 密文 */
export function encryptLabelPayload(text: string, key = QR_KEY): string {
  return b32(rc4Xor(enc8(text), keyBytes(key)));
}

/** Base32 密文 → 明文；密钥错会解出乱码，由调用方按字段格式判定 */
export function decryptLabelPayload(code: string, key = QR_KEY): string {
  return dec8(rc4Xor(unb32(code), keyBytes(key)));
}

/** 纸上二维码的明文形状（价格原样带，不补货币符号） */
export function labelPayloadText(sn: string, price = ''): string {
  return `S:${String(sn || '').trim()}|P:${String(price || '').trim()}`;
}

/** `S:..|P:..` → 字段；形状不对返回 null */
export function parseLabelPayload(text: string): { sn: string; price: string } | null {
  const m = /^S:([^|]*)(?:\|P:(.*))?$/s.exec(String(text || '').trim());
  if (!m) return null;
  return { sn: (m[1] ?? '').trim(), price: (m[2] ?? '').trim() };
}

/**
 * 扫到的内容 → 序列号，取不出返回 null。
 *
 * 三条通道（相机、扫码枪、粘贴框）共用这一个判据，这样"扫自家标签"和"扫机器原厂条码"
 * 在界面上是同一个动作。刻意**只认自家标签码**：厂商二维码的形状太杂（URL / 多字段 / GS1），
 * 猜着切一段出来当序列号，等于把"存错还看不出来"请回来 —— 取不出就明说，让人自己看一眼。
 *
 * 顺序：① 自家标签码（密文或明文）→ 里面的 `S:`；② 整串本来就是一个序列号
 * （只含 `[A-Z0-9-_.]`）→ 原样；③ 其余一律 null。
 *
 * 第 ② 步**不设长度门槛**：字符集本身已经足够区分 —— URL 带 `:` 与 `/`、中文不在集内、
 * 多字段文本带分隔符，全都落不进去。加一条"至少 4 位"反而会把真只有三四位的序列号
 * 判成"取不出"，比改之前更糟。
 */
export function snFromScan(raw: string): string | null {
  const text = String(raw ?? '').trim().toUpperCase();
  if (!text) return null;
  const hit = readLabelCode(text);
  if (hit?.sn) return hit.sn.toUpperCase();
  // 与 `src/shared/pastedRow.ts` 认序列号的字符集同一口径，别在两边各写一份
  if (/^[A-Z0-9\-_.]+$/.test(text)) return text;
  return null;
}

/**
 * 扫到的内容 → 标签字段（序列号 + 价格），认不出返回 null。
 * 先按明文 `S:..|P:..` 核，不是就回头当 Base32 密文解 —— 密钥错时 RC4 解出一堆
 * 不可打印字符，同样落回 null，不会把乱码当序列号。
 */
export function readLabelCode(raw: string): { sn: string; price: string } | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  const asPlain = parseLabelPayload(text);
  if (asPlain?.sn) return asPlain;
  if (!/^[A-Z2-7]{8,}$/i.test(text)) return null;
  const asCipher = parseLabelPayload(decryptLabelPayload(text));
  return asCipher?.sn ? asCipher : null;
}

/**
 * 关键字框那条通道的取号：认得自家标签码就换成序列号，**其余原样放过**。
 *
 * 库位查询 / 待还清单的框同时接受型号、客户名，不能像 `snFromScan` 那样把不像序列号的
 * 内容判成"取不出"—— 那样一搜"ThinkPad X1"就被拦住了。扫码枪扫完会带一个回车，
 * 所以只在回车（提交）那一刻换一次。
 */
export function unwrapScan(raw: string): string {
  const text = String(raw ?? '').trim();
  return readLabelCode(text)?.sn?.toUpperCase() ?? text;
}
