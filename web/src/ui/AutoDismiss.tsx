/**
 * 「刚做完一件事」那张结果卡的自动收场：右上角一个圆环倒计时，走完自己消失。
 *
 * 为什么不是纯计时器：这些卡挂在输入框正上方。人扫完下一台、粘完下一批，
 * 上一张的信息还钉在那儿，就会被读成**这一台**的结果（报上来的原话是
 * "一直停留在这儿会误导其它人"）。所以除了 3 秒计时，
 * **输入框一有动静就立刻收**：聚焦或键入意味着这一张已经读完了、人开始干下一件。
 *
 * 圆环画在卡右上角而不是用 antd `Progress`：这里要的是"随时间匀减速"的观感，
 * 而 `Progress` 的 `percent` 是整数档位（3 秒 = 每 100ms 跳一格，看着像卡顿）。
 *
 * **由父层摆进标题那一行**，不用绝对定位：单机那张卡右边是标签预览，
 * 浮在右上角的环会压住二维码（截图里拍到过）。
 */
import { useEffect, useRef, useState } from 'react';
import { theme } from 'antd';

/** 结果卡停留时长（秒）。只在这一处写，改它不用去两张卡里各改一遍 */
export const DISMISS_SECONDS = 3;

const RING = 34;
const STROKE = 3;
const R = (RING - STROKE) / 2;
const CIRC = 2 * Math.PI * R;

export default function AutoDismiss({ onDismiss }: { onDismiss: () => void }) {
  const { token } = theme.useToken();
  const [leftMs, setLeftMs] = useState(DISMISS_SECONDS * 1000);
  const done = useRef(false);

  const fire = () => {
    if (done.current) return;
    done.current = true;
    onDismiss();
  };

  useEffect(() => {
    // 提交成功时界面会把光标送回扫码框/粘贴框（`focusScan` 那一类），
    // 那一下不是"人开始输入了"，不能算收场信号 —— 所以先让出半秒
    const armedAt = Date.now();
    const tick = Date.now() + DISMISS_SECONDS * 1000;
    const timer = setInterval(() => {
      const rest = tick - Date.now();
      if (rest <= 0) {
        clearInterval(timer);
        fire();
        return;
      }
      setLeftMs(rest);
    }, 100);

    const hit = (e: Event) => {
      if (Date.now() - armedAt < 500) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('input, textarea, [contenteditable="true"], .ant-select-selector')) fire();
    };
    // 键入也算：光标本来就在框里时不会再触发 `focusin`，只等它就漏了
    document.addEventListener('focusin', hit);
    document.addEventListener('keydown', hit);
    return () => {
      clearInterval(timer);
      document.removeEventListener('focusin', hit);
      document.removeEventListener('keydown', hit);
    };
    // 依赖数组**故意是空的**：这张卡的一次显示对应一次倒计时。
    // 挂到 `onDismiss` 上会怎样？父层每次渲染都给一个新函数 → effect 重跑 →
    // `armedAt` 与截止时间一路往后推，卡就再也收不掉了（本仓库禁用 react-hooks 插件，
    // 所以这里不写 disable 注释，只把原因写在这儿）
  }, []);

  const pct = leftMs / (DISMISS_SECONDS * 1000);
  return (
    <div
      // 这环唯一的作用是"这张卡快没了"，读屏里没信息量；也不给它焦点（点它没意义）
      // `position: relative` 是给中间那个倒计时数字定位用的——少了它，数字会跑到
      // 页面上最近的另一个定位祖先里去（改这一版时就这么飞过：环在右上、数字在卡片中间）
      aria-hidden
      style={{ position: 'relative', flex: '0 0 auto', width: RING, height: RING, lineHeight: 0 }}
    >
      <svg width={RING} height={RING} viewBox={`0 0 ${RING} ${RING}`}>
        <circle cx={RING / 2} cy={RING / 2} r={R} fill="none" stroke={token.colorBorderSecondary} strokeWidth={STROKE} />
        <circle
          cx={RING / 2}
          cy={RING / 2}
          r={R}
          fill="none"
          stroke={token.colorSuccess}
          strokeWidth={STROKE}
          strokeLinecap="round"
          strokeDasharray={CIRC}
          strokeDashoffset={CIRC * (1 - pct)}
          transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
        />
      </svg>
      <span
        className="wms-num"
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 12,
          color: token.colorTextTertiary,
          lineHeight: 1,
        }}
      >
        {Math.ceil(leftMs / 1000)}
      </span>
    </div>
  );
}
