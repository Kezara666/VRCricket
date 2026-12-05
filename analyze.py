"""Summarise recorded play from logs/play-*.jsonl.

Usage: python analyze.py [--last N] [--file logs/play-YYYYMMDD.jsonl] [--detail]
"""
import argparse
import glob
import json
import math
import os
import statistics as st

HERE = os.path.dirname(os.path.abspath(__file__))


def load(path):
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file")
    ap.add_argument("--last", type=int, default=30)
    ap.add_argument("--detail", action="store_true")
    a = ap.parse_args()
    path = a.file or max(glob.glob(os.path.join(HERE, "logs", "play-*.jsonl")), key=os.path.getmtime)
    ev = load(path)
    balls = [e for e in ev if e.get("type") == "ball"][-a.last:]
    print(f"{path}: {len(ev)} events, showing last {len(balls)} balls")

    errors = [e for e in ev if e.get("type") == "error"]
    if errors:
        print(f"\nERRORS ({len(errors)}):")
        for e in errors[-5:]:
            print("  ", e.get("msg"), e.get("src"), e.get("line"))

    perf = [e for e in ev if e.get("type") == "perf" and e.get("xr")]
    if perf:
        fps = [p["fps"] for p in perf[-24:]]
        print(f"\nVR fps (last {len(fps)} x 5s): min {min(fps)} avg {round(st.mean(fps))} | worst frame {max(p['maxDtMs'] for p in perf[-24:])} ms")
        heads = [p["head"] for p in perf[-24:]]
        print(f"head pos (avg): x {st.mean(h[0] for h in heads):.2f} y {st.mean(h[1] for h in heads):.2f} z {st.mean(h[2] for h in heads):.2f}")

    if not balls:
        return
    hits = [b for b in balls if b.get("contact")]
    print(f"\nContact {len(hits)}/{len(balls)}  zones: " + ", ".join(
        f"{z} {sum(1 for b in hits if b['contact']['zone'] == z)}" for z in ["middle", "high", "toe", "edge", "handle"]))
    timings = [b["timing"] for b in balls if isinstance(b.get("timing"), int)]
    if timings:
        print(f"Swing timing ms (+late/-early): median {st.median(timings)}  range {min(timings)}..{max(timings)}")
    peaks = [b["peakBatSpeed"] for b in balls if b.get("peakBatSpeed")]
    if peaks:
        print(f"Peak sweet-spot speed m/s: median {st.median(peaks):.1f} max {max(peaks):.1f}")
    if hits:
        print(f"Exit speed km/h: median {st.median(b['contact']['exitKmh'] for b in hits)}  max {max(b['contact']['exitKmh'] for b in hits)}")

    # Where was the bat relative to the ball when the ball reached the bat's depth?
    offs = []
    for b in balls:
        ar = b.get("arrive")
        if ar:
            sgn = 1 if b.get("settings", {}).get("right", True) else -1
            offs.append(((ar["sweet"][0] - ar["ball"][0]) * sgn, ar["sweet"][1] - ar["ball"][1]))
    if offs:
        print(f"Bat vs ball at arrival (median): {st.median(o[0] for o in offs):+.2f} m toward OFF side (+) / leg (-), "
              f"{st.median(o[1] for o in offs):+.2f} m above (+) / below (-)")
        hands = {("right" if b.get("settings", {}).get("right", True) else "left") for b in balls}
        print(f"Batting hand(s) in these balls: {', '.join(sorted(hands))}")

    results = {}
    for b in balls:
        k = b["outcome"]["text"]
        results[k] = results.get(k, 0) + 1
    print("Results: " + ", ".join(f"{k} {v}" for k, v in sorted(results.items(), key=lambda x: -x[1])))
    anomalies = [x for b in balls for x in b.get("anomalies", [])]
    if anomalies:
        print(f"Anomalies: {len(anomalies)}")
        for x in sorted(set(anomalies))[:8]:
            print("  ", x)

    print("\nPer ball:")
    for b in balls:
        c = b.get("contact") or {}
        ar = b.get("arrive") or {}
        off = ""
        if ar:
            sgn = 1 if b.get("settings", {}).get("right", True) else -1
            off = f"bat {(ar['sweet'][0]-ar['ball'][0])*sgn:+.2f} off {ar['sweet'][1]-ar['ball'][1]:+.2f} up"
        print(f"  {b['del']['type']:<10} {b['del']['kmh']:>3}km/h  {b['outcome']['text']:<12} near {b.get('nearMiss')!s:<6} "
              f"timing {b.get('timing')!s:<8} peak {b.get('peakBatSpeed')!s:<6} {off:<18} "
              f"{('zone ' + c['zone'] + ' bat ' + str(c['batSpeed']) + ' exit ' + str(c['exitKmh'])) if c else ''}")
        if a.detail:
            for s in b["samples"][::4]:
                print(f"      t{s['t']:.3f} ball {s['b']} sweet {s['s']} v {s['v']}")


if __name__ == "__main__":
    main()
