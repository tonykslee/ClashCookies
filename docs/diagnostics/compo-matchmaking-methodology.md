# Composition matchmaking analysis: methodology

Companion to the [composition tools assessment](compo-tools-intent-assessment.md). Date: 2026-12-10.

This document contains the whole analysis behind sections 3.1–3.4 of the assessment, so it can be rerun on the same data or applied to better data later.

## Question

Do clans that were actually matched against each other resemble one another, beyond having similar total weight? If so, at which positions in the roster?

## Data

One snapshot of public FWAStats data, `fetchedAt` 2026-12-10T01:29:48Z: 421 catalog clans, each with its latest and previous war roster (`warNo=1` and `warNo=2`). Tags were replaced with salted hashes and no names were kept.

The snapshot is not committed. The copy used has SHA-256 `f0b63a8505262042051ebcec8392fb4f637a2284b39f495b495c33fcf802b4cf`.

The script reads this shape, so any permitted source can be converted to it:

```json
{
  "fetchedAt": "ISO-8601",
  "clans": [
    {
      "c": "anonymous clan id",
      "wars": {
        "1": { "opp": "anonymous opponent id", "m": [[1, "anonymous player id", 18, 175000]] }
      }
    }
  ]
}
```

Each member is `[war map position, player id, town hall, weight]`, with weight 0 when unknown. The keys of `wars` group rosters into comparable sets.

### Source usage restrictions: do not repeat the collection as it was done

Checked on 2026-12-10, `https://fwastats.com/robots.txt` says:

```text
User-agent: *
Crawl-delay: 5
Disallow: /Player/
Disallow: /Clan/
Disallow: /Sync/
```

The snapshot fetched `/Clans.json` once and then `/Clan/{tag}/WarMembers.json` 842 times, two at a time with a 100 ms pause. That is under a disallowed path and far faster than the requested delay. It was not checked before collecting.

- No collector is included here.
- A further crawl needs permission from the site's operator.
- The bot's existing feed sync also requests `/Clan/...` paths, at a much lower rate (by default 6 clans every 15 minutes for war rosters, plus other feeds). This document changes nothing about that; the owner may want to confirm it with the operator.

## Method

1. **Usable roster:** exactly 50 members and at least 30 known weights. Missing weights are interpolated by war map position. Weights are then sorted, strongest first.
2. **Matched pair:** two rosters that each name the other as opponent.
3. **Stand-in comparison:** for each side of a pair, stand-ins are other clans from the opponent's war set whose total-weight gap to this clan is within 25k of the real gap (at least 5 required). For each block of ten ranks, divide the mean difference to real opponents by the mean difference to stand-ins. Intervals resample whole pairs.
4. **Rule ranking:** each similarity rule orders all candidates for a clan; record where the real opponent falls (0 first, 0.5 random).
5. **Range restriction and correlation:** how much random clans differ at each block, and how blocks move together once total weight is removed.
6. **Synthetic matchmakers:** pair the latest-war clans using a known rule, with randomness chosen so the median total gap is near the real 135k, then run step 3 on the result. Repeated with noise added to recorded weights (3k standard deviation per account; 30% of clans round near-180k accounts to 180k). This shows what the method *would* report if each rule were true.
7. **FWA opponent:** whether clans with few similar clans more often had an opponent outside the catalog. Resampled by clan.

## Running it

Python 3.11, standard library only, under a minute. Save the script below as `matchup_analysis.py`.

```powershell
python -I matchup_analysis.py snapshot.json
```

Random seeds are fixed, so the same input gives the same output.

## Limitations

- One snapshot, taken during Clan War League, covering fewer clans than the 394 in the published reference.
- Weights are as of collection, not as of the war.
- No war times, so "was this stand-in searching in the same sync?" cannot be answered.
- Pairs are formed from clan names alone, without war identity, and counted once per unordered pair, so rematches or rosters from different wars could be joined. In this snapshot no pair appeared in both war sets and 1 of 194 pairs joined different sets. Analysis of captured data must pair on the rules in the [capture plan](compo-matchup-capture-plan.md).
- The 50-roster, 30-weight, 25k and 10-rank-block choices were not tuned, but alternatives were not systematically tested.
- The ranks 11–40 rule was picked after seeing results. It needs testing on new data before being relied on.
- Correlation only. Nothing here shows that changing a roster changes who a clan is matched with.

## Output

```text
snapshot 2026-12-10T01:29:48.726Z  usable rosters 469  matched pairs 194
median total-weight gap between matched clans: 135k

1. Real opponents / stand-ins with the same total gap (below 1.00 = real opponents more alike)
   ranks  1-10  0.99  95% 0.90-1.09
   ranks 11-20  0.81  95% 0.75-0.87
   ranks 21-30  0.76  95% 0.72-0.81
   ranks 31-40  0.86  95% 0.81-0.90
   ranks 41-50  0.98  95% 0.92-1.05

2. The same ratios on subsets (ranks 1-10, 11-20, 21-30, 31-40, 41-50)
   latest war only (each clan once)     n=100  0.97  0.82  0.76  0.86  1.00
   previous war only (each clan once)   n= 93  1.02  0.80  0.77  0.85  0.97
   no estimated weights                 n= 29  0.72  0.89  0.83  0.77  0.91
   at most 2 estimated weights each     n=106  0.93  0.76  0.74  0.82  0.98
   lighter half                         n= 97  0.94  0.81  0.76  0.86  0.97
   heavier half                         n= 97  1.05  0.81  0.77  0.86  1.00

3. Mean rank of the real opponent among candidates (0 = always closest, 0.5 = random)
   ranks 11-40, account by account          0.181
   sum of ranks 11-40                       0.198
   whole roster, account by account         0.213
   buckets unweighted, top two merged       0.220
   total weight                             0.259
   total with top 20 counted 2x             0.266
   nonlinear weight cubed                   0.241
   top 20, account by account               0.307
   buckets unweighted                       0.331
   buckets with increasing multipliers      0.368
   weakest 10 only                          0.370
   strongest 10 only                        0.434
   ranks 11-40 plus strongest 10 at weight w:
     w=0.25  0.183
     w=0.5   0.187
     w=1     0.196
     w=2     0.216
   differences (negative = ranks 11-40 rule is better):
     vs total weight                         -0.078  95% -0.099 to -0.057
     vs buckets unweighted, top two merged   -0.039  95% -0.061 to -0.015
     vs whole roster, account by account     -0.032  95% -0.047 to -0.017

4. How much two random clans differ, per account
   ranks  1-10  4.6k
   ranks 11-20  7.2k
   ranks 21-30  10.0k
   ranks 31-40  10.9k
   ranks 41-50  14.2k

4b. Correlation between rank blocks after removing total weight
   ranks  1-10  +1.00  +0.54  -0.03  -0.50  -0.47
   ranks 11-20  +0.54  +1.00  +0.46  -0.43  -0.74
   ranks 21-30  -0.03  +0.46  +1.00  +0.19  -0.77
   ranks 31-40  -0.50  -0.43  +0.19  +1.00  -0.14
   ranks 41-50  -0.47  -0.74  -0.77  -0.14  +1.00

5. Ratios the method reports when the true rule is known (25 runs; ranks 1-10 ... 41-50)
   exact recorded weights
     total weight only                    1.00  1.01  1.00  1.00  1.00
     total + strongest 10                 0.62  0.91  0.99  1.01  1.00
     total + strongest 10, 3x             0.40  0.82  0.97  1.01  1.00
     total + ranks 11-40                  0.98  0.96  0.95  0.97  1.01
     total + every rank                   0.94  0.96  0.98  0.97  0.96
     total + strongest 10 + ranks 11-40   0.71  0.89  0.94  0.97  1.00
   noisy recorded weights
     total weight only                    1.02  0.99  0.99  1.00  1.00
     total + strongest 10                 0.83  0.88  0.98  1.00  1.00
     total + strongest 10, 3x             0.79  0.81  0.95  1.00  1.00
     total + ranks 11-40                  1.01  0.95  0.95  0.97  1.01
     total + every rank                   0.99  0.97  0.96  0.98  0.98
     total + strongest 10 + ranks 11-40   0.89  0.88  0.95  0.97  1.00

6. Wars without an FWA opponent: 69 of 469. Discrimination of 'few similar clans' 0.56 (95% 0.48-0.66, resampled by clan)
   most similar clans     11%
   second quarter         15%
   third quarter          15%
   fewest similar clans   19%
```

## Script

```python
"""Matchup evidence analysis. Standard library only. Usage: python -I matchup_analysis.py snapshot.json"""
import json, math, random, statistics as st, sys

BLOCKS = [(0, 10), (10, 20), (20, 30), (30, 40), (40, 50)]  # ranks 1-10 ... 41-50, strongest first


def interpolate(w):
    """Fill missing (<=0) weights linearly by war-map position; copy the nearest known weight at either end."""
    known = [i for i, x in enumerate(w) if x > 0]
    out = list(w)
    for i, x in enumerate(w):
        if x > 0:
            continue
        a = max((k for k in known if k < i), default=None)
        b = min((k for k in known if k > i), default=None)
        out[i] = w[b] if a is None else w[a] if b is None else w[a] + (w[b] - w[a]) * (i - a) / (b - a)
    return out


def load(path):
    """Usable roster = exactly 50 members and at least 30 known weights."""
    data = json.load(open(path))
    rosters = []
    for clan in data["clans"]:
        for war_no, war in clan["wars"].items():
            members = sorted(war["m"])  # [position, player hash, town hall, weight]
            if len(members) != 50 or sum(m[3] > 0 for m in members) < 30:
                continue
            w = sorted(interpolate([m[3] for m in members]), reverse=True)
            rosters.append({"c": clan["c"], "n": war_no, "opp": war["opp"], "w": w, "T": sum(w),
                            "miss": sum(m[3] <= 0 for m in members)})
    return data, rosters


data, R = load(sys.argv[1])
catalog = {c["c"] for c in data["clans"]}
by_side = {(r["c"], r["opp"]): r for r in R}
pairs, seen = [], set()
for r in R:
    key = tuple(sorted((r["c"], r["opp"])))
    if (r["opp"], r["c"]) in by_side and key not in seen:
        seen.add(key)
        pairs.append((r, by_side[(r["opp"], r["c"])]))
pool = {n: [r for r in R if r["n"] == n] for n in ("1", "2")}
N = len(pairs)
both_ways = pairs + [(b, a) for a, b in pairs]
print(f"snapshot {data['fetchedAt']}  usable rosters {len(R)}  matched pairs {N}")
print(f"median total-weight gap between matched clans: {st.median(abs(a['T'] - b['T']) for a, b in pairs) / 1000:.0f}k")


def dist(a, b, lo, hi):
    return sum(abs(p - q) for p, q in zip(a["w"][lo:hi], b["w"][lo:hi])) / (hi - lo)


# ---------------------------------------------------------------- 1. real opponents vs stand-ins
def stand_ins(x, y):
    """Clans from the opponent's war set with the same signed total gap (+/-25k)."""
    gap = y["T"] - x["T"]
    return [z for z in pool[y["n"]] if z["c"] not in (x["c"], y["c"]) and abs(z["T"] - x["T"] - gap) <= 25000]


def ratios(subset, resample=0):
    """Real/stand-in difference per rank block. Bootstrap resamples whole pairs."""
    rows = []
    for a, b in subset:
        row = [[0, 0] for _ in BLOCKS]
        for x, y in ((a, b), (b, a)):
            c = stand_ins(x, y)
            if len(c) < 5:
                continue
            for k, (lo, hi) in enumerate(BLOCKS):
                row[k][0] += dist(x, y, lo, hi)
                row[k][1] += st.mean(dist(x, z, lo, hi) for z in c)
        rows.append(row)

    def ratio(sample, k):
        return sum(r[k][0] for r in sample) / sum(r[k][1] for r in sample)

    point = [ratio(rows, k) for k in range(5)]
    if not resample:
        return point, None
    random.seed(11)
    boots = [random.choices(rows, k=len(rows)) for _ in range(resample)]
    ci = []
    for k in range(5):
        v = sorted(ratio(s, k) for s in boots)
        ci.append((v[int(.025 * resample)], v[int(.975 * resample)]))
    return point, ci


print("\n1. Real opponents / stand-ins with the same total gap (below 1.00 = real opponents more alike)")
point, ci = ratios(pairs, 1000)
for (lo, hi), p, (a, b) in zip(BLOCKS, point, ci):
    print(f"   ranks {lo + 1:2d}-{hi:2d}  {p:.2f}  95% {a:.2f}-{b:.2f}")

print("\n2. The same ratios on subsets (ranks 1-10, 11-20, 21-30, 31-40, 41-50)")
median_total = st.median((a["T"] + b["T"]) / 2 for a, b in pairs)
for label, subset in [
    ("latest war only (each clan once)", [(a, b) for a, b in pairs if a["n"] == "1" and b["n"] == "1"]),
    ("previous war only (each clan once)", [(a, b) for a, b in pairs if a["n"] == "2" and b["n"] == "2"]),
    ("no estimated weights", [(a, b) for a, b in pairs if a["miss"] == 0 and b["miss"] == 0]),
    ("at most 2 estimated weights each", [(a, b) for a, b in pairs if a["miss"] <= 2 and b["miss"] <= 2]),
    ("lighter half", [(a, b) for a, b in pairs if (a["T"] + b["T"]) / 2 < median_total]),
    ("heavier half", [(a, b) for a, b in pairs if (a["T"] + b["T"]) / 2 >= median_total]),
]:
    p, _ = ratios(subset)
    print(f"   {label:36s} n={len(subset):3d}  " + "  ".join(f"{v:.2f}" for v in p))


# ---------------------------------------------------------------- 3. which rule ranks the real opponent highest
def buckets(w, merge_top=False):
    x = [0] * 7
    for v in w:
        x[0 if v >= 181000 else 1 if v >= 171000 else 2 if v >= 161000 else 3 if v >= 151000
          else 4 if v >= 141000 else 5 if v >= 131000 else 6] += 1
    return [x[0] + x[1]] + x[2:] if merge_top else x


for r in R:
    r["b"], r["bm"] = buckets(r["w"]), buckets(r["w"], True)
LEGACY_STYLE = [6, 5, 4, 3, 2, 1.5, 0.8]


def sum_gap(lo, hi):
    return lambda x, y: abs(sum(x["w"][lo:hi]) - sum(y["w"][lo:hi]))


def by_rank(weights):
    return lambda x, y: sum(k * abs(p - q) for k, p, q in zip(weights, x["w"], y["w"]) if k)


def ranks(rule):
    out = []
    for x, y in both_ways:
        cand = [z for z in pool[y["n"]] if z["c"] != x["c"]]
        d = rule(x, y)
        scores = [rule(x, z) for z in cand]
        out.append((sum(s < d for s in scores) + 0.5 * sum(s == d for s in scores)) / len(cand))
    return out


def mean_rank(rule):
    return st.mean(ranks(rule))


def paired_difference(a, b, resample=2000):
    """Mean rank of rule a minus rule b, 95% interval, resampling whole pairs. Negative = a is better."""
    ra, rb = ranks(a), ranks(b)
    diff = [(ra[i] + ra[i + N] - rb[i] - rb[i + N]) / 2 for i in range(N)]
    random.seed(23)
    v = sorted(st.mean(random.choices(diff, k=N)) for _ in range(resample))
    return st.mean(diff), v[int(.025 * resample)], v[int(.975 * resample)]


RULES = [
    ("ranks 11-40, account by account", by_rank([0] * 10 + [1] * 30 + [0] * 10)),
    ("sum of ranks 11-40", sum_gap(10, 40)),
    ("whole roster, account by account", by_rank([1] * 50)),
    ("buckets unweighted, top two merged", lambda x, y: sum(abs(p - q) for p, q in zip(x["bm"], y["bm"]))),
    ("total weight", sum_gap(0, 50)),
    ("total with top 20 counted 2x", lambda x, y: abs((x["T"] + sum(x["w"][:20])) - (y["T"] + sum(y["w"][:20])))),
    ("nonlinear weight cubed", lambda x, y: abs(sum((v / 150000) ** 3 for v in x["w"]) - sum((v / 150000) ** 3 for v in y["w"]))),
    ("top 20, account by account", by_rank([1] * 20 + [0] * 30)),
    ("buckets unweighted", lambda x, y: sum(abs(p - q) for p, q in zip(x["b"], y["b"]))),
    ("buckets with increasing multipliers", lambda x, y: sum(k * abs(p - q) for k, p, q in zip(LEGACY_STYLE, x["b"], y["b"]))),
    ("weakest 10 only", sum_gap(40, 50)),
    ("strongest 10 only", sum_gap(0, 10)),
]
print("\n3. Mean rank of the real opponent among candidates (0 = always closest, 0.5 = random)")
for name, rule in RULES:
    print(f"   {name:40s} {mean_rank(rule):.3f}")
print("   ranks 11-40 plus strongest 10 at weight w:")
for w in (0.25, 0.5, 1, 2):
    print(f"     w={w:<4}  {mean_rank(by_rank([w] * 10 + [1] * 30 + [0] * 10)):.3f}")

rule = dict(RULES)
print("   differences (negative = ranks 11-40 rule is better):")
for other in ("total weight", "buckets unweighted, top two merged", "whole roster, account by account"):
    m, lo, hi = paired_difference(rule["ranks 11-40, account by account"], rule[other])
    print(f"     vs {other:36s} {m:+.3f}  95% {lo:+.3f} to {hi:+.3f}")

# ---------------------------------------------------------------- 4. range restriction
random.seed(1)
latest = pool["1"]
W = [r["w"] for r in latest]
M = len(W)
sample = [random.sample(range(M), 2) for _ in range(6000)]
TOT = [sum(w) for w in W]


def d_block(a, b, lo, hi):
    return sum(abs(p - q) for p, q in zip(a[lo:hi], b[lo:hi])) / (hi - lo)


print("\n4. How much two random clans differ, per account")
for lo, hi in BLOCKS:
    print(f"   ranks {lo + 1:2d}-{hi:2d}  {st.mean(d_block(W[i], W[j], lo, hi) for i, j in sample) / 1000:.1f}k")


def corr(a, b):
    ma, mb = st.mean(a), st.mean(b)
    num = sum((p - ma) * (q - mb) for p, q in zip(a, b))
    return num / math.sqrt(sum((p - ma) ** 2 for p in a) * sum((q - mb) ** 2 for q in b))


def without_total(values, totals):
    """Residuals of a straight-line fit on total weight."""
    mt, mv = st.mean(totals), st.mean(values)
    slope = sum((t - mt) * (v - mv) for t, v in zip(totals, values)) / sum((t - mt) ** 2 for t in totals)
    return [v - mv - slope * (t - mt) for v, t in zip(values, totals)]


res = [without_total([st.mean(w[lo:hi]) for w in W], TOT) for lo, hi in BLOCKS]
print("\n4b. Correlation between rank blocks after removing total weight")
for (lo, hi), a in zip(BLOCKS, res):
    print(f"   ranks {lo + 1:2d}-{hi:2d}  " + "  ".join(f"{corr(a, b):+.2f}" for b in res))

# ---------------------------------------------------------------- 5. synthetic matchmakers with a known rule
TD = [[abs(a - b) for b in TOT] for a in TOT]
D10, DC, DA = ([[d_block(a, b, lo, hi) for b in W] for a in W] for lo, hi in [(0, 10), (10, 40), (0, 50)])
zT, z10, zC, zA = (st.mean(m[i][j] for i, j in sample) for m in (TD, D10, DC, DA))
MAKERS = {
    "total weight only": lambda i, j: TD[i][j] / zT,
    "total + strongest 10": lambda i, j: TD[i][j] / zT + D10[i][j] / z10,
    "total + strongest 10, 3x": lambda i, j: TD[i][j] / zT + 3 * D10[i][j] / z10,
    "total + ranks 11-40": lambda i, j: TD[i][j] / zT + DC[i][j] / zC,
    "total + every rank": lambda i, j: TD[i][j] / zT + DA[i][j] / zA,
    "total + strongest 10 + ranks 11-40": lambda i, j: TD[i][j] / zT + D10[i][j] / z10 + DC[i][j] / zC,
}


def draw(rule, beta, n=194):
    order = list(range(M))
    random.shuffle(order)
    out, used = [], set()
    for i in order:
        if i in used or len(out) >= n:
            continue
        cand = [j for j in range(M) if j != i and j not in used]
        if not cand:
            break
        v = [rule(i, j) for j in cand]
        low = min(v)
        j = random.choices(cand, weights=[math.exp(-beta * (s - low)) for s in v])[0]
        used |= {i, j}
        out.append((i, j))
    return out


def calibrate(rule):
    """Choose randomness so simulated pairs have about the real median total gap (135k)."""
    lo, hi = 0.3, 60.0
    for _ in range(12):
        beta = math.sqrt(lo * hi)
        random.seed(3)
        gap = st.mean(st.median(TD[i][j] for i, j in draw(rule, beta)) for _ in range(3))
        lo, hi = (beta, hi) if gap > 135000 else (lo, beta)
    return beta


def noisy_weights():
    out = []
    for w in W:
        rounds_top = random.random() < 0.3
        v = [x + random.gauss(0, 3000) for x in w]
        if rounds_top:
            v = [min(x, 180000) if x >= 177000 else x for x in v]
        out.append(sorted(v, reverse=True))
    return out


def sim_ratios(obs, prs):
    T = [sum(w) for w in obs]
    num, den = [0] * 5, [0] * 5
    for i, j in prs:
        for x, y in ((i, j), (j, i)):
            gap = T[y] - T[x]
            c = [z for z in range(M) if z not in (x, y) and abs(T[z] - T[x] - gap) <= 25000]
            if len(c) < 5:
                continue
            for k, (lo, hi) in enumerate(BLOCKS):
                num[k] += d_block(obs[x], obs[y], lo, hi)
                den[k] += st.mean(d_block(obs[x], obs[z], lo, hi) for z in c)
    return [a / b for a, b in zip(num, den)]


print("\n5. Ratios the method reports when the true rule is known (25 runs; ranks 1-10 ... 41-50)")
for noisy in (False, True):
    print("   noisy recorded weights" if noisy else "   exact recorded weights")
    for name, rule in MAKERS.items():
        beta = calibrate(rule)
        random.seed(17)
        runs = []
        for _ in range(25):
            prs = draw(rule, beta)
            runs.append(sim_ratios(noisy_weights() if noisy else W, prs))
        print(f"     {name:36s} " + "  ".join(f"{st.mean(r[k] for r in runs):.2f}" for k in range(5)))

# ---------------------------------------------------------------- 6. does availability predict an FWA opponent?
y = [0 if r["opp"] in catalog else 1 for r in R]


def isolation(r):
    others = [z for z in pool[r["n"]] if z["c"] not in (r["c"], r["opp"])]
    return -sum(math.exp(-0.5 * (dist(r, z, 10, 40) / 4000) ** 2) for z in others) / len(others)


score = [isolation(r) for r in R]


def auc(idx):
    pos = [score[i] for i in idx if y[i]]
    neg = [score[i] for i in idx if not y[i]]
    return sum((p > q) + 0.5 * (p == q) for p in pos for q in neg) / (len(pos) * len(neg))


clans = sorted({r["c"] for r in R})
rows_of = {c: [i for i, r in enumerate(R) if r["c"] == c] for c in clans}
random.seed(8)
boots = sorted(auc([i for c in random.choices(clans, k=len(clans)) for i in rows_of[c]]) for _ in range(200))
print(f"\n6. Wars without an FWA opponent: {sum(y)} of {len(R)}. Discrimination of 'few similar clans' "
      f"{auc(range(len(R))):.2f} (95% {boots[5]:.2f}-{boots[194]:.2f}, resampled by clan)")
order = sorted(range(len(R)), key=lambda i: score[i])
q = len(order) // 4
for k, label in enumerate(["most similar clans", "second quarter", "third quarter", "fewest similar clans"]):
    g = order[k * q:(k + 1) * q] if k < 3 else order[3 * q:]
    print(f"   {label:22s} {100 * sum(y[i] for i in g) / len(g):.0f}%")
```

## Second analysis: non-FWA opponents

Used by the [blacklist intelligence assessment](compo-blacklist-targeting.md). Same snapshot and usable-roster rule. It also counts how many 50-player rosters the existing blacklist sample builder would reject for holding a 181-190k account.

"Non-FWA" means the opponent is outside the catalog, which is **not** the same as blacklist. The p value quoted in the assessment (about 0.03) is a one-sided Fisher test on the two counts in part 5.

### Output

```text
usable rosters 469, non-FWA opponent 69 (14.7%)
  war set 1: 46/250
  war set 2: 23/219

1. 50-player rosters with at least one 181-190k account: 332/471 (70%)

2. Non-FWA rate by total weight (fifths)
   6.96-7.76M  16/93  17.2%  (95% 11-26%)
   7.76-8.00M  13/93  14.0%  (95% 8-22%)
   8.00-8.17M  17/93  18.3%  (95% 12-27%)
   8.17-8.34M  13/93  14.0%  (95% 8-22%)
   8.34-8.82M  10/97  10.3%  (95% 6-18%)

3. Characteristics: FWA-opponent mean, non-FWA mean, and discrimination (0.50 = none; resampled by clan)
                                              FWA  non-FWA   raw          same total weight
   total weight (M)                          8.05     7.99   0.45 (95% 0.37-0.52)
   strongest account (k)                   184.54   184.43   0.49         0.50 (95% 0.43-0.58)
   mean of ranks 1-10 (k)                  181.93   181.65   0.48         0.52 (95% 0.45-0.59)
   mean of ranks 11-40 (k)                 164.22   163.32   0.48         0.55 (95% 0.47-0.64)
   mean of ranks 41-50 (k)                 130.41   127.02   0.40         0.46 (95% 0.36-0.54)
   spread: rank 5 minus rank 45 (k)         47.15    49.79   0.58         0.56 (95% 0.48-0.65)
   accounts 181k or more                     7.08     6.90   0.49         0.52 (95% 0.45-0.59)
   accounts 130k or less                     4.62     5.54   0.57         0.55 (95% 0.47-0.63)
   missing weights                           1.77     1.91   0.53         0.52 (95% 0.44-0.59)
   share of FWA clans with similar core      0.14     0.13   0.44         0.47 (95% 0.38-0.55)

4. Distinct non-FWA opponents: 63. Times each appeared: 1x: 57, 2x: 6
   wars against an opponent seen more than once: 12/69

5. Clans with both wars: 216
   latest war non-FWA after a non-FWA previous war: 8/23
   latest war non-FWA after an FWA previous war:    30/193
```

### Script (`nonfwa_analysis.py`)

```python
"""Non-FWA opponent analysis. Standard library only. Usage: python -I nonfwa_analysis.py snapshot.json

"Non-FWA" means the opponent is not in the FWA catalog. It mixes blacklist clans, random mismatches and any
FWA clan missing from the catalog. The snapshot cannot separate them.
"""
import collections, json, math, random, statistics as st, sys


def interpolate(w):
    known = [i for i, x in enumerate(w) if x > 0]
    out = list(w)
    for i, x in enumerate(w):
        if x > 0:
            continue
        a = max((k for k in known if k < i), default=None)
        b = min((k for k in known if k > i), default=None)
        out[i] = w[b] if a is None else w[a] if b is None else w[a] + (w[b] - w[a]) * (i - a) / (b - a)
    return out


data = json.load(open(sys.argv[1]))
catalog = {c["c"] for c in data["clans"]}
R, all_wars = [], []
for clan in data["clans"]:
    for n, war in clan["wars"].items():
        members = sorted(war["m"])
        all_wars.append(members)
        if len(members) != 50 or sum(m[3] > 0 for m in members) < 30:
            continue
        w = sorted(interpolate([m[3] for m in members]), reverse=True)
        R.append({"c": clan["c"], "n": n, "opp": war["opp"], "w": w, "T": sum(w),
                  "miss": sum(m[3] <= 0 for m in members), "y": 0 if war["opp"] in catalog else 1})
events = sum(r["y"] for r in R)
base = events / len(R)
print(f"usable rosters {len(R)}, non-FWA opponent {events} ({100 * base:.1f}%)")
for n in sorted({r["n"] for r in R}):
    g = [r for r in R if r["n"] == n]
    print(f"  war set {n}: {sum(r['y'] for r in g)}/{len(g)}")

# 1. How many rosters would the existing blacklist sample builder reject for a single 181k-190k account?
fifty = [m for m in all_wars if len(m) == 50]
heavy = sum(any(181000 <= x[3] <= 190000 for x in m) for m in fifty)
print(f"\n1. 50-player rosters with at least one 181-190k account: {heavy}/{len(fifty)} ({100 * heavy / len(fifty):.0f}%)")

# 2. Rate by total weight
print("\n2. Non-FWA rate by total weight (fifths)")
ordered = sorted(R, key=lambda r: r["T"])
k = len(ordered) // 5
for i in range(5):
    g = ordered[i * k:(i + 1) * k] if i < 4 else ordered[4 * k:]
    e, m = sum(r["y"] for r in g), len(g)
    p = e / m
    z = 1.96
    mid = (p + z * z / (2 * m)) / (1 + z * z / m)
    half = z * math.sqrt(p * (1 - p) / m + z * z / (4 * m * m)) / (1 + z * z / m)
    print(f"   {g[0]['T'] / 1e6:.2f}-{g[-1]['T'] / 1e6:.2f}M  {e:2d}/{m}  {100 * p:4.1f}%  (95% {100 * (mid - half):.0f}-{100 * (mid + half):.0f}%)")

# 3. Which characteristics differ? Compare within similar total weight.
pool = {n: [r for r in R if r["n"] == n] for n in ("1", "2")}


def core_distance(a, b):
    return sum(abs(p - q) for p, q in zip(a["w"][10:40], b["w"][10:40])) / 30


for r in R:
    others = [z for z in pool[r["n"]] if z["c"] not in (r["c"], r["opp"])]
    r["similar"] = sum(math.exp(-core_distance(r, z) / 3000) for z in others) / len(others)

FEATURES = [
    ("total weight (M)", lambda r: r["T"] / 1e6),
    ("strongest account (k)", lambda r: r["w"][0] / 1000),
    ("mean of ranks 1-10 (k)", lambda r: st.mean(r["w"][:10]) / 1000),
    ("mean of ranks 11-40 (k)", lambda r: st.mean(r["w"][10:40]) / 1000),
    ("mean of ranks 41-50 (k)", lambda r: st.mean(r["w"][40:]) / 1000),
    ("spread: rank 5 minus rank 45 (k)", lambda r: (r["w"][4] - r["w"][44]) / 1000),
    ("accounts 181k or more", lambda r: sum(x >= 181000 for x in r["w"])),
    ("accounts 130k or less", lambda r: sum(x <= 130000 for x in r["w"])),
    ("missing weights", lambda r: r["miss"]),
    ("share of FWA clans with similar core", lambda r: r["similar"]),
]


def auc(rows, f):
    pos = [f(r) for r in rows if r["y"]]
    neg = [f(r) for r in rows if not r["y"]]
    return sum((p > q) + 0.5 * (p == q) for p in pos for q in neg) / (len(pos) * len(neg))


def residual(f):
    """Feature minus its straight-line fit on total weight."""
    T = [r["T"] for r in R]
    v = [f(r) for r in R]
    mt, mv = st.mean(T), st.mean(v)
    slope = sum((t - mt) * (x - mv) for t, x in zip(T, v)) / sum((t - mt) ** 2 for t in T)
    return lambda r: f(r) - mv - slope * (r["T"] - mt)


clans = sorted({r["c"] for r in R})
rows_of = collections.defaultdict(list)
for r in R:
    rows_of[r["c"]].append(r)
random.seed(5)
resamples = [[r for c in random.choices(clans, k=len(clans)) for r in rows_of[c]] for _ in range(1000)]

print("\n3. Characteristics: FWA-opponent mean, non-FWA mean, and discrimination (0.50 = none; resampled by clan)")
print(f"   {'':38s}{'FWA':>8s}{'non-FWA':>9s}   raw          same total weight")
for i, (name, f) in enumerate(FEATURES):
    a = st.mean(f(r) for r in R if not r["y"])
    b = st.mean(f(r) for r in R if r["y"])
    line = f"   {name:38s}{a:8.2f}{b:9.2f}   {auc(R, f):.2f}"
    if i:
        g = residual(f)
        v = sorted(auc(s, g) for s in resamples)
        line += f"         {auc(R, g):.2f} (95% {v[25]:.2f}-{v[974]:.2f})"
    else:
        v = sorted(auc(s, f) for s in resamples)
        line += f" (95% {v[25]:.2f}-{v[974]:.2f})"
    print(line)

# 4. Are non-FWA opponents recurring clans?
seen = collections.defaultdict(set)
for r in R:
    if r["y"]:
        seen[r["opp"]].add((r["c"], r["n"]))
counts = collections.Counter(len(v) for v in seen.values())
print(f"\n4. Distinct non-FWA opponents: {len(seen)}. Times each appeared: " +
      ", ".join(f"{k}x: {v}" for k, v in sorted(counts.items())))
recurring = sum(len(v) for v in seen.values() if len(v) > 1)
print(f"   wars against an opponent seen more than once: {recurring}/{events}")

# 5. Does the same clan draw non-FWA opponents repeatedly?
both = [c for c in clans if {r["n"] for r in rows_of[c]} >= {"1", "2"}]
flag = {c: {r["n"]: r["y"] for r in rows_of[c]} for c in both}
prev_yes = [c for c in both if flag[c]["2"]]
prev_no = [c for c in both if not flag[c]["2"]]
print(f"\n5. Clans with both wars: {len(both)}")
print(f"   latest war non-FWA after a non-FWA previous war: {sum(flag[c]['1'] for c in prev_yes)}/{len(prev_yes)}")
print(f"   latest war non-FWA after an FWA previous war:    {sum(flag[c]['1'] for c in prev_no)}/{len(prev_no)}")
```
