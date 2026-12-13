"""Compile earlier individual workloads from ISU relay results for 2025/26.

Only the six meets exposing heat-specific line-ups in the official results API
are used. The training supplement has no team standings or finish information.
"""

import argparse
import json
from pathlib import Path
from time import sleep

import isu_results
import isu_transport
from heats_schema import local_wallclock_to_utc

ROOT = Path(__file__).resolve().parents[1]
HISTORY = ROOT / 'data/heats'
API = isu_results.API + '/events/get-event-result-'


def appearances(heat, city):
    if heat.get('status') != 'Finished' or heat.get('result_status') != 'Official':
        return None
    clock = local_wallclock_to_utc(heat.get('date'), city)
    if not clock:
        return None
    members = set()
    for team in heat['event_result_round_heats_competitors']:
        if team.get('final_result') == 'DNS':
            continue
        ids = [m.get('skaters_id') for m in team.get('event_result_round_heats_competitors_team_members') or []]
        if len(ids) != 4 or len(set(ids)) != 4 or any(type(i) is not int or i < 1 for i in ids):
            continue
        if members.intersection(ids):
            raise ValueError('Skater appeared twice in the same relay')
        members.update(ids)
    return (clock, sorted(members)) if members else None


def collect(cache, offline):
    def read(name, url, form=None):
        path = cache / name
        if not path.exists() and not offline:
            host = 'front-api.isu.org' if form else 'www.isu-skating.com'
            body = isu_transport.request_bytes(url, hosts={host}, max_bytes=16_777_216, form=form)
            path.write_bytes(body)
            sleep(1)
        return path.read_bytes()

    def number(obj, key):
        value = str(obj[key])
        if not value.isdigit():
            raise ValueError('Unexpected ISU identifier')
        return value

    def event_heats(event):
        eid = number(event, 'official_event_id')
        seen = set()
        page = read(eid + '.html', event['source']['url'])
        for result in isu_results.embedded_results(page):
            if number(result, 'event_id') != eid or 'relay' not in result.get('name', '').lower():
                continue
            distance = int(result['discipline_distance'])
            if distance not in (2000, 3000, 5000):
                continue
            rid = number(result, 'event_result_id')
            raw = read(f'round-{rid}.json', API + 'round', {'event_result_id': rid})
            for r in isu_results.api_data(raw):
                if number(r, 'event_result_id') != rid:
                    raise ValueError('Mismatched ISU event')
                rd = number(r, 'event_result_round_id')
                raw = read(
                    f'{rid}-{rd}.json',
                    API + 'round-heats-stk-team',
                    {'event_result_id': rid, 'event_result_round_id': rd, 'country_code': ''},
                )
                for heat in isu_results.api_data(raw):
                    hid = number(heat, 'event_result_round_heats_id')
                    if number(heat, 'event_result_round_id') != rd or hid in seen:
                        raise ValueError('Duplicate or mismatched relay')
                    seen.add(hid)
                    info = appearances(heat, event['city'])
                    if info:
                        clock, members = info
                        yield [hid, clock, distance, members]

    out = {}
    for meta in json.loads((HISTORY / 'events.json').read_text())['items']:
        if not '2025-07-01' <= meta['date_start'] < '2026-07-01':
            continue
        event = json.loads((HISTORY / meta['file']).read_text())
        heats = sorted(event_heats(event), key=lambda h: (h[1], h[0]))
        if not heats:
            raise ValueError('No verified relay appearances for ' + meta['event_id'])
        out[meta['event_id']] = heats
    return out


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, default=ROOT / 'build/prediction-relays')
    parser.add_argument('--offline', action='store_true')
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    results = collect(args.cache, args.offline)
    blocks = []
    for key, heats in results.items():
        lines = [json.dumps(h, separators=(',', ':')) for h in heats]
        blocks.append('  ' + json.dumps(key) + ': [\n    ' + ',\n    '.join(lines) + '\n  ]')
        print(key, len(heats), 'relay heats', sum(len(h[3]) for h in heats), 'verified starts')
    (ROOT / 'tools/prediction/relay-history.json').write_text('{\n' + ',\n'.join(blocks) + '\n}\n')
