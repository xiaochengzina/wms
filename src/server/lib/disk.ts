import fs from 'node:fs';
import path from 'node:path';

/** 低于这个剩余空间就开始提醒（GB）。备份默认与库同盘，写满等于同时失去备份能力 */
export const DISK_WARN_GB = 1;

/**
 * 某个文件所在盘的剩余空间（GB），拿不到返回 null。
 *
 * 抽成一份的理由：启动自检要看它（`startup.ts`），例行维护也要看它（P2-23）。
 * 两处各写一遍的话，"阈值是多少、什么算拿不到"就会分叉 —— 而这类判据分叉的表现是
 * "启动时提醒过、跑着跑着磁盘满了却没人说"。
 *
 * Node 20.12+ 才有 `fs.statfsSync`，类型里也可能还没有：
 * 这里用可选签名而不是 `any`，这样 `bavail` / `bsize` 两个字段仍然受类型检查
 * （写错成 `bAvail` 会红，而不是静默算出 NaN）。
 */
export function freeGbFor(filePath: string): number | null {
  try {
    const statfsSync = (fs as unknown as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync;
    if (typeof statfsSync !== 'function') return null;
    const st = statfsSync(path.dirname(filePath));
    return (st.bavail * st.bsize) / 1073741824;
  } catch {
    return null;
  }
}
