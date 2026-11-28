import { useRef } from 'react';
import { AutoComplete } from 'antd';

/** 候选值 → AutoComplete 的 options；空值不进去（后端已去重去空，这里只兜底） */
function toSpecOptions(vals?: string[]) {
  return (vals ?? []).map((value) => ({ value })).filter((o) => o.value !== '');
}

/** 子串匹配、不区分大小写 —— 与后端 `contains` 的口径一致，避免"下拉里能选、选了却查不到" */
function specFilter(input: string, option?: { value?: string }) {
  return String(option?.value ?? '').toLowerCase().includes(input.toLowerCase());
}

/**
 * 型号 / CPU / 显卡这类"下拉候选 + 仍可自由输入"的筛选框。
 *
 * 为什么要有这个包装：antd 的 AutoComplete 在 bubble 阶段就把回车拿去
 * "选中高亮候选"了（rc-select 内部先跑），于是"输了前缀按回车"会变成"按第一条候选查"，
 * 而仓库里输「华为」想看的是**所有**华为机型。要抢在它前面处理，只能在祖先节点的
 * **捕获阶段**收键；而 AutoComplete 的类型不接受 onKeyDownCapture，Form.Item 又必须
 * 把 value/onChange 注给直接子元素 —— 所以包一层 div 并同时充当自定义表单控件。
 *
 * 行为约定：
 * - 直接回车 = 用**输入框里那串**提交（`onSubmit`）；
 * - 按过方向键再回车 = 交给候选选中（`onSelect`），那是明确的"就选这条"；
 * - 输入法组合中的回车不提交；
 * - 不传 `onSubmit` 时就是"边输边生效"的实时筛选框（在库机型页用法，防抖在调用方）。
 */
export function SpecAutoComplete({
  value,
  onChange,
  options,
  placeholder,
  id,
  onSubmit,
  style,
}: {
  /** Form.Item 注入 */
  value?: string;
  /** Form.Item 注入 */
  onChange?: (v: string) => void;
  /** 候选值（来自 /options 的 specs） */
  options?: string[];
  placeholder?: string;
  id?: string;
  onSubmit?: () => void;
  style?: React.CSSProperties;
}) {
  const arrowPicked = useRef(false);

  const onKeyDownCapture = (e: React.KeyboardEvent) => {
    const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      arrowPicked.current = true;
      return;
    }
    if (k !== 'Enter') {
      arrowPicked.current = false;
      return;
    }
    if (e.nativeEvent.isComposing || arrowPicked.current || !onSubmit) {
      arrowPicked.current = false;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    onSubmit();
  };

  return (
    <div style={{ display: 'flex', flex: 1, minWidth: 0 }} onKeyDownCapture={onKeyDownCapture}>
      <AutoComplete
        allowClear
        id={id}
        style={{ flex: 1, minWidth: 140, ...style }}
        value={value ?? ''}
        options={toSpecOptions(options)}
        filterOption={specFilter}
        autoComplete="off"
        defaultActiveFirstOption={false}
        placeholder={placeholder}
        onChange={(v: string) => onChange?.(v ?? '')}
        onSelect={() => onSubmit?.()}
      />
    </div>
  );
}
