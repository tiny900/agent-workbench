#!/usr/bin/env python3
"""Q3 销售数据分析：按地区、产品、月份聚合，输出关键指标表。

用法: python3 outputs/analyze.py
输入: uploads/q3_sales.csv
"""
import csv
import os
from collections import defaultdict

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV = os.path.join(BASE, "uploads", "q3_sales.csv")

MONTHS = ["07", "08", "09"]
MONTH_LABEL = {"07": "7月", "08": "8月", "09": "9月"}


def load():
    rows = []
    with open(CSV, newline="", encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            rows.append({
                "date": r["date"],
                "month": r["date"][5:7],
                "region": r["region"],
                "product": r["product"],
                "units": int(r["units"]),
                "unit_price": float(r["unit_price"]),
                "returns": int(r["returns"]),
            })
    return rows


def agg(rows):
    units = sum(r["units"] for r in rows)
    rev = sum(r["units"] * r["unit_price"] for r in rows)
    ret = sum(r["returns"] for r in rows)
    ret_val = sum(r["returns"] * r["unit_price"] for r in rows)
    return {
        "revenue": rev,
        "units": units,
        "returns": ret,
        "return_rate": ret / units if units else 0,
        "ret_value": ret_val,
        "net_revenue": rev - ret_val,
        "asp": rev / units if units else 0,
        "rows": len(rows),
    }


def group(rows, keyfn):
    out = defaultdict(list)
    for r in rows:
        out[keyfn(r)].append(r)
    return {k: agg(v) for k, v in out.items()}


def table(title, data, keys, sort_key=None):
    print(f"\n### {title}")
    print("| 维度 | 销售额 | 销量 | 退货件数 | 退货率 | 退货金额 | 净销售额 |")
    print("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    items = list(data.items())
    if sort_key:
        items.sort(key=sort_key, reverse=True)
    for k, v in items:
        print(f"| {k} | {v['revenue']:,.1f} | {v['units']:,} | {v['returns']:,} | "
              f"{v['return_rate']*100:.2f}% | {v['ret_value']:,.1f} | {v['net_revenue']:,.1f} |")


def main():
    rows = load()
    total = agg(rows)
    print(f"总记录数: {total['rows']}  日期范围: {min(r['date'] for r in rows)} ~ {max(r['date'] for r in rows)}")
    table("总计", {"Q3 合计": total}, None)

    by_region = group(rows, lambda r: r["region"])
    table("按地区", by_region, None, sort_key=lambda kv: kv[1]["revenue"])

    by_product = group(rows, lambda r: r["product"])
    table("按产品", by_product, None, sort_key=lambda kv: kv[1]["revenue"])

    by_month = group(rows, lambda r: r["month"])
    print("\n### 按月")
    print("| 月份 | 销售额 | 销量 | 退货件数 | 退货率 | 退货金额 | 净销售额 |")
    print("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    prev = None
    for m in MONTHS:
        v = by_month[m]
        mom = ""
        if prev:
            mom = f" (环比 {(v['revenue']/prev['revenue']-1)*100:+.1f}%)"
        print(f"| {MONTH_LABEL[m]} | {v['revenue']:,.1f} | {v['units']:,} | {v['returns']:,} | "
              f"{v['return_rate']*100:.2f}% | {v['ret_value']:,.1f} | {v['net_revenue']:,.1f}{mom} |")
        prev = v

    by_rp = group(rows, lambda r: f"{r['region']} / {r['product']}")
    table("地区 × 产品", by_rp, None, sort_key=lambda kv: kv[1]["revenue"])

    print("\n### 明细（按日期）")
    print("| 日期 | 地区 | 产品 | 销量 | 单价 | 销售额 | 退货 | 退货率 |")
    print("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |")
    for r in sorted(rows, key=lambda x: x["date"]):
        rev = r["units"] * r["unit_price"]
        print(f"| {r['date']} | {r['region']} | {r['product']} | {r['units']:,} | {r['unit_price']} | "
              f"{rev:,.1f} | {r['returns']} | {r['returns']/r['units']*100:.2f}% |")

    # 地区×产品×月 的退货率热点
    print("\n### 退货率最高明细（单条记录，退货率降序）")
    for r in sorted(rows, key=lambda x: -(x["returns"] / x["units"])):
        if r["returns"] / r["units"] >= 0.07:
            print(f"  {r['date']} {r['region']:5s} {r['product']:8s} 销量 {r['units']:4d} 退货 {r['returns']:2d} "
                  f"= {r['returns']/r['units']*100:5.2f}% 销售额 {r['units']*r['unit_price']:,.1f}")

    print("\n### 产品 × 月份（销售额）")
    prods = ["Notebook", "Pen", "Backpack"]
    print("| 产品 | 7月 | 8月 | 9月 | Q3 合计 |")
    print("| --- | ---: | ---: | ---: | ---: |")
    for prod in prods:
        cells = []
        for m in MONTHS:
            sub = [r for r in rows if r["product"] == prod and r["month"] == m]
            cells.append(f"{agg(sub)['revenue']:,.1f}" if sub else "—")
        tot = group(rows, lambda r: r["product"])[prod]["revenue"]
        print(f"| {prod} | " + " | ".join(cells) + f" | {tot:,.1f} |")

    print("\n### 收入集中度")
    for prod in prods:
        v = group(rows, lambda r: r["product"])[prod]
        print(f"  {prod}: 销售额占比 {v['revenue']/total['revenue']*100:.1f}%, 销量占比 {v['units']/total['units']*100:.1f}%")
    for reg in ["East", "North", "South"]:
        v = group(rows, lambda r: r["region"])[reg]
        print(f"  {reg}: 销售额占比 {v['revenue']/total['revenue']*100:.1f}%")

    # 会议纪要相关点验证
    print("\n### 关键验证点")
    north_bp_aug = [r for r in rows if r["region"] == "North" and r["product"] == "Backpack" and r["month"] == "08"]
    for r in north_bp_aug:
        print(f"  North Backpack 8月: 销量 {r['units']}, 退货 {r['returns']}, 退货率 {r['returns']/r['units']*100:.2f}%")
    sb = [r for r in rows if r["region"] == "South" and r["product"] == "Backpack"]
    for r in sb:
        print(f"  South Backpack: {r['date']} 销量 {r['units']} 退货 {r['returns']} 销售额 {r['units']*r['unit_price']:,.1f}")
    ep = group(rows, lambda r: r["region"])["East"]
    print(f"  East 合计: 销量 {ep['units']}, 销售额 {ep['revenue']:,.1f}; Pen: "
          f"{group(rows, lambda r: r['region']+r['product'])['EastPen']['units']} 件")

    # 输出 CSV 汇总供报告引用
    out = os.path.join(BASE, "outputs", "summary_by_region_product.csv")
    with open(out, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["region", "product", "revenue", "units", "returns", "return_rate", "net_revenue"])
        for key, v in sorted(by_rp.items()):
            reg, prod = key.split(" / ")
            w.writerow([reg, prod, f"{v['revenue']:.2f}", v["units"],
                        v["returns"], f"{v['return_rate']*100:.2f}%", f"{v['net_revenue']:.2f}"])
    print(f"\n已写出: {out}")


if __name__ == "__main__":
    main()
