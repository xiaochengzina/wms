import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import JsBarcode from 'jsbarcode';
import { LABEL } from '../label';

export interface LabelData {
  sn: string;
  /** 型号（商品名称） */
  model: string;
  /** 配置描述，如 "i7-1365U · RTX 4050 · 16G/512G" */
  spec?: string;
  /** 商品编码 */
  sku?: string;
  /** 库位编码，如 A-01-02 */
  locationCode?: string;
  /** 入库日期 YYYY-MM-DD */
  inboundAt?: string;
  /** 入库人 */
  handler?: string;
}

/** 把商品配置拼成一行简短描述 */
export function buildSpec(p?: { cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null) {
  if (!p) return '';
  const mem = [p.ram, p.disk].filter(Boolean).join('/');
  return [p.cpu, p.gpu, mem].filter(Boolean).join(' · ');
}

let printRootEl: HTMLElement | null = null;

/** 打印容器：挂在 body 下、在 #root 之外，这样打印时可以只让这一块参与排版 */
function getPrintRoot(): HTMLElement {
  if (!printRootEl || !document.body.contains(printRootEl)) {
    printRootEl = document.createElement('div');
    printRootEl.id = 'print-root';
    document.body.appendChild(printRootEl);
  }
  return printRootEl;
}

/**
 * 真正用于打印的标签。
 * 渲染到 body 下的独立容器，打印时页面上其它元素 display:none，
 * 文档高度就只有一张标签，不会出现"打十几张重复标签"的问题。
 */
export function PrintLabel({ data }: { data: LabelData | null }) {
  if (!data) return null;
  return createPortal(<SerialLabel data={data} preview={false} />, getPrintRoot());
}

/**
 * 序列号标签。
 * 热敏纸打印，只用纯黑，不依赖任何背景色。
 * 屏幕上是等比例预览，打印时由 print.css 钉到纸张左上角。
 */
export default function SerialLabel({ data, preview = true }: { data: LabelData; preview?: boolean }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [barcodeFailed, setBarcodeFailed] = useState(false);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !LABEL.show.barcode || !data.sn) return;

    try {
      JsBarcode(svg, data.sn, {
        format: LABEL.barcode.format,
        width: 2,
        height: 80,
        displayValue: false,
        margin: 0,
        background: '#ffffff',
        lineColor: '#000000',
      });

      // 让条码随标签宽度自适应：把 px 尺寸转成 viewBox，再由 CSS 决定实际大小
      const w = Number(svg.getAttribute('width'));
      const h = Number(svg.getAttribute('height'));
      if (w > 0 && h > 0) {
        svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        svg.removeAttribute('width');
        svg.removeAttribute('height');
      }
      svg.setAttribute('preserveAspectRatio', 'none');
      setBarcodeFailed(false);
    } catch {
      // SN 里出现 CODE128 不支持的字符时，退化成纯文字标签，不至于打空白
      setBarcodeFailed(true);
    }
  }, [data.sn]);

  const { show, fontPt } = LABEL;

  return (
    <div
      className={`serial-label${preview ? ' serial-label-preview' : ''}`}
      style={{
        width: `${LABEL.widthMm}mm`,
        height: `${LABEL.heightMm}mm`,
        padding: `${LABEL.paddingMm}mm`,
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.35mm',
        overflow: 'hidden',
        background: '#ffffff',
        color: '#000000',
        fontFamily: '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif',
        lineHeight: 1.15,
        // 热敏打印：纯黑、不做抗锯齿灰阶
        WebkitFontSmoothing: 'none',
        printColorAdjust: 'exact',
      }}
    >
      {/* 打印时指定纸张尺寸，改 label.ts 的宽高即可 */}
      <style>{`@page { size: ${LABEL.widthMm}mm ${LABEL.heightMm}mm; margin: ${LABEL.pageMarginMm}mm; }`}</style>

      {show.model && (
        <div
          style={{
            fontSize: `${fontPt.model}pt`,
            fontWeight: 700,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            flex: '0 0 auto',
          }}
        >
          {data.model}
        </div>
      )}

      {show.spec && data.spec && (
        <div
          style={{
            fontSize: `${fontPt.spec}pt`,
            fontWeight: 600,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            flex: '0 0 auto',
          }}
        >
          {data.spec}
        </div>
      )}

      {show.barcode && !barcodeFailed && (
        <svg
          ref={svgRef}
          style={{
            width: '100%',
            flex: '1 1 auto',
            minHeight: '6mm',
            display: 'block',
          }}
        />
      )}

      {show.sn && (
        <div
          style={{
            fontSize: `${fontPt.sn}pt`,
            fontWeight: 700,
            fontFamily: 'Consolas, "Courier New", monospace',
            textAlign: 'center',
            letterSpacing: '0.15mm',
            flex: '0 0 auto',
          }}
        >
          {data.sn}
        </div>
      )}

      {(show.location || show.date || show.handler || show.sku) && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
            gap: '1mm',
            fontSize: `${fontPt.meta}pt`,
            fontWeight: 600,
            flex: '0 0 auto',
          }}
        >
          <span>{show.location && data.locationCode ? data.locationCode : ''}</span>
          <span>
            {show.date && data.inboundAt ? data.inboundAt.slice(5) : ''}
            {show.handler && data.handler ? ` ${data.handler}` : ''}
            {show.sku && data.sku ? ` ${data.sku}` : ''}
          </span>
        </div>
      )}
    </div>
  );
}
