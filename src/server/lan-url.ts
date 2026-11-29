/**
 * 「别人怎么访问这台机器」—— 局域网地址的唯一算法（从 `index.ts` 切出来）。
 *
 * 以前 `services/https.ts` 里有一份逐字相同的 `lanAddresses()`：证书 SAN 要写进去的 IP
 * 和横幅/`/api/health` 报给使用者的 IP 各算各的。两处一样时没人会察觉，
 * 直到有一天只改一处 —— 于是界面上给的地址和证书里签的地址不一致，手机打开就是"证书不受信任"。
 * 现在两边都引这一份。
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { config } from './env.ts';

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

/**
 * 本机对外的主局域网 IP。
 *
 * 用一个 UDP socket "连接"一个地址、读取本地源 IP —— 这是判断"系统默认走哪张网卡"的标准做法。
 * UDP connect 不发送任何数据包、不产生网络流量，只是让内核按路由表选定出口网卡。
 * 好处：自动避开 VirtualBox/VMware 这类虚拟网卡和没有默认路由的适配器，
 * 比枚举网卡再猜网关/描述可靠得多，也不用装任何东西。
 */
function primaryLanIp(): string | null {
  const socket = dgram.createSocket('udp4');
  try {
    socket.connect(53, '8.8.8.8'); // 不发包，仅触发路由选择
    const local = socket.address()?.address;
    if (local && !local.startsWith('127.')) return local;
    return null;
  } catch {
    return null;
  } finally {
    try {
      socket.close();
    } catch {
      // 忽略
    }
  }
}

/** 选一个最能代表"别人怎么访问这台机器"的内网地址（没有默认路由时退到私网地址） */
function lanHost(): string | null {
  const primary = primaryLanIp();
  if (primary) return primary;
  // 完全没有默认路由（隔离网段）时，从本机 IPv4 里挑一个私网地址兜底
  const ips = lanAddresses();
  return ips.find((s) => s.startsWith('192.168.')) ?? ips.find((s) => s.startsWith('10.')) ?? ips[0] ?? null;
}

/** 局域网访问地址（端口 80 省略）。服务自己算，托盘/横幅都问它要，别各自扫描。 */
export function bestLanUrl(): string {
  const suffix = config.port === 80 ? '' : `:${config.port}`;
  const ip = lanHost();
  return ip ? `http://${ip}${suffix}` : `http://localhost${suffix}`;
}

/**
 * 手机相机扫码要用的 https 地址。
 *
 * 以前 `/health` 只有 `lanUrl`（http），界面却把它标成「局域网 HTTPS 地址」——
 * 于是照着抄的人拿到的是 http，手机相机扫码直接不可用（非安全上下文不允许调摄像头）。
 * 这里单独给一个真 https 的；HTTPS=0 时返回 null，让界面能如实说"没启用"，
 * 而不是摆一个看着能用其实打不开的链接。
 */
export function bestLanHttpsUrl(): string | null {
  if (!config.httpsEnabled) return null;
  const ip = lanHost();
  if (!ip) return null;
  const suffix = config.httpsPort === 443 ? '' : `:${config.httpsPort}`;
  return `https://${ip}${suffix}`;
}
