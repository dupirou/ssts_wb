"""Guard the inputs shared by historical training and live predictions."""

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
from collect_prediction_laps import verified_times
from collect_prediction_relays import appearances


class PredictionSources(unittest.TestCase):
    def test_archive_identity_and_finish_must_both_match(self):
        row = dict(official_skater_id=23, country='CHN', starting_position=2, result='42.250')
        source = dict(
            skaters_id=23,
            started_for_nf_code='CHN',
            starting_position=2,
            final_result='42.250',
            lap=[{'LapNumber': str(i + 1), 'LapTime': value} for i, value in enumerate(['6.250'] + ['9.000'] * 4)],
        )
        self.assertEqual(verified_times(row, [source], 500), [6250] + [9000] * 4)
        for override in [
            dict(skaters_id=25),
            dict(started_for_nf_code='JPN'),
            dict(starting_position=3),
            dict(final_result='42.251'),
            dict(lap=source['lap'][:-1]),
        ]:
            self.assertIsNone(verified_times(row, [{**source, **override}], 500))
        self.assertIsNone(verified_times(row, [source, source], 500))
        self.assertIsNone(verified_times(row, [source], 1000))

    def test_relay_appearances_need_four_confirmed_ids_and_a_timestamp(self):
        def team(*ids, result='4:00.000'):
            return dict(
                final_result=result,
                event_result_round_heats_competitors_team_members=[dict(skaters_id=i) for i in ids],
            )

        key = 'event_result_round_heats_competitors'
        rows = [
            team(4, 3, 2, 1),
            team(5, 6, 7, 8, result='DNS'),
            team(9, 10, 11, 11),
            team(12, 13, 14, 15, 16),
            team(17, 18, 19),
        ]
        heat = {key: rows, 'date': '2025-10-09T10:23:12.000Z', 'status': 'Finished', 'result_status': 'Official'}
        self.assertEqual(appearances(heat, 'Montréal'), ('2025-10-09T14:23:12Z', [1, 2, 3, 4]))
        for override in [dict(date=''), dict(status='Scheduled'), dict(result_status='Unofficial'), {key: rows[1:]}]:
            self.assertIsNone(appearances({**heat, **override}, 'Montréal'))
        with self.assertRaises(ValueError):
            appearances({**heat, key: rows + [team(1, 5, 6, 7)]}, 'Montréal')

    def test_training_workload_contains_only_milan_season_appearances(self):
        archive = json.loads((ROOT / 'tools/prediction/relay-history.json').read_text())
        self.assertEqual(len(archive), 6)
        self.assertEqual(sum(len(heats) for heats in archive.values()), 136)
        self.assertEqual(sum(len(row[-1]) for heats in archive.values() for row in heats), 2196)
        for event, heats in archive.items():
            self.assertTrue(event.startswith('2025-26-'))
            self.assertEqual(len(heats), len({row[0] for row in heats}))
            for _, stamp, distance, ids in heats:
                self.assertTrue('2025-07-01' < stamp < '2026-04-01')
                self.assertIn(distance, {2000, 3000, 5000})
                self.assertEqual(len(ids) % 4, 0)
                self.assertEqual(ids, sorted(set(ids)))
