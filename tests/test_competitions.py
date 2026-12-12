import copy
import json
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import build
import competition_data as data
import isu_results as api
import relay_protocol
import sync_competitions as sync

CONFIG = {
    'city': 'Vancouver',
    'year': 2026,
    'documents_url': 'https://isu-skating.com/event?tab=documents',
    'results_url': 'https://isu-skating.com/event?tab=results',
}
SOURCE = 'https://isu-d8g8b4b7ece7aphs.a03.azurefd.net/entries.pdf'
ROSTER = """Entries ISU Short Track World Tour 1
23-25 October 2026, Vancouver CAN
ISU Member Last Name First Name Gender Participation
CHN SUN Long M Active
HKG LOU Zhanshuo M Active
TPE HUANG Chien Hua F Active
CAN PAGE Kiera F Substitute
"""


class CompetitionTests(unittest.TestCase):
    def test_duplicate_final_publications_keep_distinct_races_and_results(self):
        final = dict(
            id='isu-heat-1',
            gender='women',
            distance_m=3000,
            format='relay',
            round='final',
            group='A',
            source_start='2026-11-21T17:19:53Z',
            round_label='Final',
            source_url='round1',
            participants=[dict(country='CHN', rank=1, result='4:12.679')],
        )
        copy_final = dict(final, id='isu-heat-2', source_url='round2', round_label='Finals')
        final['participants'][0]['members'] = [dict(athlete_id='same', name='Ayano SEKIGUCHI')]
        copy_final['participants'] = [
            dict(final['participants'][0], members=[dict(athlete_id='same', name='Ayano Sekiguchi')])
        ]
        final['participants'][0]['penalty'] = dict(code='PEN', infringement_code=None)
        copy_final['participants'][0]['penalty'] = dict(code='PEN', infringement_code='R1')
        other_group = dict(copy_final, group='B')
        reskate = dict(copy_final, source_start='2026-11-21T18:00:00Z')
        revision = dict(copy_final, participants=[dict(country='CHN', rank=1, result='4:12.680')])
        expected = [final, other_group, reskate, revision]
        self.assertEqual(sync.data.unique_final_heats([final, copy_final, *expected[1:]]), expected)
        self.assertEqual(final['participants'][0]['penalty']['infringement_code'], 'R1')

    def test_seoul_final_aliases_share_a_published_race(self):
        raw = data.load_snapshot('seoul')['rounds']['items']
        published = data.unique_final_heats(raw)
        ids = {'isu-heat-21348', 'isu-heat-21360'}
        self.assertEqual(len([h for h in published if h['id'] in ids]), 1)

    def test_beijing_numbered_start_list_aliases_resolve_to_eight_official_heats(self):
        raw = data.load_snapshot('beijing')['rounds']['items']
        round_key = '2026-12-04/qualifying/women/1500/quarterfinal/-'
        source = [heat for heat in raw if heat['round_key'] == round_key]
        published = [
            heat for heat in data.display_snapshot('beijing')['rounds']['items'] if heat['round_key'] == round_key
        ]
        self.assertEqual(len(source), 16)
        self.assertEqual(len(published), 8)
        for n, heat in enumerate(published):
            self.assertTrue(data.confirmed_heat(heat))
            self.assertEqual(heat['id'], f'isu-heat-{21838 + n}')
            self.assertEqual(heat['alias_ids'], [f'isu-heat-{21690 + n}'])

        start = next(r for r in source if r['id'] == 'isu-heat-21690')
        official = next(r for r in source if r['id'] == 'isu-heat-21838')
        self.assertEqual(len(data.canonical_heats([start, official])), 1)
        swapped = dict(
            start, participants=[dict(p, starting_position=8 - p['starting_position']) for p in start['participants']]
        )
        rerun = dict(official, id='isu-heat-21899', source_start='2026-12-04T16:30:00.000Z')
        named_rerun = dict(rerun, heat_label='Heat 1 Re-skate')
        self.assertEqual(data.canonical_heats([swapped, official]), [swapped, official])
        self.assertEqual(data.canonical_heats([start, official, rerun]), [start, official, rerun])
        self.assertEqual(data.canonical_heats([start, named_rerun]), [start, named_rerun])

    def test_confirmed_heats_do_not_disappear_when_source_returns_a_partial_live_update(self):
        a = dict(id='A', source_url=SOURCE, evidence='official_results', result_status='Official')
        b = dict(a, id='B')
        live = dict(a, evidence='official_start_list', result_status='Live')
        on_deck = dict(live, id='C', result_status='Start List')
        self.assertEqual(sync.merge_source_rows('rounds', [a, b], [live, on_deck]), [a, b, on_deck])
        correction = dict(a, participants=[dict(result='6:50.000')])
        self.assertEqual(sync.merge_source_rows('rounds', [a, b], [correction]), [correction, b])

    def test_beijing_c73b_result_upgrades_only_the_exact_final_a_lineup(self):
        raw = data.load_snapshot('beijing')['rounds']['items']
        a, b = (next(heat for heat in raw if heat['id'] == id) for id in ('isu-heat-21868', 'isu-heat-21869'))
        times = ['6:47.160', '6:47.250', '6:47.850', '6:54.460']
        before = {k: v for k, v in a.items() if k != 'result_protocol'}
        before.update(
            evidence='official_start_list',
            result_status='Live',
            participants=[dict(p, result=time) for p, time in zip(a['participants'], times)],
        )
        problems = []
        promoted, unchanged = relay_protocol.apply_reviewed_results('beijing', [before, b], problems)
        self.assertEqual(problems, [])
        self.assertEqual(promoted, a)
        self.assertIs(unchanged, b)
        self.assertEqual(
            (promoted['result_protocol']['source_page'], promoted['result_protocol']['race_number']), (104, 219)
        )
        self.assertEqual(
            [(p['country'], p['rank'], p['result']) for p in promoted['participants']],
            [('KOR', 1, '6:47.157'), ('CAN', 2, '6:47.232'), ('CHN', 3, '6:47.834'), ('ITA', 4, '6:54.442')],
        )
        self.assertEqual(promoted['source_start'], before['source_start'])
        self.assertEqual(promoted['source_url'], before['source_url'])
        self.assertFalse(any('splits' in p for p in promoted['participants']))
        for change in (dict(group='B'), dict(round_key='unknown')):
            changed = dict(before, **change)
            self.assertEqual(relay_protocol.apply_reviewed_results('beijing', [changed], problems), [changed])
        for change in (dict(starting_position=9), dict(members=[])):
            changed = dict(
                before, participants=[dict(before['participants'][0], **change), *before['participants'][1:]]
            )
            self.assertEqual(relay_protocol.apply_reviewed_results('beijing', [changed], problems), [changed])
        self.assertEqual(len(problems), 4)

    def test_relay_event_classification_is_distinct_from_world_tour(self):
        page = """Vancouver 2026
                  EVENT CLASSIFICATION
                  Mixed Team Relay
Group              Rank  Team                       Round Results
Quarterfinals        11  CHN - People's Republic of China      3  2:51.826
"""
        with patch.object(sync, 'pdf_pages', return_value=[page]):
            _, rankings = sync.parse_reports(b'%PDF', CONFIG, SOURCE)
        self.assertEqual(len(rankings), 1)
        row = rankings[0]
        self.assertEqual(
            (row['ranking_type'], row['country'], row['rank'], row['source_page']), ('event', 'CHN', 11, 1)
        )

    def test_official_montreal_men_1000_classification_requires_finished_final(self):
        event = dict(
            discipline_id=3,
            event_id=16272,
            event_result_id=16039,
            name='Men 1000 m',
        )
        payload = [
            dict(
                event_id=16272,
                event_result_id=16039,
                started_for_nf_code='CHN',
                skaters_id=athlete_id,
                skaters=dict(full_name=name),
                final_rank=rank,
                final_result=None,
            )
            for athlete_id, name, rank in [
                (101, 'Long SUN', 16),
                (102, 'Zixia ZHANG', 17),
                (103, 'Kerui SONG', 18),
                (104, 'Bohao ZHANG', 19),
            ]
        ]
        config = dict(
            CONFIG,
            isu_event_id=16272,
            results_url=(
                'https://www.isu-skating.com/en/short-track/events/eventdetail/'
                'isu-short-track-world-tour-2-montreal/?tab=results_16272'
            ),
        )
        calls = []

        def api_fetcher(endpoint, form):
            calls.append((endpoint, form))
            return json.dumps(dict(status=200, data=payload)).encode()

        official = [
            dict(
                gender='men',
                distance_m=1000,
                format='individual',
                round='final',
                group='A',
                evidence='official_results',
                result_status='Official',
                participants=[],
            ),
            dict(
                gender='men',
                distance_m=1000,
                format='individual',
                round='quarterfinal',
                group=None,
                evidence='official_results',
                result_status='Official',
                participants=[dict(country='CHN', athlete_id=data.athlete_id('Long SUN', 'CHN', 'men'))],
            ),
        ]
        page = json.dumps([event])
        with patch.object(api, 'embedded_results', return_value=[event]):
            no_final = sync.collect_event_classifications(page, config, api_fetcher, official[1:], [])
            self.assertEqual(no_final, [])
            self.assertEqual(calls, [])
            problems = []
            rows = sync.collect_event_classifications(page, config, api_fetcher, official, problems)
        self.assertEqual(problems, [])
        self.assertEqual([r['rank'] for r in rows], [16, 17, 18, 19])
        self.assertEqual({r['ranking_type'] for r in rows}, {'event'})
        self.assertTrue(all('/classification/' in r['source_url'] for r in rows))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], '/events/get-event-result-fsk-single')
        self.assertEqual(calls[0][1]['event_result_id'], '16039')
        payload[0]['event_id'] = 12345
        with patch.object(api, 'embedded_results', return_value=[event]):
            problems = []
            self.assertEqual(sync.collect_event_classifications(page, config, api_fetcher, official, problems), [])
        self.assertIn('identity mismatch', problems[0])

    def test_classification_snapshot_is_ingested_and_malformed_source_preserves_previous(self):
        # Reuse the real collector's confirmed final to trigger classification ingestion
        # without any PDF report, and retain the trusted rows if the next API response is bad.
        from unittest.mock import patch

        fake_event = dict(
            discipline_id=3,
            event_id=16272,
            event_result_id=16039,
            start_date='2026-10-30',
            name='Men 1000 m',
            discipline_type='Singles',
        )
        fake_final = dict(
            id='isu-heat-test',
            gender='men',
            distance_m=1000,
            format='individual',
            round='final',
            group='A',
            evidence='official_results',
            result_status='Official',
            participants=[],
            source_url='https://www.isu-skating.com/source',
        )

        def fetch(url, form=None):
            if 'documents' in url:
                return b'<h1>Montreal 2026</h1>'
            return ('<h1>Montreal 2026</h1>').encode()

        def classification(endpoint, form):
            return json.dumps(
                dict(
                    status=200,
                    data=[
                        dict(
                            event_id=16272,
                            event_result_id=16039,
                            started_for_nf_code='CHN',
                            skaters_id=123,
                            skaters=dict(full_name='Long SUN'),
                            final_rank=16,
                            final_result='',
                        )
                    ],
                )
            ).encode()

        config = dict(CONFIG, city='Montreal', isu_event_id=16272)
        with tempfile.TemporaryDirectory() as directory:
            with (
                patch.object(api, 'embedded_results', return_value=[fake_event]),
                patch.object(api, 'collect', return_value=[fake_final]),
            ):
                result, errors = sync.sync_event(
                    'montreal',
                    config,
                    fetcher=fetch,
                    api_fetcher=classification,
                    now='2026-11-02T05:00:00+00:00',
                    directory=Path(directory),
                )
            self.assertFalse(errors)
            self.assertEqual(result['rankings']['items'][0]['rank'], 16)
            self.assertEqual(result['rankings']['items'][0]['ranking_type'], 'event')
            with (
                patch.object(api, 'embedded_results', return_value=[fake_event]),
                patch.object(api, 'collect', return_value=[fake_final]),
            ):

                def malformed(endpoint, form):
                    raise ValueError('unrecognized official schema')

                revised, errors = sync.sync_event(
                    'montreal',
                    config,
                    fetcher=fetch,
                    api_fetcher=malformed,
                    now='2026-11-02T06:00:00+00:00',
                    directory=Path(directory),
                )
            self.assertEqual(revised['rankings']['items'], result['rankings']['items'])
            self.assertEqual(revised['rankings']['status'], 'available')

    def test_protocol_repairs_old_cached_rank_and_api_only_fills_missing_rows(self):
        cfg = dict(CONFIG)
        api_source = 'https://isu-skating.com/en/short-track/events/classification/example/123/'
        base = dict(ranking_type='event', gender='women', distance_m=1500, format='individual', country='CHN')
        wrong = dict(base, id='event/women/1500/zhang', rank=1, source_url=api_source)
        correct = dict(wrong, rank=2, source_url=SOURCE, source_page=46)
        gap = dict(base, id='event/women/1500/gong', rank=7, source_url=api_source)
        cached = dict(base, id='event/women/1500/sarault', rank=1, source_url=SOURCE)

        def fetch(url):
            if url == cfg['documents_url']:
                return f'<h1>Vancouver 2026</h1><a href="{SOURCE}">Protocol</a>'.encode()
            if url == SOURCE:
                return b'%PDF-checked'
            return b'<h1>Vancouver 2026</h1>'

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(api, 'collect', return_value=[]),
            patch.object(sync, 'collect_event_classifications', return_value=[wrong, gap]),
            patch.object(sync, 'parse_reports', return_value=([], [correct, cached])) as parse,
        ):
            directory = Path(folder)
            previous = data.empty_snapshot('vancouver')
            sync.update_dataset(previous['rankings'], [wrong, cached], [api_source, SOURCE], '2026-10-26')
            data.write_snapshot(previous, directory)
            first, errors = sync.sync_event('vancouver', cfg, fetcher=fetch, directory=directory)
            self.assertFalse(errors)
            self.assertCountEqual(first['rankings']['items'], [correct, gap, cached])
            second, errors = sync.sync_event('vancouver', cfg, fetcher=fetch, directory=directory)
            self.assertFalse(errors)
            self.assertEqual(first['rankings']['items'], second['rankings']['items'])
            parse.assert_called_once()

        # Temporary absence of the protocol from the documents page must not demote a verified rank.
        self.assertCountEqual(
            sync.merge_source_rows('rankings', [correct, cached], [wrong, gap]), [correct, gap, cached]
        )

    def test_roster_country_and_substitute_are_distinct(self):
        with patch.object(sync, 'pdf_pages', return_value=[ROSTER]):
            people = sync.parse_entries(b'%PDF', CONFIG)
        self.assertEqual(len(people), 4)
        self.assertEqual(sum(p['country'] == 'CHN' for p in people), 1)
        self.assertEqual(people[0]['participation'], 'substitute')
        self.assertNotIn('distance_m', people[0])
        self.assertEqual(data.athlete_id('SUN Long', 'CHN', 'men'), data.athlete_id('Long SUN', 'CHN', 'men'))

    def test_wrong_year_and_unrecognized_row_rejected(self):
        for text in [ROSTER.replace('2026', '2025'), ROSTER + 'USA SAMPLE Person M Unknown']:
            with patch.object(sync, 'pdf_pages', return_value=[text]):
                with self.assertRaises(ValueError):
                    sync.parse_entries(b'%PDF', CONFIG)

    def test_official_document_discovery(self):
        body = f'<h1>Vancouver 2026</h1><a href="{SOURCE}">Entries 15.10.2026</a>'
        body += '<a href="https://evil.example/list.pdf">Entries 18.10.2026</a>'
        docs = sync.discover_documents(body, CONFIG['documents_url'], CONFIG)
        self.assertEqual(len(docs), 1)
        self.assertEqual(docs[0]['published_at'], '2026-10-15')
        for url in [
            'http://isu-skating.com/a',
            'https://isu-skating.com.evil.example/',
            'https://user:pass@isu-skating.com/',
            'https://isu-skating.com:8443/',
        ]:
            self.assertFalse(sync.allowed(url))

    def test_snapshot_no_churn_and_source_failure_retains_data(self):
        def fetch(url):
            if url == SOURCE:
                return b'%PDF'
            return f'<h1>Vancouver 2026</h1><a href="{SOURCE}">Entries 15.10.2026</a>'.encode()

        with tempfile.TemporaryDirectory() as temp, patch.object(sync, 'pdf_pages', return_value=[ROSTER]):
            directory = Path(temp)
            obj, errors = sync.sync_event(
                'vancouver', CONFIG, fetcher=fetch, now='2026-10-20T08:00:00+00:00', directory=directory
            )
            self.assertFalse(errors)
            first = (directory / 'vancouver.json').read_bytes()
            obj, errors = sync.sync_event(
                'vancouver', CONFIG, fetcher=fetch, now='2026-10-20T09:00:00+00:00', directory=directory
            )
            self.assertEqual(first, (directory / 'vancouver.json').read_bytes())

            def failure(url):
                raise TimeoutError('source timeout')

            failed, errors = sync.sync_event(
                'vancouver', CONFIG, fetcher=failure, now='2026-10-20T10:00:00+00:00', directory=directory
            )
            self.assertTrue(errors)
            self.assertEqual(failed['entries']['items'], obj['entries']['items'])
            self.assertEqual(failed['entries']['updated_at'], obj['entries']['updated_at'])
            self.assertEqual(failed['entries']['update_status'], 'error')
            corrected = ROSTER.replace('HKG LOU Zhanshuo M Active\n', '')
            with patch.object(sync, 'pdf_pages', return_value=[corrected]):
                fixed, errors = sync.sync_event(
                    'vancouver', CONFIG, fetcher=fetch, now='2026-10-20T11:00:00+00:00', directory=directory
                )
            self.assertEqual(len(fixed['entries']['items']), 3)
            self.assertEqual(fixed['entries']['update_status'], 'ok')

    def test_current_site_transport_decoding_does_not_execute_scripts(self):
        events = [{'event_result_id': 200, 'name': 'Women 1000 m'}]
        frame = [1, '1:["$",null,{"eventResultsData":' + json.dumps(events) + '}]']
        html = '<script>self.__next_f.push(' + json.dumps(frame) + ')</script>'
        self.assertEqual(api.embedded_results(html), events)
        self.assertEqual(api.embedded_results('<script>dangerous()</script>'), [])

    def test_relay_teams_carry_their_skaters_once_isu_names_them(self):
        heats = api.api_data((ROOT / 'tests/fixtures/gdansk-2025-relay-sample.json').read_bytes())
        event = {'event_result_id': 203, 'name': 'Women 3000 m Relay'}
        meta = {'event_result_round_id': 561, 'name': 'Finals'}
        team = heats[0]['event_result_round_heats_competitors'][0]
        member = lambda i, name: dict(
            event_result_round_heats_competitors_team_member_id=i,
            skaters_id=900 + i,
            skaters=dict(full_name=name, gender='F'),
        )
        team['event_result_round_heats_competitors_team_members'] = [member(2, 'Bea TEST'), member(1, 'Ann TEST')]
        parsed = api.heat_items(heats, event, meta, 'https://isu-skating.com/event')
        first, other = parsed[0]['participants'][0], parsed[0]['participants'][1]
        # ISU's order, each skater under the id the individual events use; a team not yet named has none.
        self.assertEqual([m['name'] for m in first['members']], ['Ann TEST', 'Bea TEST'])
        self.assertEqual(
            first['members'][0]['athlete_id'], data.athlete_id('Ann TEST', team['started_for_nf_code'], 'women')
        )
        self.assertEqual(other['members'], [])
        members = list(first['members'])
        # Official relay rounds stored before skaters were kept are fetched once more.
        stored = [dict(h, result_status='Official', evidence='official_results') for h in parsed]
        self.assertTrue(api.settled(stored))
        for h in stored:
            for p in h['participants']:
                p.pop('members')
        self.assertFalse(api.settled(stored))
        # A CHN relay row names the skaters when ISU lists them.
        obj = data.empty_snapshot('vancouver')
        obj['rounds']['updated_at'] = '2026-10-23T10:00:00+00:00'
        obj['rounds']['items'] = [
            dict(
                id='r',
                round_key='k',
                evidence='official_results',
                heat_number=1,
                source_url=SOURCE,
                participants=[dict(name='China', country='CHN', members=members)],
            )
        ]
        self.assertEqual(data.china_evidence(obj)[0][0]['heats'][0]['athletes'], ['Ann TEST', 'Bea TEST'])

    def test_real_official_single_and_relay_response_shapes(self):
        fixtures = ROOT / 'tests/fixtures'
        for file, eid, rid, label in [
            ('gdansk-2025-heats-sample.json', 200, 543, 'Women 1000 m'),
            ('gdansk-2025-relay-sample.json', 203, 561, 'Women 3000 m Relay'),
        ]:
            heats = api.api_data((fixtures / file).read_bytes())
            event = {'event_result_id': eid, 'name': label}
            meta = {'event_result_round_id': rid, 'name': 'Finals'}
            parsed = api.heat_items(heats, event, meta, 'https://isu-skating.com/event')
            self.assertEqual([p['group'] for p in parsed], ['A', 'B'])
            self.assertTrue(all(p['evidence'] == 'official_results' for p in parsed))
            # Vancouver calls the medal race 'Final', while older feeds call it 'Final A'.
            for final_label in ('Final', 'Final A', ' final '):
                with self.subTest(file=file, final_label=final_label):
                    labelled = copy.deepcopy(heats)
                    labelled[0]['name'] = final_label
                    mapped = api.heat_items(
                        labelled, event, meta, 'https://isu-skating.com/event', build.read_schedule('vancouver')
                    )
                    self.assertEqual([h['group'] for h in mapped], ['A', 'B'])
                    self.assertTrue(all(h['round_key'].endswith('/final/' + h['group']) for h in mapped))
            self.assertEqual(
                sum(p['penalty'] is not None for h in parsed for p in h['participants']), 1 if eid == 200 else 0
            )
            corrupted = copy.deepcopy(heats)
            corrupted[0]['event_result_id'] = 999
            with self.assertRaises(ValueError):
                api.heat_items(corrupted, event, meta, 'https://isu-skating.com/event')

    def test_exact_round_mapping_and_provisional_start_list(self):
        heat = {
            'event_result_round_heats_id': 1,
            'event_result_round_id': 2,
            'event_result_id': 3,
            'name': 'Heat 2',
            'status': 'Scheduled',
            'result_status': '',
            'event_result_round_heats_competitors': [
                {
                    'started_for_nf_code': 'CHN',
                    'skaters': {'full_name': 'TEST Competitor'},
                    'bib_number': 1,
                    'final_rank': None,
                    'final_result': None,
                }
            ],
        }
        parsed = api.heat_items(
            [heat],
            {'event_result_id': 3, 'name': 'Women 500 m'},
            {'event_result_round_id': 2, 'name': 'Preliminaries'},
            SOURCE,
            build.read_schedule('vancouver'),
        )
        self.assertEqual(parsed[0]['round_key'], build.read_schedule('vancouver')[0]['round_key'])
        self.assertEqual(parsed[0]['evidence'], 'official_start_list')
        self.assertTrue(parsed[0]['has_china'])
        self.assertEqual(parsed[0]['heat_number'], 2)
        self.assertIsNone(sync.penalty('DNF'))
        self.assertIsNone(sync.penalty('ADV'))
        self.assertEqual(sync.penalty('YC-2')['code'], 'YC-2')

    def test_ranking_pdf_distance_first_and_tied_ranks(self):
        text = (
            'Gdansk 2025\nWORLD RANKING\n1000 m Women\n'
            'Rank  Name                     ISU    Total\n'
            '1     SAMPLE Alpha             CHN    1000\n'
            '1     SAMPLE Beta              HKG    1000\n'
        )
        with patch.object(sync, 'pdf_pages', return_value=[text]):
            rounds, rankings = sync.parse_reports(b'%PDF', {'city': 'Gdansk', 'year': 2025}, SOURCE)
        self.assertEqual(rounds, [])
        self.assertEqual(len(rankings), 2)
        self.assertEqual({r['ranking_type'] for r in rankings}, {'world'})
        self.assertEqual({r['points'] for r in rankings}, {1000})
        self.assertEqual({r['rank'] for r in rankings}, {1})

    def test_new_heat_feed_supplies_existing_highlights_and_corrections(self):
        obj = data.empty_snapshot('vancouver')
        obj['rounds']['updated_at'] = '2026-10-23T10:00:00+00:00'
        obj['rounds']['items'] = [
            dict(
                id='one',
                round_key=build.read_schedule('vancouver')[0]['round_key'],
                evidence='official_start_list',
                heat_number=2,
                source_url=SOURCE,
                participants=[dict(name='TEST Person', country='CHN')],
            )
        ]
        records, covered = data.china_evidence(obj)
        self.assertEqual(records[0]['heats'][0]['number'], 2)
        self.assertEqual(len(covered), 1)
        start = obj['rounds']['items'][0]
        result = dict(
            start, id='result', evidence='official_results', participants=[dict(name='TEST Result', country='CHN')]
        )
        for ordering in ([result, start], [start, result]):
            obj['rounds']['items'] = ordering
            records, _ = data.china_evidence(obj)
            self.assertEqual(records[0]['heats'], [dict(number=2, athletes=['TEST Result'])])
            self.assertEqual(records[0]['evidence'], 'official_round_results')
        result['participants'][0]['country'] = 'HKG'
        records, corrected = data.china_evidence(obj)
        self.assertEqual(records, [])
        self.assertEqual(covered, corrected)

    def test_display_names_put_the_surname_last_everywhere(self):
        person = lambda name: dict(athlete_id=data.athlete_id(name, 'CHN', 'men'), name=name)
        obj = data.empty_snapshot('vancouver')
        obj['entries']['items'] = [person('LI Kun'), person('SONG KERUI'), person("VAN  'T WOUT Jens")]
        obj['rounds']['items'] = [dict(participants=[person('Kun Li'), person('Kerui SONG')])]
        names = data.display_names(obj)
        # The entry PDF's capitals mark the surname; an all-capitals entry falls back to the feed.
        self.assertEqual(names[person('LI Kun')['athlete_id']], 'Kun LI')
        self.assertEqual(names[person('SONG KERUI')['athlete_id']], 'Kerui SONG')
        self.assertEqual(names[person("Jens VAN 'T WOUT")['athlete_id']], "Jens VAN 'T WOUT")
        self.assertIsNone(data.surname_last('Margherita Betti'))
        # Without a results feed to compare, a two-part all-capitals entry still reads surname first.
        self.assertEqual(data.surname_last('SONG KERUI'), 'Kerui SONG')
        self.assertEqual(data.surname_last('KIM GIL-LI'), 'Gil-Li KIM')
        self.assertIsNone(data.surname_last('KUHNT TORZEWSKI PAULA'))
        self.assertTrue(data.given_first('Ching Shun Nicole LAW'))
        self.assertFalse(data.given_first('SONG KERUI'))

    def test_published_classifications_use_the_same_display_name(self):
        person = lambda name: dict(athlete_id=data.athlete_id(name, 'CHN', 'men'), name=name)
        obj = data.empty_snapshot('montreal')
        obj['entries']['items'] = [person('SONG KERUI')]
        obj['rounds']['items'] = [dict(participants=[person('Kerui SONG')])]
        # ISU's classification writes the same skater given-name first in capitals.
        obj['rankings']['items'] = [person('KERUI SONG'), dict(name='China', country='CHN')]
        with (
            mock.patch.object(data, 'load_snapshot', return_value=obj),
            mock.patch.object(data, 'distance_entrants', return_value=[]),
        ):
            shown = data.display_snapshot('montreal')
        self.assertEqual([r['name'] for r in shown['rankings']['items']], ['Kerui SONG', 'China'])


if __name__ == '__main__':
    unittest.main()
