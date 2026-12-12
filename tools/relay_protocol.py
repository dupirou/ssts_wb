"""Reconcile reviewed, locally frozen C73B relay times with a published lineup.

C73B lists teams/rosters and finish times, not lanes, splits, or an actual
start timestamp. In the reviewed file lanes pin the ISU live draw we checked;
no unsupported facts are copied from the report.
"""

import json
import re
from urllib.parse import urlsplit

import competition_data as data
from heats_schema import parse_time_seconds

REVIEWED = data.ROOT / 'data/raw/official_relay_results.json'
PROTOCOL_HOST = 'isu-d8g8b4b7ece7aphs.a03.azurefd.net'


def reconciled_relay(heat, reviewed):
    protocol = reviewed['protocol']
    url = urlsplit(protocol['source_url'])
    if (
        url.scheme != 'https'
        or url.netloc != PROTOCOL_HOST
        or not re.search(r'/[a-f0-9]{64}\.pdf$', url.path)
        or protocol['report'] != 'C73B'
        or not all(type(protocol[k]) is int and protocol[k] > 0 for k in ('source_page', 'race_number'))
    ):
        raise ValueError('Invalid reviewed C73B provenance')

    if (
        heat.get('id') != reviewed['heat_id']
        or heat.get('format') != 'relay'
        or heat.get('group') != reviewed['group']
        or heat.get('round_key') != reviewed['round_key']
    ):
        raise ValueError('Reviewed C73B race identity does not match')
    teams = reviewed['teams']
    expected = {row['country']: row for row in teams}
    places = sorted(teams, key=lambda row: row['rank'])
    timed = [row['result'] for row in places]
    if (
        not places
        or len(expected) != len(places)
        or [row['rank'] for row in places] != list(range(1, len(places) + 1))
        or {row['lane'] for row in places} != set(range(1, len(places) + 1))
        or not all(re.fullmatch(r'\d+:[0-5]\d\.\d{3}', value) for value in timed)
        or sorted(timed, key=parse_time_seconds) != timed
    ):
        raise ValueError('Invalid reviewed C73B result rows')

    participants = heat['participants']
    if len(participants) != len(teams) or {p.get('country') for p in participants} != set(expected):
        raise ValueError('Reviewed C73B team list does not match')
    result = []
    for participant in participants:
        country = participant['country']
        row = expected[country]
        ids = {data.athlete_id(name, country, heat['gender']) for name in row['members']}
        members = participant.get('members', [])
        if (
            participant.get('starting_position') != row['lane']
            or participant.get('athlete_id') != f'team-{country}-{heat["gender"]}'
            or not participant.get('official_skater_id')
            or len(ids) != 4
            or len(members) != 4
            or not all(m.get('official_skater_id') for m in members)
            or {m.get('athlete_id') for m in members} != ids
        ):
            raise ValueError(f'Reviewed C73B lineup or lane does not match for {country}')
        result.append(dict(participant, rank=row['rank'], result=row['result'], qualification=None, penalty=None))

    return dict(
        heat,
        result_status='Official',
        evidence='official_results',
        participants=sorted(result, key=lambda row: row['rank']),
        result_protocol=protocol,
    )


def apply_reviewed_results(event_id, heats, problems):
    reviewed = {row['heat_id']: row for row in json.loads(REVIEWED.read_text(encoding='utf-8')).get(event_id, [])}
    results = []
    for heat in heats:
        if heat['id'] in reviewed:
            try:
                heat = reconciled_relay(heat, reviewed[heat['id']])
            except ValueError as exc:
                problems.append(f'{heat["id"]}: {exc}')
        results.append(heat)
    return results
