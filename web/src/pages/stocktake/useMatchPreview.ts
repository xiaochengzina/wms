import { Form, type FormInstance } from 'antd';
import { useQuery, type QueryKey } from '@tanstack/react-query';
import { api } from '../../api';
import { stockKey } from '../../queryKeys';
import { useDebounced } from '../../hooks/useDebounced';
import type { MatchPreview, SpecFilter } from './types';

/**
 * 建单前的专项命中预览（从 `useStocktakeState` 抽出来——那块加进来把状态层顶破了 400 行，
 * 而它自成一个依赖单元：只吃仓库 / 库位 / 条件，吐预览三态）。
 */

/**
 * 把空串/纯空白清成 null。
 *
 * 必须清：后端 `specProductWhere` 是"填了才加条件"，而 `''` 经 `contains` 会匹配一切 ——
 * 于是"用户没填"和"填了个空"在结果上不一样，界面预览会显示成一个看不懂的数字。
 */
export function cleanFilter(f?: SpecFilter | null): SpecFilter | null {
  if (!f) return null;
  const out: SpecFilter = {};
  for (const k of ['model', 'cpu', 'gpu', 'ram', 'disk'] as const) {
    const v = String(f[k] ?? '').trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

export function useMatchPreview<V extends { filter?: SpecFilter | null }>(
  createForm: FormInstance<V>,
  warehouseId?: string | null,
  locationId?: string | null,
) {
  const watchedFilter = Form.useWatch('filter', createForm);

  /**
   * 预览走后端聚合，不在前端数 `/stock/serials`——那个接口一次最多 500 行
   * （`LIMITS.pageSizeMax`），上千台时数出来的是**截断后的假分布**。
   *
   * `useDebounced` 只吃基本类型（对象每次渲染都是新引用，会变成不停重设定时器），
   * 所以先把条件序列化成一个字符串再防抖。
   */
  const filterKey = useDebounced(
    JSON.stringify({ wh: warehouseId ?? '', loc: locationId ?? '', f: cleanFilter(watchedFilter) ?? {} }),
    350,
  );

  /**
   * **键里那份，而不是当前输入那份**——这是这一屏的关键。
   * 防抖期间用当前输入值算标签、用防抖结果算数字，界面会说谎：
   * 走查抓到过「专项条件命中 9 台」而接口给的是 3，那个 9 是还没筛时的台数
   * （标签跟着输入立刻变、数字要等请求）。同理，`enabled` 也跟着键里的仓库，
   * 否则刚选上仓库那一刻会用**旧的（空）仓库 id** 发一次请求，400「请选择仓库」
   * 变成弹窗里一闪而过的红色「命中数没取到」。
   */
  // 一份 JSON 而不是 `a|b|c` 位置串：型号名是入库时自由填的文本，带个 `|` 就会把后面那段截歪
  const keyed = JSON.parse(filterKey) as { wh: string; loc: string; f: SpecFilter };
  const { wh: keyWarehouseId, f: previewFilter } = keyed;

  const query = useQuery<MatchPreview>({
    queryKey: stockKey('stocktake-match-preview', filterKey) as QueryKey,
    queryFn: () =>
      api.get<MatchPreview>(
        `/stocktakes/match-preview?warehouseId=${keyWarehouseId}${keyed.loc ? `&locationId=${keyed.loc}` : ''}` +
          Object.entries(previewFilter)
            .map(([k, v]) => `&${k}=${encodeURIComponent(String(v))}`)
            .join(''),
      ),
    enabled: !!keyWarehouseId,
    staleTime: 5_000,
  });

  return {
    watchedFilter: watchedFilter as SpecFilter | undefined,
    /** 预览数字**对应的那份**条件（不是界面上正在输入的那份），标签只能按它算 */
    previewFilter,
    preview: keyWarehouseId ? query.data ?? null : null,
    loading: !!keyWarehouseId && query.isFetching,
    error: keyWarehouseId && query.isError ? String((query.error as Error)?.message ?? query.error) : '',
  };
}
