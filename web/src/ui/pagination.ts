import { PAGINATION } from '@shared/constants';

/**
 * 表格分页配置的唯一出处。
 *
 * 为什么要有这个文件：九个页面各写了一遍同样的九行，只有两处不同 ——
 * `total` 从哪来、量词是"条/台/次/张/种配置/个账号"。`showSizeChanger`、
 * `pageSizeOptions`、`onChange` 里"页码和每页条数要一起改"这些**真规则**被抄了九份，
 * 改一处忘另一处的表现是"某个页面换每页条数没用"，而那不会报错。
 * 和 `LIMITS`、`stockKey()` 同一个思路：文案与量词留在调用方（那是业务话），
 * 分页行为收在这里。
 *
 * 文案格式必须保持 `共 N <量词>` —— 界面自检按这个格式断言过页码区的合计数。
 */
export function tablePagination({
  page,
  pageSize,
  total,
  unit,
  setPage,
  setPageSize,
}: {
  /** 当前页（1 起） */
  page: number;
  /** 每页条数 */
  pageSize: number;
  /** 总条数：接口给的 total，或本地数组的长度 */
  total: number;
  /** 量词，如 `条` / `台` / `次` / `张` / `种配置` / `个账号` */
  unit: string;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
}) {
  return {
    current: page,
    pageSize,
    total,
    showSizeChanger: true,
    pageSizeOptions: PAGINATION.pageSizes,
    showTotal: (t: number) => `共 ${t} ${unit}`,
    onChange: (p: number, ps: number) => {
      setPage(p);
      setPageSize(ps);
    },
  };
}

/**
 * 本地小表（数据已经在手里、没有页码 state）用的分页。
 *
 * 它和上面那个不是同一个东西：没有 `current` / `onChange`，因为整份数据都在前端。
 * 但仍要走到这里 —— `共 N <量词>` 这个文案格式必须只有一份，界面自检是按它断言合计的；
 * 而且"本地表也允许换每页条数"这件事一旦要改，改的是一处而不是两处。
 */
export function localPagination({ pageSize, unit }: { pageSize: number; unit: string }) {
  return {
    pageSize,
    showTotal: (t: number) => `共 ${t} ${unit}`,
  };
}
