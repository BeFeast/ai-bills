"""K1 runway gate must not extrapolate a short 24h window (2026-11-12 false deny)."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('seat_budget_cov', ROOT / 'ops/seat_budget.py')
seat = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(seat)
from test_seat_budget import NOW, fixture  # noqa: E402


def refill_case(history_hours):
    """seat-a refilled history_hours ago, then burned hard early and idled."""
    state, obs, inventory = fixture(remaining=.72, slope=0)
    reset_a = NOW + 85.6 * 3600
    pts = []
    for minute in range(-int(history_hours * 60), 1, 5):
        age = -minute / 60
        # 28pp in the first 4h after the refill, then flat (live 2026-11-12 shape).
        used = min(.28, .07 * (history_hours - age))
        pts.append([NOW + minute * 60, used])
    state['series']['seat-a|7d'] = {'reset': reset_a, 'pts': pts}
    obs['seat-a']['buckets']['7d'] = (.28, reset_a)
    reset_b = NOW + 166 * 3600
    obs['seat-b']['buckets']['7d'] = (.01, reset_b)
    state['series']['seat-b|7d'] = {'reset': reset_b,
        'pts': [[NOW + m * 60, .01] for m in range(-1440, 1, 5)]}
    return state, obs, inventory


class CoverageTests(unittest.TestCase):
    def test_short_24h_window_after_refill_does_not_brake(self):
        state, obs, inventory = refill_case(10)
        pool = seat.runway(state, obs, inventory, set(), NOW)
        self.assertTrue(pool['known'])
        self.assertEqual(pool['brake_basis'][0], '6')
        self.assertNotIn('24', pool['brake_basis'])
        self.assertFalse(pool['brake'])

    def test_full_24h_window_still_brakes_on_real_burn(self):
        state, obs, inventory = fixture(remaining=.1, slope=.02, reset_hours=20)
        obs['seat-b']['buckets']['7d'] = (.99, NOW + 20 * 3600)
        for point in state['series']['seat-b|7d']['pts']:
            point[1] = .99
        pool = seat.runway(state, obs, inventory, set(), NOW)
        self.assertEqual(pool['brake_basis'], ['6', '24'])
        self.assertTrue(pool['brake'])

    def test_short_window_with_hot_6h_still_brakes(self):
        state, obs, inventory = refill_case(7)  # 24h fit spans 7h; last 6h still hot
        pool = seat.runway(state, obs, inventory, set(), NOW)
        self.assertNotIn('24', pool['brake_basis'])
        self.assertTrue(pool['brake'])


if __name__ == '__main__':
    unittest.main()
