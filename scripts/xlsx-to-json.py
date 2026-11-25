# -*- coding: utf-8 -*-
"""把 Sheet1 的数据整表导出成 JSON，并统计在库/已出库数量。"""
import json
import os
from datetime import datetime, date
from openpyxl import load_workbook

path = r"C:\Users\Admin\xwechat_files\wxid_rg3x8koi9z7v22_168f\msg\file\2026-11\新26年入库表 --11.23(1)(1).xlsx"
out_dir = r"D:\WMS\.artifacts"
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
