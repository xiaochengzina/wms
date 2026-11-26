# -*- coding: utf-8 -*-
"""把 Sheet1 的数据整表导出成 JSON，并统计在库/已出库数量。"""
import json
import os
import sys
from datetime import datetime, date
from openpyxl import load_workbook

# 输入表路径必须显式给。原来这里写死了某个人微信下载目录里的一个具体文件名，
# 还写死了 D:\WMS —— 换台机器就只能改源码，README 说的"两步导入"第一步实际跑不起来。
if len(sys.argv) < 2:
    print("用法：python scripts/xlsx-to-json.py <入库表.xlsx> [输出目录]")
    sys.exit(1)
path = sys.argv[1]
if not os.path.exists(path):
    print("找不到表格文件：" + path)
    sys.exit(1)

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(root, ".artifacts")
out = os.path.join(out_dir, "sheet1-rows.json")

wb = load_workbook(path, data_only=True, read_only=True)
ws = wb["Sheet1"]


def cell_text(v):
    if v is None:
        return ""
    if isinstance(v, (datetime, date)):
        return v.strftime("%Y-%m-%d")
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


rows = []
empty_streak = 0
for idx, r in enumerate(ws.iter_rows(min_row=3, values_only=True), start=3):
    vals = list(r[:12]) + [None] * max(0, 12 - len(r))
    cells = [cell_text(v) for v in vals[:12]]
    if not any(cells):
        empty_streak += 1
        # 连续 200 行全空就认为数据结束（Excel 尾部有大量空行）
        if empty_streak >= 200 and rows:
            break
        continue
    empty_streak = 0
    rows.append({
        "rowNo": idx,
        "date": cells[0],
        "model": cells[1],
        "cpu": cells[2],
        "gpu": cells[3],
        "mem": cells[4],
        "price": cells[5],
        "sn": cells[6],
        "handler": cells[7],
        "outDate": cells[8],
        "outPrice": cells[9],
        "outHandler": cells[10],
        "remark": cells[11],
    })

wb.close()

in_stock = [r for r in rows if not r["outDate"]]
sold = [r for r in rows if r["outDate"]]
no_sn = [r for r in rows if not r["sn"]]

# 重复 SN（同表内）
seen = {}
dups = []
for r in rows:
    sn = r["sn"].strip().upper()
    if not sn:
        continue
    if sn in seen:
        dups.append(sn)
    else:
        seen[sn] = r["rowNo"]

summary = {
    "totalRows": len(rows),
    "inStock": len(in_stock),
    "sold": len(sold),
    "noSn": len(no_sn),
    "dupSnInFile": len(dups),
    "dupSnSamples": dups[:10],
    "models": len({r["model"] for r in rows if r["model"]}),
    "dateRange": [min(r["date"] for r in rows if r["date"]), max(r["date"] for r in rows if r["date"])],
}

os.makedirs(out_dir, exist_ok=True)
with open(out, "w", encoding="utf-8") as f:
    json.dump({"summary": summary, "rows": rows}, f, ensure_ascii=False)

with open(os.path.join(out_dir, "sheet1-summary.json"), "w", encoding="utf-8") as f:
    json.dump(summary, f, ensure_ascii=False, indent=1)

print("ok")
