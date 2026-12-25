import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../label-print/label.css';
import { LABEL, type LabelData, type LabelShow } from '../label';
import { buildLabel, layoutCodes } from '../label-print/build';
import { fitLabel } from '../label-print/fit';
import { useLabelPrefs, type LabelPrefs } from '../label-print/prefs';

/** 1mm 在 96dpi 屏幕上的像素数（预览缩放比要用它换算，不读 offsetWidth） */
const MM_PX = 96 / 25.4;

let printRootEl: HTMLElement | null = null;

/**
 * 打印容器：挂在 body 下、在 #root 之外，这样打印时可以只让这一块参与排版。
 * 它平时是**离屏可见**（visibility:hidden 而不是 display:none）—— 标签的自适应
 * 排版要量宽度，display:none 的树里量出来全是 0，字号就无从缩起。
 */
function getPrintRoot(): HTMLElement {
  if (!printRootEl || !document.body.contains(printRootEl)) {
    printRootEl = document.createElement('div');
    printRootEl.id = 'print-root';
    document.body.appendChild(printRootEl);
  }
  return printRootEl;
}

/** 纸面开关 = label.ts 的固定项 + 这台浏览器的三项偏好（合成一份，别在下游各拼各的） */
function withPrefs(prefs: LabelPrefs): LabelShow {
  return { ...LABEL.show, ...prefs };
}

/**
 * 建一张真尺寸标签并跑自适应排版。
 * 内容用命令式建 DOM：版式要「先量后改」（fit 会逐行改字号、必要时截断），
 * 交给 React 渲染就得把测量结果再回流成 state，反而多一轮闪烁。
 */
function LabelSheet({ data, show }: { data: LabelData; show: LabelShow }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const page = buildLabel(data, show);
    el.replaceChildren(page);
    // 先 fit 一次把字号定下来，才能量出"文字占了长边多少"；
    // 码组装上之后再 fit 一次，让空白摊进行间距（顺序反了条码会按错的预算去配）
    fitLabel(page, false);
    layoutCodes(page);
    fitLabel(page);
  }, [data, show]);
  return <div ref={host} />;
}

/**
 * 真正用于打印的标签：**一批一个打印作业**。
 *
 * 渲染到 body 下的独立容器，打印时页面上其它元素 display:none，文档高度就只有这几张标签
 * 的高度；每张标签靠 `label.css` 的 `break-after: page` 各占一页（N 张 = N 页）。
 * 一次 `window.print()` 只弹**一个**打印框，不是 N 个。
 */
export function PrintLabel({ items }: { items: LabelData[] | null }) {
  const [prefs] = useLabelPrefs();
  const show = useMemo(() => withPrefs(prefs), [prefs]);
  if (!items?.length) return null;
  return createPortal(
    <>
      {items.map((d) => (
        // 一批里 SN 不重复（服务端预检就拦了），拿它当键最稳；下标会让 fit 结果串到别的标签上
        <LabelSheet key={d.sn} data={d} show={show} />
      ))}
    </>,
    getPrintRoot(),
  );
}

/**
 * 序列号标签：热敏纸（出厂 80×30mm，尺寸在设置页可改），版式见 `web/src/label.ts`。
 *
 * 屏上是预览：按真实毫米建好、量好字号，再用 transform 缩到放得下。
 * 缩放必须用 transform 而不是 zoom —— fit 要量 clientWidth / offsetTop，
 * zoom 会改动这些布局值在不同内核下的语义，transform 不会。
 */
export default function SerialLabel({ data }: { data: LabelData }) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [prefs] = useLabelPrefs();
  const show = useMemo(() => withPrefs(prefs), [prefs]);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const fit = () => setScale(Math.min(1, el.clientWidth / (LABEL.widthMm * MM_PX)));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const w = LABEL.widthMm * MM_PX;
  const h = LABEL.heightMm * MM_PX;

  return (
    <div ref={box} style={{ width: '100%', maxWidth: w }}>
      {/* 只是预览：打印正文是 #print-root 里那一张，这里再画一张会打出两张 */}
      <div className="label-preview" style={{ width: w * scale, height: h * scale, overflow: 'hidden' }}>
        <div style={{ width: w, height: h, transform: `scale(${scale})`, transformOrigin: 'top left' }}>
          <LabelSheet data={data} show={show} />
        </div>
      </div>
    </div>
  );
}
