/**
 * 一批序列号 → `/stock/resolve` → 结构化结果。
 *
 * 为什么要有这个 hook：出库页和库位页（还有盘点页）干的是同一件事 —— 把扫码枪粘进来的一堆
 * 序列号换成"这是哪台机器、现在在哪个库位"。出库页为此配了三道防护，库位页一道都没有：
 *
 * 1. **去抖 350ms**。没有它，每敲一个字符都会用新 queryKey 重发**整批**请求：
 *    贴 N 个号就是 N 次 POST、O(n²) 字节，扫码枪连扫时最明显。
 * 2. **`LIMITS.serialResolve` 预检**。后端一次最多核对 500 个，超了直接 400。
 *    不预检的话，界面表现为"已识别 600 个号 / 移动 0 台" + 一张空表格，
 *    用户拿不到任何原因（实测贴 600 个号就是这样）。这条还是"界面放行、后端 400"的老坑，
 *    数字必须和后端同一个出处，所以从 `@shared/constants` 取。
 * 3. **失败可见**。`queryFn` 抛出来之后要有人渲染 `isError`，否则它就是个静默的空结果，
 *    和"这批号都不存在"长得一模一样 —— 而后者会引导人去新建档案。
 *
 * 放回一个 hook 里是为了让第三个使用者（盘点页）不用重新抄一遍、也不会抄漏。
 * 各页面自己渲染 `tooMany` / `isError` 的提示条（文案跟着本页动作走），
 * 但**判断条件与数字只有这里一份**。
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { parseSnStrict } from '../utils';
import { stockKey } from '../queryKeys';
import { LIMITS } from '@shared/constants';
import type { SerialItem } from '../types';

/** 后端 /stock/resolve 的单条结果：找到则带完整序列号档案，找不到只有 sn */
export type ResolvedSn = (SerialItem & { found: true }) | { sn: string; found: false };

export interface SnResolveResp {
  items: ResolvedSn[];
}

/** 去抖时长：比人手敲一个字符慢、比扫码枪两条码之间的间隔快 */
const DEBOUNCE_MS = 350;

export function useSnResolve(
  text: string,
  opts: { view: string; enabled?: boolean; staleTime?: number },
) {
  const gate = opts.enabled ?? true;
  const [debounced, setDebounced] = useState(text);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(text), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  /** 提交/清空之后立刻把上一批忘掉，别在 350ms 里去抖出来的空窗里继续显示旧结果 */
  const reset = () => setDebounced('');

  const sns = useMemo(() => parseSnStrict(debounced).sns, [debounced]);
  const tooMany = sns.length > LIMITS.serialResolve;
  /** 输入框当前文本（未去抖）：即时计数，以及"扫到了但取不出序列号"的那几串 */
  const typed = useMemo(() => parseSnStrict(text), [text]);

  const query = useQuery({
    queryKey: stockKey(opts.view, sns),
    queryFn: () => api.post<SnResolveResp>('/stock/resolve', { sns }),
    // tooMany 时根本不要发这个注定 400 的请求
    enabled: gate && sns.length > 0 && !tooMany,
    staleTime: opts.staleTime ?? 0,
  });

  const items = useMemo(() => query.data?.items ?? [], [query.data]);
  const hits = useMemo(() => items.filter((i): i is SerialItem & { found: true } => i.found), [items]);
  const misses = useMemo(() => items.filter((i) => !i.found), [items]);

  return {
    /** 实际发给后端的那一批（已去抖） */
    sns,
    /** 输入框里现在的条数，用于即时计数 */
    typedCount: typed.sns.length,
    /**
     * 扫进来却取不出序列号的那些串（既不是自家标签码，也不像一个号）。
     * 发出去只会换一句"找不到这台机器"，把"扫错码"和"机器真不在系统里"混成一件事，
     * 所以调用方要把它摊在输入框旁边。
     */
    rejected: typed.rejected,
    tooMany,
    maxResolve: LIMITS.serialResolve,
    items,
    hits,
    misses,
    /** 请求还在路上 / 结果条数还没追平输入条数 */
    pending: sns.length > 0 && !tooMany && (query.isPending || query.isFetching) && items.length !== sns.length,
    reset,
    query,
  };
}
