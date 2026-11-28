import { useEffect, useState } from 'react';

/**
 * 输入防抖：值停下来 `delay` 毫秒后才对外用。
 *
 * 为什么在库机型页需要它：那三个初步筛选（型号 / CPU / 显卡）是**边输边筛**的，
 * 而 model-stats 每次都要把全部在库序列号取出来在内存里分组（万级库约几十毫秒起）。
 * 逐字符发请求等于自己给自己压测，还会让表格每敲一个字闪一次。
 *
 * 只用于**基本类型**（string/number/boolean）：对象每次渲染都是新引用，
 * 依赖比较永远不相等，会变成不停重设定时器。
 */
export function useDebounced<T extends string | number | boolean>(value: T, delay = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return settled;
}
