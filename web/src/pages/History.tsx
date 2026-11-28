/**
 * 出入库记录 —— 页面只做装配。
 *
 * 两个 Tab、详情抽屉、共用的行形状与导出/详表助手都在 ./history/ 下；
 * 原来 832 行挤在一个文件里，改一处要在两个 Tab 之间来回滚（见 docs/审查标准.md 的行数红线）。
 * 拆之前先给 `test:ui` 补了 history-truth / history-filter / history-drawer / history-moves
 * 四条**按列**对接口真值的断言 —— 巨页拆分真正危险的不是编译不过，而是某一列接错却只有流程断言。
 */
import { Tabs } from 'antd';
import PageContainer from '../ui/PageContainer';
import { FlowTab } from './history/FlowTab';
import { MoveTab } from './history/MoveTab';

export default function History() {
  return (
    <PageContainer title="出入库记录" desc="每一次出入库和库位移动都在这里，可按单号、SN、型号、日期筛选并导出">
      <Tabs
        items={[
          { key: 'flows', label: '出入库记录', children: <FlowTab />, destroyOnHidden: true },
          { key: 'moves', label: '库位移动记录', children: <MoveTab />, destroyOnHidden: true },
        ]}
      />
    </PageContainer>
  );
}
