#!/usr/bin/env python3
"""Срез опционов BTC на Deribit: коридоры, шансы, max pain, ATM IV, RR25.

Только стандартная библиотека Python 3.8+. Данные — публичный API Deribit, без ключей.

Примеры:
  python scripts/deribit_snapshot.py                     # ближайшие 4 пятницы
  python scripts/deribit_snapshot.py --expiries 27NOV26 25DEC26 --levels 55000 60000 61676 65000 70000
  python scripts/deribit_snapshot.py --settlements 20    # последние расчётные цены (08:00 UTC)

Результат печатается и сохраняется в data/snapshots/srez_ГГГГ-ММ-ДД_ЧЧММ_MSK.json.

Как считается (тот же метод, что в чате):
  * F — форвард экспирации (underlying_price у Deribit), T — время до 08:00 UTC в годах.
  * Цена пута в $ = mark_price (в BTC) × F. Выше F путы берутся из коллов по паритету: P = C + K − F.
  * Функция распределения: CDF(K) = ΔP / ΔK между соседними страйками, монотонно сглажена.
  * Перцентили 10/25/50/75/90 и шансы «ниже уровня» — интерполяцией по CDF.
  * Max pain — страйк с минимальной суммарной выплатой держателям опционов (по OI Deribit).
  * ATM IV — mark_iv страйка, ближайшего к F; RR25 — IV колла с дельтой 0.25 минус IV пута с дельтой −0.25 (форвардные дельты Black-76).
"""
import argparse, datetime as dt, json, math, os, sys, urllib.request, urllib.parse

API = "https://www.deribit.com/api/v2/public/"
MSK = dt.timezone(dt.timedelta(hours=3))
MONTHS = {m: i for i, m in enumerate("JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(), 1)}


def get(method, **params):
    url = API + method + ("?" + urllib.parse.urlencode(params) if params else "")
    req = urllib.request.Request(url, headers={"User-Agent": "btc-options-snapshot/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.load(r)
    if "result" not in data:
        raise RuntimeError(f"Deribit {method}: {data}")
    return data["result"]


def ncdf(x):
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def expiry_dt(code):  # 27NOV26 -> 2026-11-27 08:00 UTC
    d, m, y = int(code[:-5]), MONTHS[code[-5:-2]], 2000 + int(code[-2:])
    return dt.datetime(y, m, d, 8, 0, tzinfo=dt.timezone.utc)


def parse(rows):
    """Группирует опционы по экспирации."""
    out = {}
    for r in rows:
        try:
            _, exp, k, cp = r["instrument_name"].split("-")
        except ValueError:
            continue
        if r.get("mark_price") is None:
            continue
        e = out.setdefault(exp, {"calls": {}, "puts": {}, "F": [], "vol": []})
        side = "calls" if cp == "C" else "puts"
        e[side][float(k)] = {
            "mark": float(r["mark_price"]),
            "iv": (float(r["mark_iv"]) / 100) if r.get("mark_iv") else None,
            "oi": float(r.get("open_interest") or 0),
            "vol24": float(r.get("volume") or 0),
            "name": r["instrument_name"],
        }
        if r.get("underlying_price"):
            e["F"].append(float(r["underlying_price"]))
    return out


def interp(xs, ys, x):
    if x <= xs[0]:
        return ys[0]
    if x >= xs[-1]:
        return ys[-1]
    for i in range(1, len(xs)):
        if x <= xs[i]:
            t = (x - xs[i - 1]) / (xs[i] - xs[i - 1])
            return ys[i - 1] + t * (ys[i] - ys[i - 1])


def analyse(exp, e, now):
    T = max((expiry_dt(exp) - now).total_seconds(), 60) / (365 * 86400)
    F = sorted(e["F"])[len(e["F"]) // 2]
    strikes = sorted(set(e["calls"]) & set(e["puts"]))
    if len(strikes) < 5:
        return None
    # цены путов в $ по всей сетке страйков
    P = []
    for k in strikes:
        if k < F:
            P.append(e["puts"][k]["mark"] * F)
        else:
            P.append(e["calls"][k]["mark"] * F + k - F)
    # CDF в серединах интервалов
    mids, cdf = [], []
    for i in range(1, len(strikes)):
        mids.append((strikes[i] + strikes[i - 1]) / 2)
        cdf.append(min(1.0, max(0.0, (P[i] - P[i - 1]) / (strikes[i] - strikes[i - 1]))))
    for i in range(1, len(cdf)):  # монотонность
        cdf[i] = max(cdf[i], cdf[i - 1])
    xs, ys = [strikes[0]] + mids + [strikes[-1]], [0.0] + cdf + [1.0]

    def pct(q):
        for i in range(1, len(ys)):
            if ys[i] >= q and ys[i] > ys[i - 1]:
                t = (q - ys[i - 1]) / (ys[i] - ys[i - 1])
                return xs[i - 1] + t * (xs[i] - xs[i - 1])
        return xs[-1]

    # max pain
    allk = sorted(set(e["calls"]) | set(e["puts"]))
    def payout(s):
        c = sum(v["oi"] * max(s - k, 0) for k, v in e["calls"].items())
        p = sum(v["oi"] * max(k - s, 0) for k, v in e["puts"].items())
        return c + p
    max_pain = min(allk, key=payout)
    # ATM IV
    katm = min(strikes, key=lambda k: abs(k - F))
    ivs = [x for x in (e["calls"][katm]["iv"], e["puts"][katm]["iv"]) if x]
    atm = sum(ivs) / len(ivs) if ivs else None
    # RR25 по форвардным дельтам
    def delta_curve(side):
        pts = []
        for k in strikes:
            iv = e[side][k]["iv"]
            if not iv:
                continue
            d1 = (math.log(F / k) + 0.5 * iv * iv * T) / (iv * math.sqrt(T))
            d = ncdf(d1) if side == "calls" else ncdf(d1) - 1
            pts.append((d, iv))
        return sorted(pts)
    rr = None
    try:
        c, p = delta_curve("calls"), delta_curve("puts")
        ivc = interp([d for d, _ in c], [v for _, v in c], 0.25)
        ivp = interp([d for d, _ in p], [v for _, v in p], -0.25)
        rr = (ivc - ivp) * 100
    except Exception:
        pass
    oi_c = sum(v["oi"] for v in e["calls"].values())
    oi_p = sum(v["oi"] for v in e["puts"].values())
    top = sorted([v for v in list(e["calls"].values()) + list(e["puts"].values())], key=lambda v: -v["vol24"])[:5]
    return {
        "expiry": exp, "expiry_utc": expiry_dt(exp).isoformat(), "days": round(T * 365, 2), "forward": round(F, 1),
        "p10": pct(0.10), "p25": pct(0.25), "p50": pct(0.50), "p75": pct(0.75), "p90": pct(0.90),
        "atm_iv": atm, "rr25": rr, "max_pain": max_pain,
        "oi_btc": oi_c + oi_p, "pc_ratio": (oi_p / oi_c) if oi_c else None,
        "top_volume_24h": [v["name"] for v in top if v["vol24"] > 0],
        "_cdf": (xs, ys),
    }


def prob_below(res, level):
    xs, ys = res["_cdf"]
    return interp(xs, ys, level)


def fridays_ahead(codes, now, n):
    fut = sorted((c for c in codes if expiry_dt(c) > now and expiry_dt(c).weekday() == 4), key=expiry_dt)
    return fut[:n]


def k(v):
    return f"${v / 1000:.1f}k"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--expiries", nargs="*", help="коды Deribit, например 27NOV26 25DEC26")
    ap.add_argument("-n", type=int, default=4, help="сколько ближайших пятниц взять (по умолчанию 4)")
    ap.add_argument("--levels", nargs="*", type=float, default=[], help="уровни для шансов, в $")
    ap.add_argument("--settlements", type=int, help="показать N последних расчётных цен и выйти")
    ap.add_argument("--from-json", help="взять цепочку из сохранённого ответа get_book_summary (для проверки)")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "data", "snapshots"))
    a = ap.parse_args()

    if a.settlements:
        res = get("get_delivery_prices", index_name="btc_usd", count=a.settlements)
        for r in res["data"]:
            print(f"{r['date']}  ${r['delivery_price']:,.2f}")
        return

    now = dt.datetime.now(dt.timezone.utc)
    if a.from_json:
        rows = json.load(open(a.from_json, encoding="utf-8"))
        rows = rows.get("result", rows) if isinstance(rows, dict) else rows
        index = None
    else:
        rows = get("get_book_summary_by_currency", currency="BTC", kind="option")
        index = get("get_index_price", index_name="btc_usd")["index_price"]
    chain = parse(rows)
    codes = a.expiries or fridays_ahead(chain.keys(), now, a.n)

    dvol = None
    if not a.from_json:
        try:
            end = int(now.timestamp() * 1000)
            d = get("get_volatility_index_data", currency="BTC", start_timestamp=end - 3 * 3600_000,
                    end_timestamp=end, resolution="3600")
            dvol = d["data"][-1][4] if d.get("data") else None
        except Exception:
            pass

    stamp = now.astimezone(MSK)
    print(f"Срез Deribit: {stamp:%d.%m.%Y %H:%M} МСК" + (f" · индекс BTC ${index:,.0f}" if index else "")
          + (f" · DVOL {dvol:.1f}" if dvol else ""))
    print(f"{'Экспирация':<11}{'Медиана':>9}{'5 из 10':>17}{'8 из 10':>17}{'ATM IV':>8}{'RR25':>7}{'MaxPain':>9}{'OI, BTC':>10}{'P/C':>6}")
    out = []
    for c in codes:
        if c not in chain:
            print(f"{c}: нет в цепочке")
            continue
        r = analyse(c, chain[c], now)
        if not r:
            continue
        print(f"{expiry_dt(c).astimezone(MSK):%d.%m}{'':<6}{k(r['p50']):>9}{k(r['p25']) + '–' + k(r['p75']):>17}"
              f"{k(r['p10']) + '–' + k(r['p90']):>17}{(r['atm_iv'] or 0) * 100:>7.1f}%{(r['rr25'] or 0):>7.1f}"
              f"{k(r['max_pain']):>9}{r['oi_btc']:>10,.0f}{(r['pc_ratio'] or 0):>6.2f}")
        if a.levels:
            print("   шансы: " + " · ".join(
                f"ниже {k(L)} {prob_below(r, L) * 100:.0f}%" for L in a.levels))
        if r["top_volume_24h"]:
            print("   оборот 24ч: " + ", ".join(r["top_volume_24h"]))
        r["probs_below"] = {str(int(L)): prob_below(r, L) for L in a.levels}
        r.pop("_cdf")
        out.append(r)

    os.makedirs(a.out, exist_ok=True)
    path = os.path.join(a.out, f"srez_{stamp:%Y-%m-%d_%H%M%S}_MSK.json")  # секунды: два запуска в одну минуту не затирают друг друга
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"time_msk": stamp.isoformat(), "index": index, "dvol": dvol, "expiries": out}, f,
                  ensure_ascii=False, indent=1)
    print(f"Сохранено: {os.path.normpath(path)}")


if __name__ == "__main__":
    main()
