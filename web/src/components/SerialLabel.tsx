import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import JsBarcode from 'jsbarcode';
import { LABEL, formatLabelTime, formatMoney } from '../label';

export interface LabelData {
  sn: string;
  /** 型号（商品名称） */
  model: string;
  /** CPU */
  cpu?: string | null;
  /** 显卡；空 = 核显 */
  gpu?: string | null;
  /** 内存，如 16G */
  ram?: string | null;
  /** 固态，如 512G */
  disk?: string | null;
  /** 入库时间（ISO 或 Date），显示规则见 formatLabelTime */
  inboundAt?: string | Date | null;
  /** 入库人 */
  handler?: string | null;
  /** 入库价（元） */
  priceYuan?: number | null;
}

/** 把商品配置拼成一行简短描述（库位管理等页面用来做 tooltip） */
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
 * 序列号标签：50×30mm 热敏纸。
 *
 * 版式（从上到下）：
 *   ① 型号                大字加粗
 *   ② CPU · 显卡
 *   ③ 内存/固态      ¥价格  ← 左右分列
 *   ④ 入库时间      入库人  ← 左右分列
 *   ⑤ 条码（居中，宽度 96%，不顶纸边）
 *   ⑥ SN 文字（条码扫不出来时兜底）
 *
 * 只用纯黑，不依赖任何背景色。屏幕上等比预览，打印时由 print.css 钉到纸张左上角。
 */
export default function SerialLabel({
  data,
  preview = true,
}: {
  data: LabelData;
  preview?: boolean;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [barcodeFailed, setBarcodeFailed] = useState(false);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !LABEL.show.barcode || !data.sn) return;

    try {
      JsBarcode(svg, data.sn, {
        format: LABEL.barcode.format,
        width: 2,
        height: 90,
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

  const gpu = data.gpu?.trim() ? data.gpu.trim() : '核显';
  const memory = [data.ram, data.disk].filter(Boolean).join('/');
  const specLine = [show.cpu ? data.cpu : '', show.gpu ? gpu : ''].filter(Boolean).join(' · ');
  const price = show.price ? formatMoney(data.priceYuan) : '';
  const when = show.date ? formatLabelTime(data.inboundAt) : '';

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
        gap: '0.3mm',
        overflow: 'hidden',
        background: '#ffffff',
        color: '#000000',
        fontFamily: '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif',
        lineHeight: 1.12,
        // 热敏打印：纯黑、不做抗锯齿灰阶
        WebkitFontSmoothing: 'none',
        printColorAdjust: 'exact',
      }}
    >
      {/* 打印时指定纸张尺寸，改 label.ts 的宽高即可 */}
      <style>{`@page { size: ${LABEL.widthMm}mm ${LABEL.heightMm}mm; margin: ${LABEL.pageMarginMm}mm; }`}</style>

      {/* ① 型号 */}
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

      {/* ② CPU · 显卡 */}
      {specLine && (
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
          {specLine}
        </div>
      )}

      {/* ③ 内存/固态 + 价格：固态可能很长（512G+1T机械硬盘），让它省略，价格必须完整 */}
      {(memory || price) && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
            gap: '1.5mm',
            fontSize: `${fontPt.meta}pt`,
            fontWeight: 600,
            flex: '0 0 auto',
            minWidth: 0,
          }}
        >
          <span
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {memory}
          </span>
          {price && <span style={{ flex: '0 0 auto', fontWeight: 700 }}>{price}</span>}
        </div>
      )}

      {/* ④ 入库时间 + 入库人：时间优先完整，姓名过长则省略 */}
      {(when || (show.handler && data.handler)) && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
            gap: '1.5mm',
            fontSize: `${fontPt.meta}pt`,
            fontWeight: 600,
            flex: '0 0 auto',
            minWidth: 0,
          }}
        >
          <span style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}>{when}</span>
          {show.handler && data.handler && (
            <span
              style={{
                flex: '1 1 auto',
                minWidth: 0,
                textAlign: 'right',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {data.handler}
            </span>
          )}
        </div>
      )}

      {/* ⑤ 条码：占满剩余高度，宽度 96% 居中，不顶纸边 */}
      {show.barcode && !barcodeFailed && (
        <div
          style={{
            flex: '1 1 auto',
            minHeight: '6mm',
            display: 'flex',
            alignItems: 'stretch',
            justifyContent: 'center',
            paddingTop: '0.4mm',
          }}
        >
          <svg
            ref={svgRef}
            style={{
              width: `${LABEL.barcode.widthPct}%`,
              height: '100%',
              display: 'block',
            }}
          />
        </div>
      )}

      {/* ⑥ SN 文字 */}
      {show.sn && (
        <div
          style={{
            fontSize: `${fontPt.sn}pt`,
            fontWeight: 700,
            fontFamily: 'Consolas, "Courier New", monospace',
            textAlign: 'center',
            letterSpacing: '0.12mm',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            flex: '0 0 auto',
          }}
        >
          {data.sn}
        </div>
      )}
    </div>
  );
}
