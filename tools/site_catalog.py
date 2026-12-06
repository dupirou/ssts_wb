"""Derived results and current-season athlete indexes."""

import json
from pathlib import Path
from urllib.parse import urlsplit


DISTANCES = {(g, d) for g in ('men', 'women') for d in (500, 1000, 1500)}


def complete_protocol(tables):
    if set(tables) != DISTANCES:
        return False
    sources = set()
    for rows in tables.values():
        ranks = sorted(r['rank'] for r in rows)
        if (
            ranks != list(range(1, len(rows) + 1))
            or len({r['athlete_id'] for r in rows}) != len(rows)
            or any(type(r.get('points')) is not int or r['points'] <= 0 for r in rows)
        ):
            return False
        sources.update(r.get('source_url', '') for r in rows)
    return len(sources) == 1 and urlsplit(next(iter(sources))).path.lower().endswith('.pdf')


def export(out: Path, calendar: dict, standings_path=None):
    people, ranking_tables, helmet_evidence = {}, {}, {}
    latest_protocol = None
    for event in calendar['stations']:
        path = out / 'data/competitions' / (event['id'] + '.json')
        if not path.exists():
            continue
        snapshot = json.loads(path.read_text(encoding='utf-8'))
        # ISU assigns a single helmet number per athlete for the current season.
        # Confirm it against official individual heats from every available station;
        # never let a conflicting station silently overwrite the season number.
        for heat in snapshot['rounds']['items']:
            if heat.get('format') != 'individual' or heat.get('evidence') not in (
                'official_results',
                'official_start_list',
            ):
                continue
            for participant in heat['participants']:
                number = participant.get('helmet_number')
                if type(number) is not int or number <= 0:
                    continue
                key = (participant.get('athlete_id'), participant.get('country'), heat.get('gender'))
                if key[0] is None:
                    continue
                evidence = helmet_evidence.setdefault(key, dict(numbers=set(), events=set()))
                evidence['numbers'].add(number)
                evidence['events'].add(event['id'])
        for person in snapshot['entries']['items']:
            aid = person['athlete_id']
            item = people.setdefault(
                aid,
                dict(id=aid, name=person['name'], country=person['country'], gender=person['gender'], events=[]),
            )
            if person['name'] != item['name']:
                item.setdefault('aliases', []).append(person['name'])
            item['events'].append(dict(event_id=event['id'], city=event['city'], season=calendar['season']))
        rankings = snapshot.get('rankings', {})
        tables = {}
        for ranking in rankings.get('items', []):
            if (
                ranking.get('ranking_type') == 'world_tour'
                and ranking.get('format') == 'individual'
                and ranking.get('gender') in ('men', 'women')
                and type(ranking.get('rank')) is int
                and ranking['rank'] > 0
            ):
                tables.setdefault((ranking['gender'], ranking['distance_m']), []).append(ranking)
        order = (event.get('date_end', event.get('date_start', '')), rankings.get('updated_at') or '')
        station_tables = {
            key: dict(order=order, event_id=event['id'], city=event['city'], items=items)
            for key, items in tables.items()
        }
        if complete_protocol(tables) and (latest_protocol is None or order > latest_protocol[0]):
            latest_protocol = (order, station_tables)
        for key, table in station_tables.items():
            if key not in ranking_tables or order > ranking_tables[key]['order']:
                ranking_tables[key] = table
    if latest_protocol:
        ranking_tables = latest_protocol[1]
    for person in people.values():
        evidence = helmet_evidence.get((person['id'], person['country'], person['gender']))
        if evidence and len(evidence['numbers']) == 1:
            person['helmet_number'] = next(iter(evidence['numbers']))
            person['helmet_source_events'] = sorted(evidence['events'])

    ranking_events = {}
    for table in ranking_tables.values():
        ranking_events[table['event_id']] = dict(event_id=table['event_id'], city=table['city'])
        for ranking in table['items']:
            person = people.get(ranking['athlete_id'])
            if person and person['gender'] == ranking['gender']:
                person.setdefault('season_rankings', []).append(
                    dict(distance_m=ranking['distance_m'], rank=ranking['rank'])
                )
    # A complete signed-off season classification after a station takes precedence
    # over the WCD feed, which can keep returning the previous station's points.
    # A partial Protocol never displaces the six-table WCD snapshot.
    standings_path = standings_path or Path(__file__).resolve().parents[1] / 'data/world_tour_rankings.json'
    ranking_context = None
    if not latest_protocol and standings_path.exists():
        official = json.loads(standings_path.read_text(encoding='utf-8'))
        if official.get('schema_version') != 1 or official.get('season') != calendar['season']:
            raise ValueError('Current World Tour standings season/schema mismatch')
        tables = official.get('tables', [])
        if len(tables) != 6 or {(t['gender'], t['distance_m']) for t in tables} != DISTANCES:
            raise ValueError('Incomplete official World Tour individual ranking set')
        for person in people.values():
            person.pop('season_rankings', None)
        ranking_events = {}
        for table in tables:
            for record in table['items']:
                person = people.get(record['athlete_id'])
                if person and person['gender'] == table['gender'] and person['country'] == record['country']:
                    person.setdefault('season_rankings', []).append(
                        dict(distance_m=table['distance_m'], rank=record['rank'])
                    )
        ranking_context = dict(source_url=official['source_url'], synced_at=official['checked_at'])
    for person in people.values():
        if 'season_rankings' in person:
            person['season_rankings'].sort(key=lambda r: r['distance_m'])
    datasets = {
        'athletes.json': dict(
            schema_version=1,
            season=calendar['season'],
            ranking_as_of=list(ranking_events.values()),
            ranking_context=ranking_context,
            items=sorted(people.values(), key=lambda p: (p['name'].casefold(), p['id'])),
        ),
    }
    for name, value in datasets.items():
        (out / 'data' / name).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
