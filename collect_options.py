#!/usr/bin/env python3
"""Срез опционов BTC (Deribit) в JSON — один и тот же скрипт на ПК и в облаке (GitHub Actions).

    python collect_options.py --out data/options --source cloud

Пишет в папку --out:
  latest.json            — последний срез
  history/ГГГГ-ММ.jsonl  — все срезы, по строке на срез (время UTC)
  settlements.json       — расчётные цены Deribit (08:00 UTC = 11:00 МСК)
  journal.json           — журнал пятниц: расчётная цена против коридора недельной и дневной давности
Расчёт коридоров — deribit_snapshot.py (копия scripts/deribit_snapshot.py, сверено с CryptoKeyhole 26.11.2026).
Только стандартная библиотека Python, только публичный API Deribit, без ключей.
Коридор — цена страховки, а не прогноз.
"""
import argparse
import datetime as dt
import glob
import json
import os
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import deribit_snapshot as D  # noqa: E402

UTC = dt.timezone.utc


def pick_expiries(codes, now):
    """4 ближайшие пятницы + месячные (последняя пятница месяца) до 100 дней + ближайшая квартальная."""
    fr = sorted((c for c in codes if D.expiry_dt(c) > now and D.expiry_dt(c).weekday() == 4), key=D.expiry_dt)
    out = fr[:4]
    quarterly = False
    for c in fr:
        e = D.expiry_dt(c)
        last_fri = (e + dt.timedelta(days=7)).month != e.month
        if not last_fri:
            continue
        days = (e - now).days
        if days <= 100 and c not in out:
            out.append(c)
        if e.month in (3, 6, 9, 12) and not quarterly:
            quarterly = True
            if c not in out:
                out.append(c)
    return sorted(out, key=D.expiry_dt)


def snapshot(source):
    now = dt.datetime.now(UTC)
    rows = D.get("get_book_summary_by_currency", currency="BTC", kind="option")
    index = D.get("get_index_price", index_name="btc_usd")["index_price"]
    dvol = None
    try:
        end = int(now.timestamp() * 1000)
        d = D.get("get_volatility_index_data", currency="BTC", start_timestamp=end - 3 * 3600_000,
                  end_timestamp=end, resolution="3600")
        dvol = d["data"][-1][4] if d.get("data") else None
    except Exception:
        pass
    chain = D.parse(rows)
    step = 2500
    levels = [L for L in range(int(index * 0.75) // step * step, int(index * 1.25) + step, step)]
    exps = []
    for c in pick_expiries(chain.keys(), now):
        r = D.analyse(c, chain[c], now)
        if not r:
            continue
        xs, ys = r.pop("_cdf")
        exps.append({
            "expiry": c, "expiry_utc": r["expiry_utc"], "days": r["days"], "forward": r["forward"],
            "p10": round(r["p10"]), "p25": round(r["p25"]), "p50": round(r["p50"]),
            "p75": round(r["p75"]), "p90": round(r["p90"]),
            "atm_iv": round(r["atm_iv"] * 100, 1) if r["atm_iv"] else None,
            "rr25": round(r["rr25"], 2) if r["rr25"] is not None else None,
            "max_pain": r["max_pain"], "oi_btc": round(r["oi_btc"]),
            "pc_ratio": round(r["pc_ratio"], 3) if r["pc_ratio"] else None,
            "probs_below": {str(L): round(D.interp(xs, ys, L), 3) for L in levels},
        })
    return {"t": now.isoformat(timespec="seconds"), "index": round(index, 1),
            "dvol": round(dvol, 1) if dvol else None, "source": source, "expiries": exps}


# ---------- история ----------
def _month_file(out, t_iso):
    return os.path.join(out, "history", t_iso[:7] + ".jsonl")


def load_history(out, months=None):
    files = sorted(glob.glob(os.path.join(out, "history", "*.jsonl")))
    if months:
        files = files[-months:]
    res = {}
    for p in files:
        with open(p, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    s = json.loads(line)
                    res[s["t"]] = s
    return [res[k] for k in sorted(res)]


def append_history(out, snaps):
    """Добавить срезы в history/ГГГГ-ММ.jsonl без дублей (ключ — время среза)."""
    os.makedirs(os.path.join(out, "history"), exist_ok=True)
    have = {s["t"] for s in load_history(out)}
    added = 0
    for s in sorted(snaps, key=lambda x: x["t"]):
        if s["t"] in have:
            continue
        with open(_month_file(out, s["t"]), "a", encoding="utf-8") as f:
            f.write(json.dumps(s, ensure_ascii=False, separators=(",", ":")) + "\n")
        have.add(s["t"])
        added += 1
    return added


def import_old_snapshots(out, folder):
    """Старые срезы scripts/deribit_snapshot.py (data/snapshots/srez_*.json) — в историю."""
    snaps = []
    for p in glob.glob(os.path.join(folder, "srez_*.json")):
        try:
            d = json.load(open(p, encoding="utf-8"))
            t = dt.datetime.fromisoformat(d["time_msk"]).astimezone(UTC).isoformat(timespec="seconds")
            exps = []
            for r in d["expiries"]:
                exps.append({
                    "expiry": r["expiry"], "expiry_utc": r["expiry_utc"], "days": r["days"], "forward": r["forward"],
                    "p10": round(r["p10"]), "p25": round(r["p25"]), "p50": round(r["p50"]),
                    "p75": round(r["p75"]), "p90": round(r["p90"]),
                    "atm_iv": round(r["atm_iv"] * 100, 1) if r.get("atm_iv") else None,
                    "rr25": round(r["rr25"], 2) if r.get("rr25") is not None else None,
                    "max_pain": r["max_pain"], "oi_btc": round(r["oi_btc"]),
                    "pc_ratio": round(r["pc_ratio"], 3) if r.get("pc_ratio") else None,
                    "probs_below": {k: round(v, 3) for k, v in (r.get("probs_below") or {}).items()},
                })
            snaps.append({"t": t, "index": d.get("index"), "dvol": d.get("dvol"), "source": "pc", "expiries": exps})
        except Exception as e:
            print("пропуск", p, e)
    return append_history(out, snaps)


def merge_remote(out, base, months=2):
    """Подтянуть срезы, собранные облаком (пока ПК был выключен): base — адрес папки data/options/ в репозитории."""
    now = dt.datetime.now(UTC)
    names, y, m = [], now.year, now.month
    for _ in range(months):
        names.append("%04d-%02d.jsonl" % (y, m))
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    snaps = []
    for n in names:
        try:
            req = urllib.request.Request(base.rstrip("/") + "/history/" + n, headers={"User-Agent": "btc-options/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                for line in r.read().decode("utf-8").splitlines():
                    if line.strip():
                        snaps.append(json.loads(line))
        except Exception:
            pass
    return append_history(out, snaps)


# ---------- расчётные цены и журнал пятниц ----------
def settlements():
    res = D.get("get_delivery_prices", index_name="btc_usd", count=60)
    return [{"date": r["date"], "price": r["delivery_price"]} for r in res["data"]]


def verdict(price, e):
    if e["p25"] <= price <= e["p75"]:
        return "в середине (5 из 10)"
    if e["p10"] <= price <= e["p90"]:
        return "внутри 8 из 10"
    return "выше коридора" if price > e["p90"] else "ниже коридора"


def build_journal(history, sett):
    """Для каждой прошедшей пятничной экспирации: срез ~за 7 дней и последний срез за ≥ 20 ч до неё."""
    by_date = {s["date"]: s["price"] for s in sett}
    exps = {}
    for s in history:
        for e in s["expiries"]:
            exps.setdefault(e["expiry"], []).append((s["t"], e))
    rows = []
    for code, lst in exps.items():
        exp = D.expiry_dt(code)
        date = exp.strftime("%Y-%m-%d")
        if date not in by_date:
            continue
        price = by_date[date]

        def pick(lo_h, hi_h, target_h):
            best = None
            for t, e in lst:
                h = (exp - dt.datetime.fromisoformat(t)).total_seconds() / 3600
                if lo_h <= h <= hi_h and (best is None or abs(h - target_h) < abs(best[0] - target_h)):
                    best = (h, t, e)
            return best
        row = {"expiry": code, "date": date, "settle": price}
        for name, rng in (("week", (5 * 24, 9 * 24, 7 * 24)), ("day", (20, 48, 20))):
            b = pick(*rng)
            if b:
                h, t, e = b
                row[name] = {"t": t, "hours_before": round(h), "p10": e["p10"], "p25": e["p25"], "p50": e["p50"],
                             "p75": e["p75"], "p90": e["p90"], "verdict": verdict(price, e)}
        if "week" in row or "day" in row:
            rows.append(row)
    rows.sort(key=lambda r: r["date"], reverse=True)
    return rows


def collect(out, source="pc", old_snapshots=None, remote=None):
    os.makedirs(out, exist_ok=True)
    if old_snapshots:
        import_old_snapshots(out, old_snapshots)
    if remote:
        merge_remote(out, remote)
    snap = snapshot(source)
    append_history(out, [snap])
    with open(os.path.join(out, "latest.json"), "w", encoding="utf-8") as f:
        json.dump(snap, f, ensure_ascii=False, indent=1)
    try:
        sett = settlements()
        with open(os.path.join(out, "settlements.json"), "w", encoding="utf-8") as f:
            json.dump(sett, f, ensure_ascii=False, indent=0)
    except Exception:
        p = os.path.join(out, "settlements.json")
        sett = json.load(open(p, encoding="utf-8")) if os.path.exists(p) else []
    journal = build_journal(load_history(out, months=3), sett)
    with open(os.path.join(out, "journal.json"), "w", encoding="utf-8") as f:
        json.dump(journal, f, ensure_ascii=False, indent=1)
    return snap


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "options"))
    ap.add_argument("--source", default="pc")
    a = ap.parse_args()
    s = collect(a.out, a.source)
    print("срез %s · индекс %s · DVOL %s · экспираций %d" % (s["t"], s["index"], s["dvol"], len(s["expiries"])))
