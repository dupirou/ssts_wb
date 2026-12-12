import copy
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import publish_changes  # noqa: E402


class PublishChangesTests(unittest.TestCase):
    now = datetime(2026, 12, 12, 2, 0, tzinfo=timezone.utc)
    path = 'dist/data/competitions/beijing/rounds.json'

    def test_poll_and_case_only_can_skip_with_recent_snapshot(self):
        before = {
            'checked_at': (self.now - timedelta(hours=8)).isoformat(),
            'updated_at': (self.now - timedelta(days=2)).isoformat(),
            'items': [{'id': 'heat', 'participants': [{'name': 'CHEN Jie', 'rank': 2, 'result': '1:24.000'}]}],
        }
        after = copy.deepcopy(before)
        after['checked_at'] = after['updated_at'] = self.now.isoformat()
        after['items'][0]['participants'][0]['name'] = 'Chen Jie'
        self.assertTrue(publish_changes.metadata_only(self.path, before, after, self.now))
        for field, value in [('name', 'LI Jie'), ('rank', 1), ('result', '1:23.800')]:
            changed = copy.deepcopy(after)
            changed['items'][0]['participants'][0][field] = value
            self.assertFalse(publish_changes.metadata_only(self.path, before, changed, self.now))
        self.assertFalse(
            publish_changes.metadata_only(self.path, before, {**after, 'update_status': 'error'}, self.now)
        )

    def test_keep_daily_snapshot_freshness_when_no_heartbeat(self):
        before = {'checked_at': (self.now - timedelta(hours=25)).isoformat(), 'items': []}
        after = {'checked_at': self.now.isoformat(), 'items': []}
        self.assertFalse(publish_changes.metadata_only(self.path, before, after, self.now))
        self.assertFalse(publish_changes.metadata_only(self.path, {'checked_at': None, 'items': []}, after, self.now))

    def test_time_is_not_ignored_for_forecasts_and_schedules(self):
        before = {'generated_at': (self.now - timedelta(seconds=1)).isoformat()}
        after = {'generated_at': self.now.isoformat()}
        self.assertFalse(
            publish_changes.metadata_only('data/forecast-archive/2026-12-12.json', before, after, self.now)
        )
        self.assertFalse(publish_changes.metadata_only('dist/data/beijing.json', before, after, self.now))
