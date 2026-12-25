# Shop-Floor Digital Twin

A tiny discrete-event simulation of a production line — a software model of a
factory floor you can run faster than real time, break on purpose, and ask
what-if questions of before spending money on the real thing.

```
cutting ──▶ welding ──▶ painting ──▶ assembly ──▶ QC ──▶ good parts
 30s         55s          40s          45s        20s      (+ scrap)
```

Each station has a cycle time, parallel machines, random breakdowns/jams with
repair times, cycle-time jitter, and scrap probability. Parts are released
CONWIP-style (new part only when WIP is below a cap), flow through FIFO queues,
and leave as good parts or scrap.

## What it measures

- **Throughput** — good parts per hour
- **WIP** — average parts inside the line
- **Lead time** — minutes from release to finished part
- **Bottleneck** — highest-utilisation station (the one pacing the line)
- **OEE** per station = availability × performance × quality

## Run it

```bash
python3 digital_twin.py            # baseline 8h shift + what-if comparison
python3 digital_twin.py --hours 4  # shorter shift
python3 -m unittest -v             # 8 tests
```

Python 3 standard library only. `dashboard.html` is a visual version of the
same line — open it in a browser, watch parts flow, try the what-if controls.

## Sample output

```
=== baseline line ===
shift simulated : 8.0 h
good parts out  : 467  (58.4/hour)
scrapped        : 16
avg WIP         : 38.2 parts in line
avg lead time   : 36.5 min per part
bottleneck      : welding

station    mach  cap/hr  util%  queue  avail%  perf%  qual%   OEE%
cutting       1  120.0   54.6      0    99.2   99.7  100.0   99.0
welding       1   65.5   92.6     37    93.4  100.0  100.0   93.4
painting      1   90.0   67.5      0    96.6   99.8  100.0   96.5
assembly      1   80.0   75.5      0    99.6  100.0  100.0   99.6
qc            1  180.0   33.5      0    99.4  100.0   96.7   96.1

=== what-if (same seed, fair fight) ===
scenario                    good/hr  vs base  bottleneck
baseline                       58.4     +0.0  welding
+1 welding machine             75.6    +17.2  assembly
cutting 2x faster              59.4    +1.0  welding
welding breakdowns /10         62.2    +3.9  welding
```

## The lesson baked in

Only fixing the bottleneck moves throughput. Making cutting twice as fast
gains ~1 part/hour and just grows the queue in front of welding. Adding one
welding machine gains 17/hour — and the bottleneck moves to assembly, which
is exactly what theory of constraints predicts. Preventive maintenance on the
bottleneck (breakdowns ÷10) is the cheap middle option: +3.9/hour, no capex.

## Ideas to extend

- Feed real cycle times from a PLC/sensor log instead of made-up numbers
  (that's when it becomes a true twin, not just a sim)
- Shift patterns, operator breaks, changeovers between product variants
- Energy per part, cost per good part, buffer sizing between stations
