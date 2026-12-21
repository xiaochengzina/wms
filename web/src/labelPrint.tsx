import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { PrintLabel } from './components/SerialLabel';
import { LABEL, type LabelData } from './label';
import type { SerialItem } from './types';

/**
 * 标签打印引擎（全局单例）。
 *
 * **一批 = 一个打印作业**：整批标签一次渲染进 `#print-root`，调一次 `window.print()`，
 * 每张各占一页（`label.css` 的 `break-after: page`）。
 *
 * 旧写法是"一张一次 `window.print()`"串行出纸 —— 一次入一台时看不出来，批量入库一上
 * 就是上百个打印确认框（他报的这条）。
 *
 * 但仍然要**分批**：一张标签约 700 个 SVG 节点，几百张塞进同一个作业会让浏览器在生成
 * 打印流时卡住甚至丢页，而"打 100 张出来 87 张"比多弹几个框严重得多。
 * 分批的界线在 `LABEL.printChunkMax`，超过才分，没超过就一个作业、一个框。
 */

/** 这批标签会被拆成几个打印作业 */
export function printJobs(n: number): number {
  return n <= 0 ? 0 : Math.ceil(n / LABEL.printChunkMax);
}

type LabelPrintCtx = {
  /** 打印这些标签（内部按 `printChunkMax` 分批，一批一个作业）；空数组什么都不做 */
  printLabels: (items: LabelData[]) => void;
  /** 是否还有标签没打完（用于禁用重复触发） */
  printing: boolean;
};

const Ctx = createContext<LabelPrintCtx | null>(null);

/** 从机器档案拼出一张标签要的内容：单台价用机器自己的入库成本，不是档案价 */
export function labelOfSerial(r: SerialItem): LabelData {
  return {
    sn: r.sn,
    model: r.product?.name ?? '',
    cpu: r.product?.cpu,
    gpu: r.product?.gpu,
    ram: r.product?.ram,
    disk: r.product?.disk,
    inboundAt: r.inboundAt,
    // 入库人：漏了这一行，补打出来的标签就比入库时自动打印的少一行（README §6 第 4 项）
    handler: r.handler ?? null,
    priceYuan: r.costCents != null ? r.costCents / 100 : null,
    // 备注同理：漏了这一行，勾了「纸面印备注」之后补打的标签仍比入库时少一行
    remark: r.remark ?? null,
  };
}

export function LabelPrintProvider({ children }: { children: ReactNode }) {
  // 每一项是"一个打印作业里的那几张"，而不是一张
  const [batches, setBatches] = useState<LabelData[][]>([]);
  const printLabels = useCallback((items: LabelData[]) => {
    if (!items.length) return;
    const size = Math.max(1, LABEL.printChunkMax);
    const chunks: LabelData[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    setBatches(chunks);
  }, []);

  const current = batches[0] ?? null;

  useEffect(() => {
    if (!current) return;
    // 250ms 是给"这一批全部建好 + 每张跑完自适应排版"留的；
    // 组件卸载（切页 / 换一批）时必须作废，否则会在已经不存在的树上调打印
    let dead = false;
    const t = setTimeout(() => {
      if (dead) return;
      window.print();
      setBatches((b) => b.slice(1));
    }, 250);
    return () => {
      dead = true;
      clearTimeout(t);
    };
  }, [current]);

  const value = useMemo(() => ({ printLabels, printing: batches.length > 0 }), [printLabels, batches.length]);

  return (
    <Ctx.Provider value={value}>
      {children}
      <PrintLabel items={current} />
    </Ctx.Provider>
  );
}

export function useLabelPrint() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useLabelPrint 必须在 LabelPrintProvider 内使用');
  return ctx;
}
