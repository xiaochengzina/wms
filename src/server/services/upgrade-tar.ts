/**
 * 升级包的**归档格式**：一个够小的 ustar 读写器 + 解包时的路径安全。
 *
 * 为什么自己写 tar（而不是 zip、也不是调用系统的 tar）：
 *   - **打包这一侧和接收那一侧必须是同一份实现**。发布整包那边用 PowerShell 的 ZipArchive 写、
 *     用 GNU tar 写，没有任何一方读得回来 —— 于是"包里的文件对不对"只能在**另一台机器**上
 *     第一次运行时才知道，而那正是最难查的一类现场。
 *   - tar（ustar，不压缩）是 Node 里唯一能自己写对又自己读对的格式：512 字节头 + 八进制长度 +
 *     校验和，没有压缩流、没有中央目录、没有 Zip64 那些分叉。zip 的读取要处理 deflate 与
 *     中央目录两种命名写法，Linux 侧要么调 `tar` 命令要么调 `unzip`，两条都依赖现场装了啥。
 *   - 不压缩是有意的取舍：升级包本体只有几 MB，省下 3 倍体积换来的是"任何平台上读法都一样"。
 *
 * 本文件只管**格式与安全**，不管内容策略（哪些文件该进包、依赖指纹、该不该升）在
 * `upgrade-package.ts`；"这个包能不能升到这台机器"在 `src/shared/upgrade.ts`（纯函数，可单测）。
 * 这里不许 import `db.ts` / `env.ts`：打包脚本要在没有数据库、没有配置的情况下用同一份读法。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { UPGRADE_KIND, UPGRADE_MANIFEST_NAME, type UpgradeManifest } from '../../shared/upgrade.ts';

const BLOCK = 512;

export const sha256Hex = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');

export function sha256File(file: string): string {
  return sha256Hex(fs.readFileSync(file));
}

/**
 * 归档内的路径必须是"相对、正斜杠、不越界"。
 *
 * 这道检查不是形式主义：解包时把成员名直接拼进目标目录，一个 `../../` 或绝对路径就能让
 * 升级写到安装目录之外（tar 的经典 CVE 之一）。写入侧先拦一次，`tarExtract` 再拦一次 ——
 * 解包的输入来自上传，属于不可信边界，不能只信自己产出的包。
 */
export function safeMemberName(name: string): string {
  if (typeof name !== 'string' || !name.length) throw new Error('归档成员名为空');
  if (name.includes('\\')) throw new Error(`归档成员名含反斜杠：${name}`);
  if (/^[A-Za-z]:/.test(name) || name.startsWith('/')) throw new Error(`归档成员名是绝对路径：${name}`);
  if (name.includes('\0')) throw new Error('归档成员名含 NUL');
  for (const seg of name.split('/')) {
    if (!seg || seg === '.' || seg === '..') throw new Error(`归档成员名越界或不规范：${name}`);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f]/.test(seg)) throw new Error(`归档成员名含控制字符：${name}`);
  }
  return name;
}

/**
 * ustar 头：name 超过 100 **字节**时拆 prefix/name（prefix ≤155、base ≤100），拆不开就直接拒绝。
 *
 * 按字节不按字符算：`安装说明.txt` 这类中文名在 UTF-8 下 16 字节，按字符算会把
 * 放不下的那截静默截断成坏文件名 —— 第一版正是这样，写进去的中文名字读回来是乱码。
 */
function splitName(name: string): { base: string; prefix: string } {
  const blen = (s: string) => Buffer.byteLength(s, 'utf8');
  if (blen(name) <= 100) return { base: name, prefix: '' };
  for (let i = name.length - 1; i > 0; i--) {
    if (name[i] !== '/') continue;
    const base = name.slice(i + 1);
    const prefix = name.slice(0, i);
    if (blen(base) <= 100 && blen(prefix) <= 155) return { base, prefix };
  }
  throw new Error(`路径过长，ustar 放不下：${name}（${blen(name)} 字节）`);
}

const oct = (value: number, len: number) => value.toString(8).padStart(len - 1, '0') + '\0';

export interface TarEntryInput {
  name: string;
  data: Buffer;
  /** Unix 权限位；只在解包到 Linux 时生效 */
  mode?: number;
}

export function tarCreate(entries: TarEntryInput[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const name = safeMemberName(e.name);
    const { base, prefix } = splitName(name);
    const header = Buffer.alloc(BLOCK);
    // 名字按 UTF-8 写（tar 存的是字节，中文名的规范写法就是 UTF-8）；
    // splitName 已保证放得下，写不满就是算错了，直接拦下来而不是留一个截断的名字
    if (header.write(base, 0, 100, 'utf8') !== Buffer.byteLength(base, 'utf8')) throw new Error(`成员名写入被截断：${base}`);
    header.write(e.mode === undefined ? '0000644\0' : oct(e.mode, 8), 100, 8, 'latin1');
    header.write(oct(0, 8), 108, 8, 'latin1'); // uid
    header.write(oct(0, 8), 116, 8, 'latin1'); // gid
    header.write(oct(e.data.length, 12), 124, 12, 'latin1');
    header.write(oct(Math.floor(Date.now() / 1000), 12), 136, 12, 'latin1');
    header.write('        ', 148, 8, 'latin1'); // 校验和先按空格算
    header.write('0', 156, 1, 'latin1'); // typeflag = 普通文件
    header.write('ustar\0', 257, 6, 'latin1');
    header.write('00', 263, 2, 'latin1');
    header.write(prefix, 345, 155, 'utf8');
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
    parts.push(header, e.data);
    const pad = (BLOCK - (e.data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2)); // 两个空块结尾
  return Buffer.concat(parts);
}

export interface TarEntry {
  name: string;
  size: number;
  mode: number | null;
  data: Buffer;
}

function readOct(field: Buffer): number {
  const t = field.toString('latin1').replace(/[\0 ].*$/, '').trim();
  return t ? Number.parseInt(t, 8) : 0;
}

interface TarHeader {
  name: string;
  size: number;
  mode: number | null;
  typeflag: string;
  /** 下一个成员头的偏移 */
  next: number;
}

/** 读一个成员头。校验和不对直接抛，绝不"尽量读"；遇到结尾空块返回 null。 */
function parseHeader(buf: Buffer, off: number): TarHeader | null {
  if (off + BLOCK > buf.length) return null;
  const header = buf.subarray(off, off + BLOCK);
  if (header.every((b) => b === 0)) return null;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  if (sum !== readOct(header.subarray(148, 156))) {
    throw new Error(`归档头校验和不符（偏移 ${off}）—— 这个包在传输或存储中坏了`);
  }
  const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
  const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
  const modeRaw = header.subarray(100, 108).toString('latin1').trim();
  const size = readOct(header.subarray(124, 136));
  return {
    // 解包的输入来自上传，属于不可信边界：名字在这里就拦一次，tarExtract 再拦一次
    name: safeMemberName(prefix ? `${prefix}/${nameField}` : nameField),
    size,
    mode: modeRaw ? Number.parseInt(modeRaw, 8) : null,
    typeflag: String.fromCharCode(header[156]! || 0x30), // 老归档用 NUL 表示普通文件
    next: off + BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK),
  };
}

/** 整档解析（升级包只有几 MB，不需要流式） */
export function tarParse(buf: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  for (;;) {
    const h = parseHeader(buf, off);
    if (!h) break;
    if (h.typeflag === '5') {
      // 目录条目：我们的写入器不产生它，读到就跳过（解包时按文件路径自己建目录）
      off = h.next;
      continue;
    }
    if (h.typeflag !== '0') throw new Error(`不支持的归档条目类型 '${h.typeflag}'（${h.name}）—— 这个包不是本系统产出的`);
    const data = buf.subarray(off + BLOCK, off + BLOCK + h.size);
    if (data.length !== h.size) throw new Error(`归档成员 ${h.name} 声明 ${h.size} 字节但档内只剩 ${data.length} 字节`);
    out.push({ name: h.name, size: h.size, mode: h.mode, data: Buffer.from(data) });
    off = h.next;
  }
  return out;
}

/** 解到目录里。越界名一律拒绝，写入时按需建父目录。 */
export function tarExtract(buf: Buffer, destDir: string): string[] {
  const root = path.resolve(destDir);
  const written: string[] = [];
  for (const e of tarParse(buf)) {
    const target = path.resolve(root, ...e.name.split('/'));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`归档成员会写到安装目录之外：${e.name}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data, e.mode !== null && process.platform !== 'win32' ? { mode: e.mode } : undefined);
    written.push(e.name);
  }
  return written;
}

/** 只取清单：manifest.json 必须是第一个成员，读它不需要解析整档 */
export function readManifest(buf: Buffer): UpgradeManifest {
  const h = parseHeader(buf, 0);
  if (!h) throw new Error('归档是空的（连一个成员头都没有）');
  if (h.name !== UPGRADE_MANIFEST_NAME) throw new Error(`升级包的第一项必须是 ${UPGRADE_MANIFEST_NAME}，实际是 ${h.name}`);
  const data = buf.subarray(BLOCK, BLOCK + h.size);
  if (data.length !== h.size) throw new Error(`manifest.json 声明 ${h.size} 字节但档内只剩 ${data.length} 字节`);
  let m: UpgradeManifest;
  try {
    m = JSON.parse(data.toString('utf8')) as UpgradeManifest;
  } catch (err) {
    throw new Error(`manifest.json 不是合法 JSON：${(err as Error).message}`, { cause: err });
  }
  if (m?.kind !== UPGRADE_KIND) throw new Error('这不是系统升级包（清单里没有 kind="wms-upgrade"）');
  if (!m.version || !Array.isArray(m.files)) throw new Error('升级包清单缺少 version 或 files');
  return m;
}
