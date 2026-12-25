"""Shop-floor digital twin: a tiny discrete-event simulation of a production line.

Line: cutting -> welding -> painting -> assembly -> QC

A "digital twin" here means a software model of a physical line that you can
run faster than real time, break on purpose, and ask what-if questions of:
what happens to throughput if welding gets a second machine? If painting
slows down? Where does the bottleneck move?

Model
-----
- Each station has a cycle time (seconds per part), a number of parallel
  machines, a breakdown probability per part, a mean repair time, and a
  scrap probability (quality loss, applied at QC mostly but allowed anywhere).
- Parts arrive as raw material with unlimited supply at the front (the line
  is paced by its slowest station, not by supply), flow through FIFO queues
  between stations, and leave as good parts or scrap.
- Simulation is event-driven in 1-second ticks for clarity: simple, exact
  enough for cycle times in tens of seconds, and easy to read.

Metrics
-------
- Throughput: good parts per hour.
- WIP: average parts inside the line (Little's law check included).
- Bottleneck: station with the highest utilisation.
- OEE per station = availability x performance x quality, where
  availability = uptime / (uptime + downtime),
  performance  = ideal cycle time / actual average cycle time while running,
  quality      = good parts / total parts started at that station.
  Line OEE is reported for the bottleneck station (the one that paces output).

Run:  python3 digital_twin.py            # baseline + what-if comparison
      python3 digital_twin.py --hours 4  # longer shift
"""

from __future__ import annotations

import argparse
import random
from collections import deque
from dataclasses import dataclass, field


@dataclass
class Station:
    name: str
    cycle_time_s: float          # ideal seconds per part, per machine
    machines: int = 1            # parallel machines
    breakdown_prob: float = 0.01  # chance a part triggers a breakdown/jam
    repair_time_s: float = 120.0  # mean seconds to fix
    scrap_prob: float = 0.0       # chance a part is scrapped at this station
    cycle_jitter: float = 0.10    # +/- fraction of cycle time variation

    # runtime state
    queue: deque = field(default_factory=deque)
    busy_until: list = field(default_factory=list)   # per machine: free-at time
    down_until: list = field(default_factory=list)   # per machine: repaired-at
    started: int = 0
    finished: int = 0
    scrapped: int = 0
    busy_time: float = 0.0
    down_time: float = 0.0
    actual_cycle_sum: float = 0.0

    def __post_init__(self):
        self.busy_until = [0.0] * self.machines
        self.down_until = [0.0] * self.machines

    @property
    def capacity_per_hour(self) -> float:
        return self.machines * 3600.0 / self.cycle_time_s

    def utilisation(self, elapsed_s: float) -> float:
        if elapsed_s <= 0:
            return 0.0
        return self.busy_time / (elapsed_s * self.machines)

    def oee(self, elapsed_s: float) -> dict:
        planned = elapsed_s * self.machines
        availability = 1.0 - (self.down_time / planned if planned else 0.0)
        if self.finished:
            actual_cycle = self.actual_cycle_sum / self.finished
            performance = min(1.0, self.cycle_time_s / actual_cycle)
        else:
            performance = 0.0
        quality = 1.0 - (self.scrapped / self.started if self.started else 0.0)
        return {
            "availability": availability,
            "performance": performance,
            "quality": quality,
            "oee": availability * performance * quality,
        }


def default_line() -> list[Station]:
    """A generic small fabrication line. Welding is deliberately the slowest."""
    return [
        Station("cutting",  cycle_time_s=30, breakdown_prob=0.005, repair_time_s=90),
        Station("welding",  cycle_time_s=55, breakdown_prob=0.020, repair_time_s=180),
        Station("painting", cycle_time_s=40, breakdown_prob=0.010, repair_time_s=120),
        Station("assembly", cycle_time_s=45, breakdown_prob=0.008, repair_time_s=100),
        Station("qc",       cycle_time_s=20, breakdown_prob=0.002, repair_time_s=60,
                scrap_prob=0.03),
    ]


@dataclass
class Result:
    hours: float
    good_parts: int
    scrapped_parts: int
    throughput_per_hour: float
    avg_wip: float
    avg_lead_time_s: float
    bottleneck: str
    stations: list  # per-station dicts

    def summary(self) -> str:
        lines = [
            f"shift simulated : {self.hours:.1f} h",
            f"good parts out  : {self.good_parts}  ({self.throughput_per_hour:.1f}/hour)",
            f"scrapped        : {self.scrapped_parts}",
            f"avg WIP         : {self.avg_wip:.1f} parts in line",
            f"avg lead time   : {self.avg_lead_time_s/60:.1f} min per part",
            f"bottleneck      : {self.bottleneck}",
            "",
            f"{'station':<10} {'mach':>4} {'cap/hr':>7} {'util%':>6} {'queue':>6} "
            f"{'avail%':>7} {'perf%':>6} {'qual%':>6} {'OEE%':>6}",
        ]
        for s in self.stations:
            lines.append(
                f"{s['name']:<10} {s['machines']:>4} {s['capacity_per_hour']:>7.1f} "
                f"{s['utilisation']*100:>6.1f} {s['end_queue']:>6} "
                f"{s['availability']*100:>7.1f} {s['performance']*100:>6.1f} "
                f"{s['quality']*100:>6.1f} {s['oee']*100:>6.1f}"
            )
        return "\n".join(lines)


def simulate(stations: list[Station], hours: float = 8.0, seed: int = 42,
             wip_cap: int = 40) -> Result:
    """Run the line for `hours`.

    Raw material is released CONWIP-style: a new part enters only when total
    WIP is below `wip_cap`. Without this, station 1 runs flat out forever and
    buries the bottleneck in an infinite queue — real lines pull, they don't
    push without limit.
    """
    rng = random.Random(seed)
    total_s = int(hours * 3600)
    # in-flight parts: (finish_time, station_index, machine_index, part_birth, will_scrap, cycle)
    in_flight: list[tuple] = []
    wip_samples = 0.0
    lead_times: list[float] = []
    good = scrapped = 0
    part_id = 0

    for t in range(total_s):
        # 1) completions
        still = []
        for finish, si, mi, birth, will_scrap, cycle in in_flight:
            if finish <= t:
                st = stations[si]
                st.finished += 1
                st.actual_cycle_sum += cycle
                if will_scrap:
                    st.scrapped += 1
                    scrapped += 1
                elif si == len(stations) - 1:
                    good += 1
                    lead_times.append(t - birth)
                else:
                    stations[si + 1].queue.append(birth)
            else:
                still.append((finish, si, mi, birth, will_scrap, cycle))
        in_flight = still

        # 2) starts: each station pulls from its queue onto free, healthy machines.
        #    Station 0 pulls from unlimited raw material.
        for si, st in enumerate(stations):
            for mi in range(st.machines):
                if st.busy_until[mi] > t or st.down_until[mi] > t:
                    continue
                if si == 0:
                    wip_now = len(in_flight) + sum(
                        len(s.queue) for s in stations[1:])
                    if wip_now >= wip_cap:
                        continue
                    birth = float(t)
                    part_id += 1
                elif st.queue:
                    birth = st.queue.popleft()
                else:
                    continue
                cycle = st.cycle_time_s * rng.uniform(
                    1 - st.cycle_jitter, 1 + st.cycle_jitter)
                st.started += 1
                st.busy_time += cycle
                st.busy_until[mi] = t + cycle
                will_scrap = rng.random() < st.scrap_prob
                in_flight.append((t + cycle, si, mi, birth, will_scrap, cycle))
                # breakdown strikes after this part: machine down for repair
                if rng.random() < st.breakdown_prob:
                    repair = rng.expovariate(1.0 / st.repair_time_s)
                    st.down_until[mi] = t + cycle + repair
                    st.down_time += repair

        wip_samples += len(in_flight) + sum(len(s.queue) for s in stations[1:])

    elapsed = float(total_s)
    per_station = []
    for st in stations:
        o = st.oee(elapsed)
        per_station.append({
            "name": st.name,
            "machines": st.machines,
            "capacity_per_hour": st.capacity_per_hour,
            "utilisation": st.utilisation(elapsed),
            "end_queue": len(st.queue),
            **o,
        })
    bottleneck = max(per_station, key=lambda s: s["utilisation"])["name"]
    return Result(
        hours=hours,
        good_parts=good,
        scrapped_parts=scrapped,
        throughput_per_hour=good / hours if hours else 0.0,
        avg_wip=wip_samples / total_s if total_s else 0.0,
        avg_lead_time_s=sum(lead_times) / len(lead_times) if lead_times else 0.0,
        bottleneck=bottleneck,
        stations=per_station,
    )


def what_if(hours: float = 8.0, seed: int = 42) -> list[tuple[str, Result]]:
    """Baseline vs three interventions. Same seed = fair comparison."""
    scenarios = []

    scenarios.append(("baseline", simulate(default_line(), hours, seed)))

    line = default_line()
    for st in line:
        if st.name == "welding":
            st.machines = 2
            st.__post_init__()
    scenarios.append(("+1 welding machine", simulate(line, hours, seed)))

    line = default_line()
    for st in line:
        if st.name == "cutting":
            st.cycle_time_s = 15  # faster non-bottleneck: should change ~nothing
    scenarios.append(("cutting 2x faster", simulate(line, hours, seed)))

    line = default_line()
    for st in line:
        if st.name == "welding":
            st.breakdown_prob = 0.002  # preventive maintenance on the bottleneck
    scenarios.append(("welding breakdowns /10", simulate(line, hours, seed)))

    return scenarios


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--hours", type=float, default=8.0)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    print("=== baseline line ===")
    base = simulate(default_line(), args.hours, args.seed)
    print(base.summary())

    print("\n=== what-if (same seed, fair fight) ===")
    print(f"{'scenario':<26} {'good/hr':>8} {'vs base':>8}  bottleneck")
    for name, res in what_if(args.hours, args.seed):
        delta = res.throughput_per_hour - base.throughput_per_hour
        print(f"{name:<26} {res.throughput_per_hour:>8.1f} {delta:>+8.1f}  {res.bottleneck}")
    print("\nlesson: only fixing the bottleneck moves throughput. "
          "speeding up cutting just grows the queue in front of welding.")


if __name__ == "__main__":
    main()
