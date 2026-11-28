import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { PrintLabel, type LabelData } from './components/SerialLabel';
import type { SerialItem } from './types';

/**
 * 标签打印引擎（全局单例）。
 *
 * 打印是"一次一张"的串行过程：渲染一张 → 调起打印 → 打完再换下一张。
 * 一次往打印队列塞多页容易丢张，所以队列放在这里统一驱动，
 * 侧栏的补打入口和库位管理的批量补打共用同一个引擎，避免出现两份队列逻辑。
 */

type LabelPrintCtx = {
  /** 按顺序打印这些标签；空数组什么都不做 */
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
  };
}

export function LabelPrintProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<LabelData[]>([]);
  const printLabels = useCallback((items: LabelData[]) => {
    if (items.length) setQueue(items);
  }, []);

  // 队首就是当前要打的那张；空队列时取下标得到 undefined，归成 null 交给 PrintLabel
  const { current, rest } = useMemo(() => ({ current: queue[0] ?? null, rest: queue.slice(1) }), [queue]);

  useEffect(() => {
    if (!current) return;
    const t = setTimeout(() => {
      window.print();
      setQueue(rest);
    }, 250);
    return () => clearTimeout(t);
  }, [current, rest]);

  const value = useMemo(() => ({ printLabels, printing: queue.length > 0 }), [printLabels, queue.length]);

  return (
    <Ctx.Provider value={value}>
      {children}
      <PrintLabel data={current} />
    </Ctx.Provider>
  );
}

export function useLabelPrint() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useLabelPrint 必须在 LabelPrintProvider 内使用');
  return ctx;
}
