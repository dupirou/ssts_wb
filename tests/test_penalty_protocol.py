"""Fail-closed fixtures for official World Tour season penalties and referee codes."""

import copy
import json
import tempfile
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import competition_data
import penalty_protocol


def fixture():
    header = 'ISU Short Track World Tour 2026/27 - Vancouver (CAN)\n'
    base = 'WORLD TOUR PENALTIES\nAfter 1 of 7 World Tour Events\n'
    women = header + base + 'Women\n' + '54  SONG Jiarui  CHN  1 - - - - - - 1\n'
    men = header + base + 'Men\n' + '67  LI Kun  CHN  1 - - - - - - 1\n'
    infra = header + (
        'INFRINGEMENT REPORT\n'
        '1  144 Women 1000 m       Semifinals         54  SONG Jiarui             CHN    PEN    S6\n'
        '2  145 Women 500 m        Heats              25  BLAIS Danae             CAN    PEN    OFF\n'
        '3  177 Men 1000 m         Rep. Quarterfinals  67  LI Kun                  CHN    PEN    S6\n'
        'Summary: PEN: 3\n'
        'This report does not include the following penalties: ST6, EQP, EMB, OFF, SR\n'
    )
    # The exclusion note belongs to C98P, not the infringement report.
    men += 'This report does not include the following penalties: ST6, EQP, EMB, OFF, SR\n'
    return [women, men, infra]


class PenaltyProtocolTests(unittest.TestCase):
    def report(self, pages=None):
        return penalty_protocol.parse_pages(
            pages or fixture(), {'city': 'Vancouver', 'year': 2026}, 'https://isu.example/protocol.pdf'
        )

    def test_separate_exclusion_note_and_numbered_country(self):
        women, men, infra = fixture()
        body, note = men.split('This report')
        pages = [
            women.replace('CHN', 'AIN2'),
            body,
            'WORLD TOUR PENALTIES\nThis report' + note,
            infra.replace('CHN    PEN', 'AIN2   PEN', 1),
        ]
        self.assertEqual(self.report(pages)['pages']['penalties'], [1, 2, 3])

    def test_s6_is_not_the_excluded_st6_and_off_does_not_count(self):
        value = self.report()
        self.assertEqual(value['completed_events'], 1)
        self.assertIn('ST6', value['excluded_codes'])
        self.assertEqual(len(value['infringements']), 3)
        self.assertEqual(sum(p['total'] for p in value['official']), 2)
        self.assertEqual({p['infringement_code'] for p in value['infringements']}, {'S6', 'OFF'})

    def test_mixed_team_relay_sanctions_count_in_c89i2_but_not_season_total(self):
        # Montreal calls the discipline "Mixed Team Relay" without "2000 m".
        pages = fixture()
        added = (
            '34         89 Mixed Team Relay           Quarterfinals               '
            'Kazakhstan                           KAZ      PEN       C2\n'
            '36         92 Mixed Team Relay           Quarterfinals               '
            'Germany                              GER      PEN       S6\n'
        )
        pages[2] = pages[2].replace('Summary: PEN: 3', added + 'Summary: PEN: 5')
        report = self.report(pages)
        relays = [r for r in report['infringements'] if r['format'] == 'relay']
        self.assertEqual(len(report['infringements']), 5)
        self.assertEqual(
            [(r['race_number'], r['athlete_id'], r['distance_m'], r['infringement_code']) for r in relays],
            [(89, 'team-KAZ-mixed', 2000, 'C2'), (92, 'team-GER-mixed', 2000, 'S6')],
        )
        self.assertEqual(sum(r['total'] for r in report['official']), 2)

    def test_multi_page_gender_table_is_supported(self):
        pages = fixture()
        extra = (
            'ISU Short Track World Tour 2026/27 - Vancouver (CAN)\n'
            'WORLD TOUR PENALTIES\nAfter 1 of 7 World Tour Events\nWomen\n'
            '19  GONG Li  CHN  1 - - - - - - 1\n'
        )
        pages.insert(1, extra)
        pages[3] = pages[3].replace(
            'Summary: PEN: 3\n',
            '4  213 Women 1500 m       Final B  19  GONG Li  CHN    PEN    C5\nSummary: PEN: 4\n',
        )
        result = self.report(pages)
        self.assertEqual(result['completed_events'], 1)
        self.assertEqual(len(result['official']), 3)
        self.assertEqual(sum(row['total'] for row in result['official']), 3)

    def test_continuation_and_missing_helmet_use_same_official_athlete(self):
        women, men, infra = fixture()
        table, note = men.split('This report')
        extra = (
            'WORLD TOUR PENALTIES\nAfter 1 of 7 World Tour Events\n'
            'Name   ISU   CAN1    Total\n       Member       Penalties\n'
            '    LI Yuheng  CHN  1 - - - - - - 1\nThis report' + note
        )
        infra = infra.replace(
            'Summary: PEN: 3',
            '4  159 Men 1500 m         Final              152 LI Yuheng               CHN    PEN    F6\n'
            'Summary: PEN: 4',
        )
        report = self.report([women, table, extra, infra])
        row = next(row for row in report['official'] if row['name'] == 'LI Yuheng')
        self.assertEqual((row['gender'], row['helmet_number'], row['total']), ('men', 152, 1))
        with self.assertRaisesRegex(ValueError, 'Uncorroborated missing helmet'):
            self.report([women, table, extra, infra.replace('152 LI Yuheng', '152 Other Skater')])
        with self.assertRaisesRegex(ValueError, 'Missing season penalty gender'):
            self.report([women, table, 'unrelated page', extra, infra])

    def test_old_only_penalty_carryover_does_not_require_current_helmet(self):
        women, men, infra = fixture()
        men = men.replace(
            'This report does not include',
            '    LI Yuheng  CHN  1 - - - - - - 1\nThis report does not include',
        )
        # Move the actual current offences to station two, keeping Li at station one only.
        women = women.replace('After 1 of', 'After 2 of').replace('1 - - - - - - 1', '- 1 - - - - - 1')
        men = men.replace('After 1 of', 'After 2 of')
        men = '\n'.join(
            line.replace('1 - - - - - - 1', '- 1 - - - - - 1') if 'LI Yuheng' not in line else line
            for line in men.splitlines()
        )
        result = self.report([women, men, infra])
        row = next(r for r in result['official'] if r['name'] == 'LI Yuheng')
        self.assertEqual((row['helmet_number'], row['station_counts'][:2], row['total']), (None, [1, 0], 1))

    def test_inconsistent_published_protocol_does_not_crash_or_replace_snapshot(self):
        import sync_penalties
        from unittest.mock import patch

        station = {'id': 'montreal'}
        docs = [
            dict(kind='reports', url='https://isu.example/invalid.pdf', published_at='2026-11-02'),
            dict(kind='reports', url='https://isu.example/older.pdf', published_at='2026-11-01'),
        ]
        source = dict(documents_url='https://isu.example/docs')
        current = dict(schema_version=1, rounds=dict(items=[]))
        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp)
            with (
                patch.object(sync_penalties.stations, 'sources', return_value=source),
                patch.object(sync_penalties.stations, 'stations', return_value=[{'id': 'vancouver'}, station]),
                patch.object(sync_penalties.competition_data, 'load_snapshot', return_value=current),
                patch.object(sync_penalties.sync_competitions, 'discover_documents', return_value=docs),
                patch.object(
                    sync_penalties.penalty_protocol,
                    'parse_pdf',
                    side_effect=ValueError('Infringement report PEN rows disagree with official summary'),
                ),
            ):
                self.assertFalse(sync_penalties.sync_event(station, fetcher=lambda url: b'%PDF-sample', store=store))
            self.assertFalse((store / 'montreal.json').exists())

    def test_rejected_latest_protocol_can_fall_back_to_another_verified_candidate(self):
        import sync_penalties
        from unittest.mock import patch

        station = {'id': 'montreal'}
        docs = [
            dict(kind='reports', url='https://isu.example/latest.pdf', published_at='2026-11-03'),
            dict(kind='reports', url='https://isu.example/corrected.pdf', published_at='2026-11-02'),
        ]
        current = dict(schema_version=1, rounds=dict(items=[]))
        accepted = dict(schema_version=1, completed_events=2, official=[], infringements=[])

        def parse(pdf, config, url):
            if url.endswith('latest.pdf'):
                raise ValueError('Unverified infringement summary')
            return accepted

        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp)
            with (
                patch.object(
                    sync_penalties.stations, 'sources', return_value={'documents_url': 'https://isu.example/docs'}
                ),
                patch.object(sync_penalties.stations, 'stations', return_value=[{'id': 'vancouver'}, station]),
                patch.object(sync_penalties.competition_data, 'load_snapshot', return_value=current),
                patch.object(sync_penalties.sync_competitions, 'discover_documents', return_value=docs),
                patch.object(sync_penalties.penalty_protocol, 'parse_pdf', side_effect=parse),
                patch.object(sync_penalties.penalty_protocol, 'attach_codes', return_value=current),
            ):
                self.assertTrue(sync_penalties.sync_event(station, fetcher=lambda url: b'%PDF-sample', store=store))
            self.assertEqual(json.loads((store / 'montreal.json').read_text()), accepted)

    def test_report_matching_live_heat_failure_is_rejected_without_writing(self):
        import sync_penalties
        from unittest.mock import patch

        station = {'id': 'montreal'}
        accepted = {'schema_version': 1, 'completed_events': 2, 'official': [], 'infringements': []}
        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp)
            with (
                patch.object(
                    sync_penalties.stations, 'sources', return_value={'documents_url': 'https://isu.example/docs'}
                ),
                patch.object(sync_penalties.stations, 'stations', return_value=[{'id': 'vancouver'}, station]),
                patch.object(
                    sync_penalties.competition_data,
                    'load_snapshot',
                    return_value={'schema_version': 1, 'rounds': {'items': []}},
                ),
                patch.object(
                    sync_penalties.sync_competitions,
                    'discover_documents',
                    return_value=[
                        {
                            'kind': 'reports',
                            'url': 'https://isu.example/official-protocol.pdf',
                            'published_at': '2026-11-02',
                        }
                    ],
                ),
                patch.object(sync_penalties.penalty_protocol, 'parse_pdf', return_value=accepted),
                patch.object(
                    sync_penalties.penalty_protocol,
                    'attach_codes',
                    side_effect=ValueError('Cannot match official infringement uniquely'),
                ),
            ):
                self.assertFalse(sync_penalties.sync_event(station, fetcher=lambda url: b'%PDF-sample', store=store))
            self.assertFalse((store / 'montreal.json').exists())

    def test_verified_protocol_can_remain_authoritative_when_a_heat_is_missing(self):
        import sync_penalties
        from unittest.mock import patch

        report = self.report()
        station = {'id': 'vancouver'}
        snapshot = {
            'schema_version': 1,
            'rounds': {
                'items': [
                    dict(
                        gender='women',
                        distance_m=1000,
                        format='individual',
                        round_label='Semifinals',
                        evidence='official_results',
                        result_status='Official',
                        participants=[
                            dict(
                                athlete_id=competition_data.athlete_id('SONG Jiarui', 'CHN', 'women'),
                                country='CHN',
                                helmet_number=54,
                                penalty=dict(code='PEN', infringement_code=None),
                            )
                        ],
                    ),
                ]
            },
        }
        original = copy.deepcopy(snapshot)
        missing = []
        patched = penalty_protocol.attach_codes(snapshot, report, unmatched=missing)
        self.assertEqual(snapshot, original)
        self.assertEqual(patched['rounds']['items'][0]['participants'][0]['penalty']['infringement_code'], 'S6')
        self.assertEqual({r['race_number'] for r in missing}, {145, 177})
        self.assertEqual(sum(p['total'] for p in report['official']), 2)
        self.assertEqual(len(report['infringements']), 3)

        # A completely verified C98P/C89I2 report can now be stored even if
        # the corresponding ISU results omit one or more sanctioned athletes.
        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp)
            with (
                patch.object(
                    sync_penalties.stations, 'sources', return_value={'documents_url': 'https://isu.example/docs'}
                ),
                patch.object(sync_penalties.stations, 'stations', return_value=[station]),
                patch.object(sync_penalties.competition_data, 'load_snapshot', return_value=original),
                patch.object(sync_penalties.competition_data, 'write_snapshot') as writer,
                patch.object(
                    sync_penalties.sync_competitions,
                    'discover_documents',
                    return_value=[
                        dict(kind='reports', url='https://isu.example/protocol.pdf', published_at='2026-10-26')
                    ],
                ),
                patch.object(sync_penalties.penalty_protocol, 'parse_pdf', return_value=report),
            ):
                self.assertTrue(sync_penalties.sync_event(station, fetcher=lambda url: b'%PDF-test', store=store))
                writer.assert_called_once()
                written = writer.call_args.args[0]
                self.assertEqual(
                    written['rounds']['items'][0]['participants'][0]['penalty']['infringement_code'],
                    'S6',
                )
                self.assertEqual(len(written['rounds']['items']), 1)
                self.assertEqual(json.loads((store / 'vancouver.json').read_text()), report)

        # If a sanction matches multiple official rows, it is still rejected.
        duplicate = copy.deepcopy(snapshot)
        duplicate['rounds']['items'].append(copy.deepcopy(duplicate['rounds']['items'][0]))
        with self.assertRaisesRegex(ValueError, 'uniquely'):
            penalty_protocol.attach_codes(duplicate, report, unmatched=[])

    def test_missing_gender_table_is_rejected(self):
        pages = fixture()
        pages[1] = pages[1].replace('Men\n', 'Women\n')
        with self.assertRaisesRegex(ValueError, 'both genders'):
            self.report(pages)

    def test_export_restriction_only_on_first_threshold_crossing(self):
        stations = [{'id': name} for name in ('vancouver', 'montreal', 'seoul', 'shanghai')]
        cfg = {'season': '2026/27', 'stations': stations}

        def snapshot(after, total, counts):
            return {
                'schema_version': 1,
                'completed_events': after,
                'source_url': 'https://isu.example/report.pdf',
                'excluded_codes': ['ST6', 'OFF'],
                'official': [
                    {
                        'athlete_id': 'ath-test',
                        'name': 'TEST Skater',
                        'country': 'CHN',
                        'gender': 'men',
                        'helmet_number': 22,
                        'total': total,
                        'station_counts': counts,
                    }
                ],
                'infringements': [
                    {
                        'country': 'CHN',
                        'gender': 'men',
                        'helmet_number': 22,
                        'race_number': 1,
                        'distance_m': 1000,
                        'round_label': 'Final',
                        'format': 'individual',
                        'infringement_code': 'S6',
                    }
                ],
            }

        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / 'accepted'
            out = Path(temp) / 'output'
            source.mkdir()
            (source / 'vancouver.json').write_text(json.dumps(snapshot(1, 3, [3, 0, 0, 0])))
            result = penalty_protocol.export(out, cfg, source)
            self.assertEqual(
                result['items'][0]['next_restriction'],
                {
                    'event_id': 'montreal',
                    'blocked_individual_distances': 1,
                    'distances_m': None,
                    'ranking_source_url': None,
                    'ranking_event_id': None,
                },
            )

            (source / 'montreal.json').write_text(json.dumps(snapshot(2, 3, [3, 0, 0, 0])))
            result = penalty_protocol.export(out, cfg, source)
            self.assertEqual(
                result['items'][0]['next_restriction'],
                {
                    'event_id': None,
                    'blocked_individual_distances': 0,
                    'distances_m': [],
                    'ranking_source_url': None,
                    'ranking_event_id': None,
                },
            )
            self.assertEqual([d['event_id'] for d in result['items'][0]['details']], ['vancouver', 'montreal'])

            (source / 'seoul.json').write_text(json.dumps(snapshot(3, 5, [3, 0, 2, 0])))
            result = penalty_protocol.export(out, cfg, source)
            self.assertEqual(
                result['items'][0]['next_restriction'],
                {
                    'event_id': 'shanghai',
                    'blocked_individual_distances': 2,
                    'distances_m': None,
                    'ranking_source_url': None,
                    'ranking_event_id': None,
                },
            )

    def test_verified_later_counts_survive_an_earlier_missing_report(self):
        ids = ('vancouver', 'montreal', 'seoul', 'shanghai', 'beijing')
        config = {'season': '2026/27', 'stations': [{'id': event_id} for event_id in ids]}
        fixtures = Path(__file__).resolve().parents[1] / 'data' / 'penalties'
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / 'source'
            source.mkdir()
            for event_id in ('vancouver', 'montreal', 'seoul', 'beijing'):
                path = fixtures / f'{event_id}.json'
                (source / path.name).write_bytes(path.read_bytes())
            summary = penalty_protocol.export(Path(temp) / 'out', config, source)
        self.assertEqual(summary['through_event_id'], 'beijing')
        self.assertEqual(summary['completed_events'], 5)
        self.assertEqual(summary['detail_missing_event_ids'], ['shanghai'])
        official = json.loads((fixtures / 'beijing.json').read_text())
        self.assertEqual(
            {row['athlete_id']: row['station_counts'] for row in summary['items']},
            {row['athlete_id']: row['station_counts'][:5] for row in official['official']},
        )
        self.assertFalse(any(detail['event_id'] == 'shanghai' for row in summary['items'] for detail in row['details']))

    def test_restriction_distance_ranking_and_ambiguity(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            station = out / 'data/competitions'
            station.mkdir(parents=True)
            path = station / 'vancouver.json'
            source = 'https://isu.example/standings.pdf'

            def ranks(values, status='available'):
                path.write_text(
                    json.dumps(
                        {
                            'rankings': {
                                'status': status,
                                'source_urls': [source],
                                'items': [
                                    {
                                        'athlete_id': 'ath-test',
                                        'gender': 'men',
                                        'ranking_type': 'world_tour',
                                        'format': 'individual',
                                        'distance_m': distance,
                                        'rank': rank,
                                    }
                                    for distance, rank in values
                                ],
                            }
                        }
                    ),
                    encoding='utf-8',
                )

            ranks([(500, 12), (1000, 3), (1500, 8)])
            self.assertEqual(
                penalty_protocol.restricted_ranked_distances(out, 'vancouver', 'ath-test', 'men', 1),
                ([1000], source),
            )
            self.assertEqual(
                penalty_protocol.restricted_ranked_distances(out, 'vancouver', 'ath-test', 'men', 2),
                ([1000, 1500], source),
            )
            self.assertEqual(
                penalty_protocol.restricted_ranked_distances(out, 'vancouver', 'ath-test', 'men', 3),
                ([500, 1000, 1500], None),
            )
            ranks([(500, 4), (1000, 4), (1500, 9)])
            self.assertEqual(
                penalty_protocol.restricted_ranked_distances(out, 'vancouver', 'ath-test', 'men', 1),
                (None, None),
            )
            ranks([(500, 12)])
            self.assertEqual(
                penalty_protocol.restricted_ranked_distances(out, 'vancouver', 'ath-test', 'men', 2),
                (None, None),
            )
            ranks([(500, 12), (1000, 3)], status='not_published')
            self.assertEqual(
                penalty_protocol.restricted_ranked_distances(out, 'vancouver', 'ath-test', 'men', 1),
                (None, None),
            )

    def test_official_total_mismatch_rejected(self):
        pages = fixture()
        pages[0] = pages[0].replace('1 - - - - - - 1', '2 - - - - - - 2')
        with self.assertRaisesRegex(ValueError, 'disagree'):
            self.report(pages)

    def test_missing_report_or_wrong_city_rejected(self):
        with self.assertRaisesRegex(ValueError, 'Missing'):
            self.report(fixture()[:2])
        pages = [page.replace('Vancouver', 'Montreal') for page in fixture()]
        with self.assertRaisesRegex(ValueError, 'city/year'):
            self.report(pages)

    def test_attach_code_to_verified_athlete_and_round(self):
        report = self.report()
        song = competition_data.athlete_id('SONG Jiarui', 'CHN', 'women')
        li = competition_data.athlete_id('LI Kun', 'CHN', 'men')
        blais = competition_data.athlete_id('BLAIS Danae', 'CAN', 'women')
        items = [
            ('women', 1000, 'Semifinals', song, 54, 'CHN'),
            ('women', 500, 'Heats', blais, 25, 'CAN'),
            ('men', 1000, 'Rep. Quarterfinals', li, 67, 'CHN'),
        ]
        snapshot = {
            'rounds': {
                'items': [
                    dict(
                        gender=gender,
                        distance_m=distance,
                        format='individual',
                        round_label=round_label,
                        evidence='official_results',
                        result_status='Official',
                        participants=[
                            dict(
                                athlete_id=aid,
                                country=country,
                                helmet_number=bib,
                                penalty=dict(code='PEN', infringement_code=None),
                            )
                        ],
                    )
                    for gender, distance, round_label, aid, bib, country in items
                ]
            }
        }
        original = copy.deepcopy(snapshot)
        out = penalty_protocol.attach_codes(snapshot, report)
        self.assertEqual(snapshot, original)
        self.assertEqual(
            [heat['participants'][0]['penalty']['infringement_code'] for heat in out['rounds']['items']],
            ['S6', 'OFF', 'S6'],
        )
        out['rounds']['items'][0]['participants'][0]['penalty']['code'] = 'YC'
        with self.assertRaisesRegex(ValueError, 'uniquely'):
            penalty_protocol.attach_codes(out, report)


if __name__ == '__main__':
    unittest.main()
