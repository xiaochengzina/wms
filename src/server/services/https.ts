import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import nodeCrypto from 'node:crypto';
import { isIP } from 'node:net';
import selfsigned from 'selfsigned';
import { DATA_DIR } from '../env.ts';

/**
 * 自签名证书。
 *
 * 为什么需要：浏览器只在「安全上下文」（HTTPS 或 localhost）下才允许调用摄像头。
 * 手机通过 http://192.168.x.x 访问时，getUserMedia 会被直接拒绝，扫码功能用不了。
 *
 * 所以这里在首次启动时生成一张自签名证书（覆盖本机和局域网 IP），
 * 手机浏览器会提示"证书不受信任"，点「继续访问」即可使用相机。
 */

const CERT_DIR = path.join(DATA_DIR, 'certs');
const KEY_FILE = path.join(CERT_DIR, 'key.pem');
const CERT_FILE = path.join(CERT_DIR, 'cert.pem');

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

export interface CertBundle {
  key: string;
  cert: string;
  generated: boolean;
  file: string;
}

/** 取证书；没有就生成一张（覆盖 localhost、局域网 IP、主机名） */
export async function ensureCertificate(): Promise<CertBundle> {
  if (fs.existsSync(KEY_FILE) && fs.existsSync(CERT_FILE)) {
    const bundle = {
      key: fs.readFileSync(KEY_FILE, 'utf8'),
      cert: fs.readFileSync(CERT_FILE, 'utf8'),
      generated: false,
      file: CERT_FILE,
    };

    // 自签证书把生成当时的局域网 IP 写进了 SAN。DHCP 换 IP 之后，手机相机扫码会直接报
    // "证书名字不匹配"，而系统里没有任何重签入口 —— 以前只能靠人知道"删掉 data/certs 再重启"。
    // 这里每次启动核对一次：当前局域网 IP 不在 SAN 里就重签。
    // 自签证书本来就没有被任何设备信任过，重签的代价只是手机多点一次"继续访问"。
    try {
      const x509 = new nodeCrypto.X509Certificate(bundle.cert);
      const san = x509.subjectAltName ?? '';
      const missing = lanAddresses().filter((ip) => !san.includes(ip));
      // SHA-1 是 selfsigned 的默认签名算法，而各家浏览器从 2016 年起就在收紧它 ——
      // 手机相机扫码那条路本来就靠"点一次继续访问"，别再叠一个"签名算法太弱"的坎。
      // 自签证书从没被任何设备信任过，现签一张 SHA-256 的代价只是多点一次继续访问。
      // 判断只能认 DER 里的 OID：Node 的 X509Certificate 要到 23 才有 signatureAlgorithm 属性，
      // 而 engines 只要求 >= 20.12，用那个字段在这台服务器上会是 undefined、判断静默失效。
      // 06 09 2A 86 48 86 F7 0D 01 01 05 = sha1WithRSAEncryption
      const weak = x509.raw.includes(Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x05]));
      if (missing.length || weak) {
        const why = [missing.length ? `局域网 IP 变化（${missing.join('、')} 不在 SAN 里）` : '', weak ? '旧证书是 SHA-1 签名' : ''].filter(Boolean).join('、');
        console.log(`  重新生成自签证书：${why}`);
        fs.rmSync(KEY_FILE, { force: true });
        fs.rmSync(CERT_FILE, { force: true });
      } else {
        return bundle;
      }
    } catch (err: any) {
      // 读不出证书内容就用原来的，别因为这一步把 HTTPS 整个搞挂
      console.warn('[https] 校验证书 SAN 失败，沿用现有证书：', err?.message ?? err);
      return bundle;
    }
  }

  fs.mkdirSync(CERT_DIR, { recursive: true });

  const hosts = Array.from(new Set(['localhost', '127.0.0.1', os.hostname(), ...lanAddresses()]));
  const altNames = hosts.map((h) =>
    isIP(h) ? ({ type: 7, ip: h } as const) : ({ type: 2, value: h } as const),
  );

  // selfsigned v5 的 generate 是异步的，有效期用 notAfterDate 指定（10 年）
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'wms.local' }], {
    // 不写这行就是 selfsigned 的默认值 sha1
    algorithm: 'sha256',
    keySize: 2048,
    notAfterDate: new Date(Date.now() + 3650 * 86_400_000),
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ] as any,
  });

  fs.writeFileSync(KEY_FILE, pems.private);
  fs.writeFileSync(CERT_FILE, pems.cert);

  return { key: pems.private, cert: pems.cert, generated: true, file: CERT_FILE };
}
