"""Already-final official data must not be requested from ISU again."""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import competition_data as data
import build
import isu_results as api
import sync_competitions as sync

CONFIG = {
    'city': 'Vancouver',
    'year': 2026,
    'documents_url': 'https://isu-skating.com/event?tab=documents',
    'results_url': 'https://isu-skating.com/event?tab=results',
}
SOURCE = 'https://isu-d8g8b4b7ece7aphs.a03.azurefd.net/entries.pdf'
EVENT = dict(
    discipline_id=3,
    start_date='2026-10-23',
    event_result_id=11,
    event_id=5,
    name='Women 500 m',
    discipline_type='Singles',
)


def results_page(events):
    frame = [1, '1:["$",null,{"eventResultsData":' + json.dumps(events) + '}]']
    return ('<script>self.__next_f.push(' + json.dumps(frame) + ')</script>').encode()


def stored(rid, status='Official', evidence='official_results', round_='heats', group=None):
    return dict(
        id=f'isu-heat-{rid}',
        source_url=CONFIG['results_url'] + f'&type=11&round={rid}',
        evidence=evidence,
        result_status=status,
        round=round_,
        group=group,
    )


class Recorder:
    def __init__(self, metas=()):
        self.calls, self.metas = [], list(metas)

    def __call__(self, endpoint, form):
        self.calls.append((endpoint, form.get('event_result_round_id')))
        rows = self.metas if endpoint.endswith('get-event-result-round') else []
        return json.dumps(dict(status=200, data=rows)).encode()


def person(name, position, skater_id, row=0):
    return dict(
        event_result_round_heats_competitors_id=row,
        updated_at=f'2026-10-23T17:30:0{row % 10}.000Z',
        skaters=dict(full_name=name),
        started_for_nf_code='CAN',
        skaters_id=skater_id,
        bib_number=str(skater_id),
        starting_position=str(position),
        final_rank=None,
        final_result=None,
        qualification_code=None,
    )


RULE = 'The first and second placed skaters from each race and up to a maximum of two fastest third place skaters qualify for Quarterfinals.'


class HeatFeed:
    """Round 21 enters one skater twice in one lane; round 22 lists one skater in two lanes."""

    def __call__(self, endpoint, form):
        if endpoint.endswith('get-event-result-round'):
            rows = [
                dict(event_result_id=11, event_id=5, event_result_round_id=rid, name='Heats', qualification_rule=RULE)
                for rid in (21, 22)
            ]
        else:
            rid = int(form['event_result_round_id'])
            # The repeat is a second database row: its own id and timestamps, the same skater and lane.
            people = [person('Ann TEST', 1, 101, 1), person('Bea TEST', 2, 102, 2), person('Bea TEST', 2, 102, 3)]
            if rid == 22:
                people[2] = person('Bea TEST', 3, 102, 3)
            rows = [
                dict(
                    event_result_id=11,
                    event_result_round_id=rid,
                    event_result_round_heats_id=rid * 10,
                    name='Heat 1',
                    result_status='Start List',
                    event_result_round_heats_competitors=people,
                )
            ]
        return json.dumps(dict(status=200, data=rows)).encode()


class ReuseTests(unittest.TestCase):
    def test_exact_repeat_rows_collapse_and_one_bad_round_does_not_block_the_rest(self):
        config = dict(CONFIG, isu_event_id=5)
        problems = []
        rounds = api.collect(results_page([EVENT]), config, HeatFeed(), problems=problems)
        # Round 21's repeated row is one skater; round 22's two lanes for one skater are refused alone.
        self.assertEqual([r['source_url'].rsplit('=', 1)[1] for r in rounds], ['21'])
        self.assertEqual([p['name'] for p in rounds[0]['participants']], ['Ann TEST', 'Bea TEST'])
        self.assertEqual(len(problems), 1)
        self.assertIn('Duplicate competitor', problems[0])
        with self.assertRaisesRegex(ValueError, 'Duplicate competitor'):
            api.collect(results_page([EVENT]), config, HeatFeed())

    def test_published_qualification_rules_are_kept_per_scheduled_round(self):
        import build

        rules = {}
        schedule = build.read_schedule('vancouver')
        api.collect(results_page([EVENT]), dict(CONFIG, isu_event_id=5), HeatFeed(), schedule, problems=[], rules=rules)
        # Every round's rule is recorded, a refused round's included; ISU's text is kept as published.
        self.assertEqual(rules, {'2026-10-23/qualifying/women/500/heats/-': RULE})

    def test_an_empty_copy_of_a_raced_entry_is_dropped(self):
        # After the heat ISU filled one of the two rows and left the other empty (2026-10-23).
        raced = dict(person('Bea TEST', 2, 102, 2), final_rank='2', final_result='44.419', qualification_code='Q')
        heat = dict(
            event_result_id=11,
            event_result_round_id=21,
            event_result_round_heats_id=210,
            name='Heat 1',
            result_status='Official',
            event_result_round_heats_competitors=[person('Ann TEST', 1, 101, 1), raced, person('Bea TEST', 2, 102, 3)],
        )
        event, meta = dict(EVENT), dict(event_result_round_id=21, name='Heats')
        parsed = api.heat_items([heat], event, meta, CONFIG['results_url'] + '&type=11&round=21')
        self.assertEqual(
            [(p['name'], p['result']) for p in parsed[0]['participants']], [('Ann TEST', None), ('Bea TEST', '44.419')]
        )
        # Two filled rows that disagree are still refused.
        heat['event_result_round_heats_competitors'][2] = dict(raced, final_result='44.500')
        with self.assertRaisesRegex(ValueError, 'Duplicate competitor'):
            api.heat_items([heat], event, meta, CONFIG['results_url'] + '&type=11&round=21')

    def test_lap_supplement_only_uses_verified_complete_official_splits(self):
        for distance, count, total in [(500, 5, '45.000'), (1000, 9, '1:21.000'), (1500, 14, '2:06.000')]:
            laps = [dict(LapNumber=str(i), LapTime='9.000') for i in range(count, 0, -1)]
            skater = dict(person('Ann TEST', 1, 101), final_rank='1', final_result=total, lap=laps)
            with self.subTest(distance=distance):
                self.assertEqual(api.verified_laps(skater, distance), [9.0] * count)
                for invalid in [
                    laps[:-1],
                    laps[:1] * count,
                    [None] + laps[1:],
                    [dict(laps[0], LapTime='0.000')] + laps[1:],
                    [dict(laps[0], LapTime='bad')] + laps[1:],
                    [dict(laps[0], LapTime='9.250')] + laps[1:],
                ]:
                    self.assertIsNone(api.verified_laps(dict(skater, lap=invalid), distance))
                self.assertIsNone(api.verified_laps(dict(skater, final_result='DNF'), distance))
                heat = dict(
                    event_result_id=11,
                    event_result_round_id=21,
                    event_result_round_heats_id=210,
                    name='Heat 1',
                    result_status='Official',
                    event_result_round_heats_competitors=[skater],
                )
                event = dict(EVENT, name=f'Women {distance} m')
                meta = dict(event_result_round_id=21, name='Heats')
                result = api.heat_items([heat], event, meta, SOURCE)[0]['participants'][0]
                self.assertEqual(result['lap_times_s'], [9.0] * count)
                if distance == 1500:
                    self.assertEqual(result['last_four_seconds'], 36.0)
                # Even a full set of splits cannot turn a start list into a result.
                heat['result_status'] = 'Start List'
                skater['final_rank'] = None
                pending = api.heat_items([heat], event, meta, SOURCE)[0]['participants'][0]
                self.assertNotIn('lap_times_s', pending)
                self.assertIsNone(pending.get('last_four_seconds'))

    def test_1500_closing_split_is_validated_and_old_round_is_refetched_once(self):
        skater = dict(person('Ann TEST', 1, 101), final_rank='1', final_result='2:16.000')
        skater['lap'] = [dict(LapNumber=str(i), LapTime='9.000' if i > 10 else '10.000') for i in range(14, 0, -1)]
        heat = dict(
            event_result_id=11,
            event_result_round_id=21,
            event_result_round_heats_id=210,
            name='Heat 1',
            result_status='Official',
            event_result_round_heats_competitors=[skater],
        )
        parsed = api.heat_items(
            [heat], dict(EVENT, name='Women 1500 m'), dict(event_result_round_id=21, name='Heats'), SOURCE
        )
        p = parsed[0]['participants'][0]
        self.assertEqual(p.pop('last_four_seconds'), 36.0)
        self.assertFalse(api.settled(parsed))
        skater['lap'].pop()
        p['last_four_seconds'] = api.last_four_seconds(skater)
        self.assertIsNone(p['last_four_seconds'])
        self.assertTrue(api.settled(parsed))

    def test_late_round_is_fetched_after_official_final(self):
        known = [stored(22, round_='final', group='A')]
        calls = []

        def fetch(endpoint, form):
            calls.append((endpoint, form.get('event_result_round_id')))
            return HeatFeed()(endpoint, form)

        rounds = api.collect(results_page([EVENT]), CONFIG, fetch, known=known)
        self.assertEqual([rid for _, rid in calls], [None, '21'])
        self.assertIn(known[0], rounds)
        self.assertTrue(any(r['source_url'].endswith('&round=21') for r in rounds))

    def test_cached_unrecognized_medal_final_is_refetched_and_then_reused(self):
        heats = api.api_data((ROOT / 'tests/fixtures/gdansk-2025-heats-sample.json').read_bytes())
        heats[0]['name'] = 'Final'
        event = dict(EVENT, event_result_id=200, name='Women 1000 m')
        meta = dict(event_result_id=200, event_id=5, event_result_round_id=543, name='Finals')
        schedule = build.read_schedule('vancouver')
        url = CONFIG['results_url'] + '&type=200&round=543'
        known = api.heat_items(heats, event, meta, url, schedule)
        known[0].update(group=None, round_key=None, local_date=None)
        self.assertFalse(api.settled(known))
        before = copy.deepcopy(known)
        calls = []

        def fetch(endpoint, form):
            calls.append(endpoint)
            rows = [meta] if endpoint.endswith('get-event-result-round') else heats
            return json.dumps(dict(status=200, data=rows)).encode()

        repaired = api.collect(results_page([event]), CONFIG, fetch, schedule, known)
        self.assertEqual(len(calls), 2)
        self.assertEqual([h['group'] for h in repaired], ['A', 'B'])
        self.assertTrue(all(h['round_key'].endswith('/final/' + h['group']) for h in repaired))
        self.assertEqual(known, before)
        self.assertTrue(api.settled(repaired))
        calls.clear()
        self.assertEqual(api.collect(results_page([event]), CONFIG, fetch, schedule, repaired), repaired)
        self.assertEqual(calls, ['/events/get-event-result-round'])

    def test_only_unfinished_rounds_are_requested(self):
        meta = lambda rid: dict(event_result_id=11, event_id=5, event_result_round_id=rid, name='Heats')
        known = [stored(1), stored(2, status='Unofficial'), stored(3, evidence='official_start_list', status=None)]
        fetch = Recorder([meta(1), meta(2), meta(3), meta(4)])
        rounds = api.collect(results_page([EVENT]), CONFIG, fetch, known=known)
        self.assertEqual([c[1] for c in fetch.calls], [None, '2', '3', '4'])
        self.assertEqual([r['id'] for r in rounds], ['isu-heat-1'])

    def test_disciplines_listed_before_racing_have_no_start_date(self):
        # ISU's Vancouver results tab on 2026-10-21: nine disciplines, start_date null, no rounds yet.
        waiting = dict(EVENT, start_date=None, event_id=16230)
        fetch = Recorder()
        config = dict(CONFIG, isu_event_id=16230)
        self.assertEqual(api.collect(results_page([waiting]), config, fetch), [])
        self.assertEqual(fetch.calls, [('/events/get-event-result-round', None)])
        for wrong in (dict(waiting, event_id=16272), dict(waiting, start_date='2025-10-23')):
            with self.assertRaisesRegex(ValueError, 'mismatch'):
                api.collect(results_page([wrong]), config, Recorder())
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            api.collect(results_page([waiting]), CONFIG, Recorder())

    def test_recovered_check_clears_the_old_error(self):
        # Production on 2026-10-21: rounds/rankings kept "results: expected string ..." after the fix.
        with tempfile.TemporaryDirectory() as temp:
            snapshot = data.empty_snapshot('vancouver')
            for kind in ('entries', 'rounds', 'rankings'):
                snapshot[kind].update(update_status='error', error='results: expected string or bytes-like object')
            data.write_snapshot(snapshot, Path(temp))
            page = b'<h1>Vancouver 2026</h1>'
            result, errors = sync.sync_event(
                'vancouver',
                CONFIG,
                lambda url, form=None: page,
                '2026-10-21T15:00:00+00:00',
                Path(temp),
                api_fetcher=Recorder(),
            )
        self.assertEqual(errors, [])
        for kind in ('entries', 'rounds', 'rankings'):
            self.assertEqual(result[kind]['update_status'], 'ok')
            self.assertNotIn('error', result[kind])

    def test_parsed_entry_pdf_is_not_downloaded_again(self):
        with tempfile.TemporaryDirectory() as temp:
            snapshot = data.empty_snapshot('vancouver')
            person = dict(
                id='ath-1', athlete_id='ath-1', name='SUN Long', country='CHN', gender='men', participation='active'
            )
            snapshot['entries'].update(
                status='available',
                update_status='ok',
                items=[person],
                source_urls=[SOURCE],
                checked_at='2026-10-20T00:00:00+00:00',
            )
            data.write_snapshot(snapshot, Path(temp))
            fetched = []

            def fetcher(url):
                fetched.append(url)
                if url == CONFIG['documents_url']:
                    return f'<h1>Vancouver 2026</h1><a href="{SOURCE}">Entries 15.10.2026</a>'.encode()
                raise OSError('offline')

            result, _ = sync.sync_event('vancouver', CONFIG, fetcher, '2026-10-21T00:00:00+00:00', Path(temp))
        self.assertNotIn(SOURCE, fetched)
        self.assertEqual(result['entries']['items'], [person])
        self.assertEqual(result['entries']['update_status'], 'ok')


if __name__ == '__main__':
    unittest.main()
