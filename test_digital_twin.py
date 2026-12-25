"""Tests for the shop-floor digital twin. Run: python3 -m unittest -v"""

import unittest

from digital_twin import Station, default_line, simulate, what_if


def perfect_line():
    """No breakdowns, no scrap, no jitter: arithmetic should be exact."""
    return [
        Station("a", cycle_time_s=60, breakdown_prob=0, scrap_prob=0, cycle_jitter=0),
        Station("b", cycle_time_s=30, breakdown_prob=0, scrap_prob=0, cycle_jitter=0),
    ]


class TestTwin(unittest.TestCase):
    def test_bottleneck_paces_throughput(self):
        # station a: 60/hr capacity, b: 120/hr -> line does ~60/hr
        res = simulate(perfect_line(), hours=2, seed=1)
        self.assertEqual(res.bottleneck, "a")
        self.assertAlmostEqual(res.throughput_per_hour, 60, delta=2)

    def test_default_line_bottleneck_is_welding(self):
        res = simulate(default_line(), hours=8, seed=42)
        self.assertEqual(res.bottleneck, "welding")
        # welding capacity 65.5/hr, breakdowns+scrap pull it below that
        self.assertLess(res.throughput_per_hour, 65.5)
        self.assertGreater(res.throughput_per_hour, 40)

    def test_parallel_machine_at_bottleneck_helps(self):
        scenarios = dict(what_if(hours=8, seed=42))
        self.assertGreater(
            scenarios["+1 welding machine"].throughput_per_hour,
            scenarios["baseline"].throughput_per_hour + 5,
        )
        # bottleneck must move off welding once it has two machines
        self.assertNotEqual(scenarios["+1 welding machine"].bottleneck, "welding")

    def test_speeding_non_bottleneck_barely_helps(self):
        scenarios = dict(what_if(hours=8, seed=42))
        gain = (scenarios["cutting 2x faster"].throughput_per_hour
                - scenarios["baseline"].throughput_per_hour)
        self.assertLess(abs(gain), 3)  # theory of constraints in one assert

    def test_oee_components_in_range(self):
        res = simulate(default_line(), hours=8, seed=42)
        for s in res.stations:
            for key in ("availability", "performance", "quality", "oee"):
                self.assertGreaterEqual(s[key], 0.0, (s["name"], key))
                self.assertLessEqual(s[key], 1.0, (s["name"], key))
            self.assertAlmostEqual(
                s["oee"],
                s["availability"] * s["performance"] * s["quality"],
                places=9,
            )

    def test_scrap_reduces_good_output(self):
        line = perfect_line()
        line[-1].scrap_prob = 0.5
        res = simulate(line, hours=2, seed=7)
        self.assertGreater(res.scrapped_parts, 0)
        self.assertLess(res.throughput_per_hour, 45)  # ~half of 60

    def test_deterministic_with_seed(self):
        a = simulate(default_line(), hours=4, seed=99)
        b = simulate(default_line(), hours=4, seed=99)
        self.assertEqual(a.good_parts, b.good_parts)
        self.assertEqual(a.scrapped_parts, b.scrapped_parts)

    def test_wip_positive_and_lead_time_sane(self):
        res = simulate(default_line(), hours=8, seed=42)
        self.assertGreater(res.avg_wip, 1)
        # sum of cycle times is 210s; queueing at welding pushes lead time above it
        self.assertGreater(res.avg_lead_time_s, 210)


if __name__ == "__main__":
    unittest.main()
