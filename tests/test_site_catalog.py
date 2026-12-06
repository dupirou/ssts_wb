"""The site indexes stay small, derived, and distinct from career statistics."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import site_catalog


class SiteCatalogTests(unittest.TestCase):
    def test_directory_deduplicates_rosters_without_unused_portal_feed(self):
        calendar = dict(season='2026/27', stations=[dict(id='one', city='甲'), dict(id='two', city='乙')])
        person = dict(athlete_id='a-1', name='Kun LI', country='CHN', gender='men')
        heat = dict(
            round='final',
            group='A',
            evidence='official_results',
            result_status='Official',
            round_key='final-a',
            participants=[dict(person, rank=1, penalty=None)],
        )
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            directory = out / 'data/competitions'
            directory.mkdir(parents=True)
            snapshot = dict(
                entries=dict(items=[person]),
                rounds=dict(items=[heat, dict(heat, group='B'), dict(heat, result_status='Unofficial')]),
            )
            for event in calendar['stations']:
                (directory / (event['id'] + '.json')).write_text(json.dumps(snapshot))
            original = (directory / 'one.json').read_bytes()
            site_catalog.export(out, calendar, standings_path=out / 'nonexistent-wcd.json')
            people = json.loads((out / 'data/athletes.json').read_text())['items']
            self.assertEqual(len(people), 1)
            self.assertEqual([e['event_id'] for e in people[0]['events']], ['one', 'two'])
            self.assertNotIn('medals', people[0])
            self.assertFalse((out / 'data/portal.json').exists())
            self.assertEqual((directory / 'one.json').read_bytes(), original)

    def test_helmet_numbers_are_season_scoped_and_conflicts_are_not_guessed(self):
        calendar = dict(
            season='2026/27',
            stations=[dict(id='one', city='温哥华'), dict(id='two', city='蒙特利尔')],
        )
        people = [dict(athlete_id=aid, name=aid, country='CHN', gender='men') for aid in ('a', 'b', 'c', 'd', 'e')]

        def heat(athlete, number, evidence='official_results', format='individual'):
            return dict(
                format=format,
                gender='men',
                evidence=evidence,
                round='heats',
                participants=[dict(athlete_id=athlete, country='CHN', helmet_number=number)],
            )

        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            directory = out / 'data/competitions'
            directory.mkdir(parents=True)
            snapshots = {
                'one': [
                    heat('a', 67),
                    heat('a', 67, 'official_start_list'),
                    heat('b', 16),
                    heat('b', 19),
                    heat('c', 88, format='relay'),
                    heat('c', 0),
                    heat('d', 12),
                ],
                'two': [heat('a', 67), heat('c', None), heat('d', 13), heat('e', 91)],
            }
            for event_id, rounds in snapshots.items():
                (directory / (event_id + '.json')).write_text(
                    json.dumps(
                        dict(
                            entries=dict(items=people),
                            rounds=dict(items=rounds),
                            rankings=dict(items=[]),
                        )
                    )
                )
            site_catalog.export(out, calendar, standings_path=out / 'nonexistent-wcd.json')
            by_id = {p['id']: p for p in json.loads((out / 'data/athletes.json').read_text())['items']}
            self.assertEqual(by_id['a']['helmet_number'], 67)
            self.assertEqual(by_id['a']['helmet_source_events'], ['one', 'two'])
            self.assertEqual(by_id['e']['helmet_number'], 91)
            self.assertEqual(by_id['e']['helmet_source_events'], ['two'])
            self.assertNotIn('helmet_number', by_id['b'])  # conflicting heats
            self.assertNotIn('helmet_number', by_id['c'])  # no verified individual heat
            self.assertNotIn('helmet_number', by_id['d'])  # conflicting stations

    def test_season_ranks_use_latest_world_tour_table_per_distance(self):
        calendar = dict(
            season='2026/27',
            stations=[
                dict(id='new', city='乙', date_end='2026-11-01'),
                dict(id='old', city='甲', date_end='2026-10-25'),
            ],
        )
        people = [dict(athlete_id=aid, name=aid, country='CHN', gender='men') for aid in ['a', 'b']]

        def ranking(aid, distance, rank, kind='world_tour', format='individual'):
            return dict(athlete_id=aid, gender='men', distance_m=distance, rank=rank, ranking_type=kind, format=format)

        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            directory = out / 'data/competitions'
            directory.mkdir(parents=True)
            for event, ranks in {
                'old': [ranking('a', 500, 1), ranking('b', 500, 2), ranking('a', 1000, 4)],
                'new': [
                    ranking('a', 500, 3),
                    ranking('a', 1000, 1, 'event'),
                    ranking('a', 1500, 1, 'world'),
                    ranking('a', 5000, 1, format='relay'),
                    ranking('b', 500, None),
                ],
            }.items():
                snapshot = dict(entries=dict(items=people), rounds=dict(items=[]), rankings=dict(items=ranks))
                (directory / (event + '.json')).write_text(json.dumps(snapshot))
            site_catalog.export(out, calendar, standings_path=out / 'nonexistent-wcd.json')
            index = json.loads((out / 'data/athletes.json').read_text())
            by_id = {p['id']: p for p in index['items']}
            self.assertEqual(
                by_id['a']['season_rankings'], [dict(distance_m=500, rank=3), dict(distance_m=1000, rank=4)]
            )
            self.assertNotIn('season_rankings', by_id['b'])
            self.assertEqual({r['event_id'] for r in index['ranking_as_of']}, {'old', 'new'})

    def test_official_current_season_rankings_supersede_station_snapshots(self):
        calendar = dict(season='2026/27', stations=[dict(id='one', city='温哥华')])
        entrant = dict(athlete_id='sun', name='Long SUN', country='CHN', gender='men')
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            folder = out / 'data/competitions'
            folder.mkdir(parents=True)
            (folder / 'one.json').write_text(
                json.dumps(
                    dict(
                        entries=dict(items=[entrant]),
                        rounds=dict(items=[]),
                        rankings=dict(
                            items=[
                                dict(
                                    athlete_id='sun',
                                    gender='men',
                                    distance_m=1000,
                                    ranking_type='world_tour',
                                    format='individual',
                                    rank=20,
                                )
                            ]
                        ),
                    )
                )
            )
            tables = [
                dict(
                    gender=g,
                    distance_m=d,
                    list_id=n,
                    items=(
                        [dict(athlete_id='sun', country='CHN', rank=11, points=50)] if (g, d) == ('men', 1000) else []
                    ),
                )
                for n, (g, d) in enumerate((g, d) for g in ('men', 'women') for d in (500, 1000, 1500))
            ]
            official = dict(
                schema_version=1,
                season='2026/27',
                tables=tables,
                source_url='https://www.isu-skating.com/en/short-track/world-standings/',
                checked_at='2026-11-02T02:00:00+00:00',
            )
            path = out / 'world-tour.json'
            path.write_text(json.dumps(official))
            site_catalog.export(out, calendar, standings_path=path)
            value = json.loads((out / 'data/athletes.json').read_text())
            self.assertEqual(value['items'][0]['season_rankings'], [dict(distance_m=1000, rank=11)])
            self.assertEqual(value['ranking_as_of'], [])
            self.assertEqual(value['ranking_context']['synced_at'], official['checked_at'])

    def test_complete_station_protocol_beats_stale_wcd_but_partial_next_station_does_not(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            folder = out / 'data/competitions'
            folder.mkdir(parents=True)
            keys = sorted(site_catalog.DISTANCES)
            protocol = [
                dict(
                    gender=g,
                    distance_m=d,
                    rank=1,
                    points=100,
                    athlete_id=g,
                    country='CHN',
                    source_url='https://isu.example/protocol.pdf',
                    ranking_type='world_tour',
                    format='individual',
                )
                for g, d in keys
            ]
            entries = [dict(athlete_id=g, name=g, country='CHN', gender=g) for g in ('men', 'women')]
            calendar = dict(season='2026/27', stations=[])
            for name, date, rows in [('beijing', '2026-12-06', protocol), ('gdansk', '2027-02-07', protocol[:1])]:
                calendar['stations'].append(dict(id=name, city=name, date_end=date))
                (folder / f'{name}.json').write_text(
                    json.dumps(dict(entries=dict(items=entries), rounds=dict(items=[]), rankings=dict(items=rows)))
                )
            path = out / 'old-wcd.json'
            path.write_text(
                json.dumps(
                    dict(
                        schema_version=1,
                        season='2026/27',
                        checked_at='2026-12-06T22:00:00Z',
                        source_url='https://isu.example/standings',
                        tables=[
                            dict(gender=g, distance_m=d, items=[dict(athlete_id=g, country='CHN', rank=3)])
                            for g, d in keys
                        ],
                    )
                )
            )
            site_catalog.export(out, calendar, standings_path=path)
            result = json.loads((out / 'data/athletes.json').read_text())
            self.assertEqual(result['ranking_as_of'], [dict(event_id='beijing', city='beijing')])
            self.assertTrue(all(len(x['season_rankings']) == 3 for x in result['items']))
            self.assertTrue(all(r['rank'] == 1 for x in result['items'] for r in x['season_rankings']))

    def test_all_generated_deep_pages_use_root_assets_and_include_global_navigation(self):
        for route in (
            'events',
            'results',
            'history',
            'athletes',
            'events/2026-27/vancouver',
            'events/2026-27/worlds-2027',
        ):
            with self.subTest(route=route):
                page = (ROOT / 'dist' / route / 'index.html').read_text()
                self.assertIn('id="site-nav"', page)
                for asset in ('site.css', 'site.js'):
                    self.assertRegex(page, '(?:href|src)="/' + asset + '"')
                    self.assertTrue((ROOT / 'dist' / asset).is_file())
                self.assertNotIn('{{SEASON}}', page)


if __name__ == '__main__':
    unittest.main()
