#!/usr/bin/env python3
"""Conservative ISU schedule checker for every station: reject partial or garbled programmes.

A station's programme is recorded the first time ISU publishes a complete one (every World Tour
discipline reaches its Final A, all on the station's own dates, in time order). Before racing
starts ISU may still restructure the tentative programme and the new one replaces it whole; once
racing has started only time changes are accepted, and more than ten at once need manual review.
A dynamic API refresh may update exact future round matches without replacing the detailed programme.
"""

import argparse
import csv
import io
import json
import re
import sys
import traceback
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from pathlib import Path
from urllib.parse import urljoin
import stations
import isu_transport
from schedule_store import FIELDS, IDENTITY, read, validate

ROOT = Path(__file__).resolve().parents[1]
EVENTS = 'https://www.isu-skating.com/en/short-track/events/'
HOSTS = {'www.isu-skating.com', 'isu-skating.com'}
DAY = re.compile(r'(\d{2})\.(\d{2})\.(\d{4})\b')
TIME = re.compile(r'^([01]?\d|2[0-3]):([0-5]\d)(?:\s+(.*))?$')
DIST = re.compile(r'\b(5000|3000|2000|1500|1000|500)\s*(?:m|metre|meter)', re.I)
MAX_TIME_CHANGES = 10
# Stop looking once a station's racing is over; start well before ISU usually publishes.
LOOKAHEAD_DAYS = 45


def event(label, session):
    x = re.sub(r'\s+', ' ', label).lower().strip()
    d = DIST.search(x)
    sex = (
        'X'
        if re.search(r'\bmixed\b', x)
        else 'W'
        if re.search(r'\b(women|women.s|ladies)\b', x)
        else 'M'
        if re.search(r'\b(men|men.s)\b', x)
        else None
    )
    if not d or not sex:
        raise ValueError('Unrecognized event: ' + label)
    distance = int(d.group(1))
    fmt = 'R' if 'relay' in x else 'I'
    group = '-'
    if re.search(r'\bfinal\s*b\b|\bb\s*final\b', x):
        round_ = 'F'
        group = 'B'
    elif re.search(r'\bfinal\s*a\b|\ba\s*final\b', x):
        round_ = 'F'
        group = 'A'
    elif 'quarter' in x:
        round_ = 'Q'
    elif 'semi' in x:
        round_ = 'S'
    elif 'prelim' in x:
        round_ = 'P'
    elif re.search(r'\bheats?\b', x):
        round_ = 'H'
    elif 'final' in x:
        round_ = 'F'
        group = 'A'
    else:
        raise ValueError('Unrecognized round: ' + label)
    return {'session': session, 'gender': sex, 'distance': str(distance), 'kind': fmt, 'round': round_, 'group': group}


def correct_montreal_programme(rows, station):
    """Apply only reviewed Montreal label and official first-heat time corrections.

    ISU's 29 Oct programme confirms the three 31 Oct repechage round labels.
    The 1 Nov start-list heat timestamps give local first-heat times: unlike the
    provisional event programme, these are specific to published race groups.
    Do not extrapolate unlisted round times or alter other stations.
    """
    if station['id'] != 'montreal':
        return rows
    mistaken = {'gender': 'M', 'distance': '1500', 'kind': 'I', 'round': 'S'}
    reviewed = {
        '10:53': {'gender': 'M', 'distance': '1500', 'kind': 'I', 'round': 'Q'},
        '11:33': {'gender': 'M', 'distance': '1500', 'kind': 'I', 'round': 'S'},
        '12:03': {'gender': 'X', 'distance': '2000', 'kind': 'R', 'round': 'S'},
    }
    for row in rows:
        if row['date'] != '2026-10-31' or row['session'] != 'R':
            continue
        expected = reviewed.get(row['time'])
        if expected and (
            all(row[k] == v for k, v in mistaken.items()) or all(row[k] == v for k, v in expected.items())
        ):
            row.update(expected)
    # ISU event-result start lists (round IDs 22940, 22919, 22955, 22961, 22964).
    # Values are original provisional start and the reviewed local first-heat start.
    # The ISU API encodes these local clock times with a Z suffix; they are NOT UTC.
    reviewed_starts = {
        ('R', 'M', '1000', 'I', 'H', '-'): ('10:06', '10:15'),
        ('R', 'W', '500', 'I', 'Q', '-'): ('10:26', '10:35'),
        ('R', 'W', '1500', 'I', 'Q', '-'): ('11:29', '11:38'),
        ('F', 'X', '2000', 'R', 'F', 'A'): ('13:41', '13:40'),
        ('F', 'M', '5000', 'R', 'F', 'A'): ('17:00', '16:57'),
    }
    for row in rows:
        if row['date'] != '2026-11-01':
            continue
        key = tuple(row[k] for k in ('session', 'gender', 'distance', 'kind', 'round', 'group'))
        correction = reviewed_starts.get(key)
        if correction and row['time'] == correction[0]:
            row['time'] = correction[1]
    return rows


def parse_text(text, station):
    allowed = {d.isoformat() for d in stations.dates(station)}
    lines = [re.sub(r'\s+', ' ', line).strip() for line in text.splitlines()]
    lines = [line for line in lines if line]
    day = session = None
    out = []
    for i, line in enumerate(lines):
        match = DAY.match(line)
        if match:
            iso = '-'.join(reversed(match.groups()))
            # Practice or travel days outside the station's dates carry no racing rows.
            day = iso if iso in allowed else None
            session = None
            continue
        low = line.lower()
        if day and 'session' in low:
            if 'qualif' in low:
                session = 'Q'
            elif 'repechage' in low:
                session = 'R'
            elif 'main' in low:
                session = 'F'
            continue
        if not day or not session:
            continue
        m = TIME.match(line)
        if not m:
            continue
        name = m.group(3) or (lines[i + 1] if i + 1 < len(lines) else '')
        if not re.search(r'\b(women|men|mixed|ladies)\b', name, re.I):
            continue
        out.append({'date': day, 'time': m.group(1).zfill(2) + ':' + m.group(2), **event(name, session)})
    return correct_montreal_programme(out, station)


def merge(found, old, station, now):
    """Return (action, rows to store or None, time changes) for an already validated programme."""
    if old is None:
        return 'created', found, []
    started = now >= stations.local_start(station)
    if [tuple(a[k] for k in IDENTITY) for a in found] != [tuple(b[k] for k in IDENTITY) for b in old]:
        if started:
            raise ValueError('ISU identity/order changed after racing began; manual review required')
        return 'replaced', found, []
    changes = [(i, b['time'], a['time']) for i, (a, b) in enumerate(zip(found, old), 1) if a['time'] != b['time']]
    if not changes:
        return 'unchanged', None, []
    if len(changes) > MAX_TIME_CHANGES and started:
        raise ValueError('Large change requires manual approval')
    return 'times', [{**b, 'time': a['time']} for a, b in zip(found, old)], changes


def merge_future_api_times(found, old, station, now):
    """Overlay only future exact row matches onto the accepted programme.

    A combined Finals row cannot move individual Final A/B rows. A start time
    already passed on either side is not a safe future change; retrospective
    results and manually verified actual times are a separate concern.
    """

    def key(row):
        return tuple(row[k] for k in IDENTITY)

    tz = ZoneInfo(station['timezone'])
    utc_now = now.astimezone(timezone.utc)

    def is_future(row):
        start = datetime.fromisoformat(f'{row["date"]}T{row["time"]}').replace(tzinfo=tz)
        # At a DST fold both interpretations must still be future.
        return start.astimezone(timezone.utc) > utc_now and start.replace(fold=1).astimezone(timezone.utc) > utc_now

    by_key = {key(r): r for r in found}
    rows, changes = [], []
    for n, before in enumerate(old, 1):
        after = by_key.get(key(before))
        if after and before['time'] != after['time'] and is_future(before) and is_future(after):
            changes.append((n, before['time'], after['time']))
            rows.append(dict(before, time=after['time']))
        else:
            rows.append(before)
    if not changes:
        return 'unchanged', None, []
    if len(changes) > MAX_TIME_CHANGES:
        raise ValueError('Large change requires manual approval')
    return 'times', validate(rows, station), changes


def write(rows, path):
    buffer = io.StringIO(newline='')
    writer = csv.DictWriter(buffer, fieldnames=FIELDS, lineterminator='\n')
    writer.writeheader()
    writer.writerows({k: r[k] for k in FIELDS} for r in rows)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    candidate = Path(path).with_suffix('.tmp')
    candidate.write_text(buffer.getvalue(), encoding='utf-8')
    candidate.replace(path)


def page_text(html):
    return isu_transport.page_text(html)


def identity(text, station):
    """ISU event pages head with 'City / CAN' and '30.10-01.11, 2026'."""
    days = stations.dates(station)
    span = f'{days[0]:%d.%m}-{days[-1]:%d.%m}, {days[-1]:%Y}'
    flat = stations.plain(re.sub(r'\s+', ' ', text))
    return span in flat and stations.plain(station['city_en'] + ' / ' + station['country']) in flat


def fetch(url):
    api = url.startswith('https://front-api.isu.org/events/getschedule/')
    return isu_transport.request_bytes(
        url,
        hosts={'front-api.isu.org'} if api else HOSTS,
        max_bytes=3_000_000,
        timeout=25,
        accept='application/json' if api else 'text/html',
        user_agent='SSTS-WB-ScheduleChecker/1.0 (+https://github.com/dupirou/ssts_wb)',
    ).decode('utf-8')


def discover(station, taken, fetcher=fetch, limit=12):
    """Find a station's ISU event page on ISU's events listing by its dates, city and country."""
    listing = fetcher(EVENTS)
    slugs = list(dict.fromkeys(re.findall(r'/short-track/events/eventdetail/(isu-short-track-[a-z0-9-]+)/', listing)))
    for slug in [s for s in slugs if s not in taken][:limit]:
        html = fetcher(urljoin(EVENTS, 'eventdetail/' + slug + '/'))
        if not identity(page_text(html)[:5000], station):
            continue
        # Event tabs carry the event id (tab=schedule_16272); short ids belong to shared tabs.
        ids = {i for i in re.findall(r'[?&]tab=[a-z]+_(\d+)', html) if len(i) >= 4}
        if len(ids) != 1:
            raise ValueError('Ambiguous ISU event id for ' + station['id'])
        return {'slug': slug, 'event_id': int(ids.pop())}
    return None


def dynamic_programme(body, station):
    try:
        data = json.loads(body)['data']
        if data['discipline']['discipline_id'] != 3:
            raise ValueError('Unexpected schedule discipline')
        rows = []
        for item in data['value']:
            stamp = datetime.fromisoformat(item['start_time'])
            if stamp.tzinfo is None:
                raise ValueError('Missing schedule timezone')
            local = stamp.astimezone(ZoneInfo(station['timezone']))
            title, stage = item['event_schedule_title'], item['round_information']
            if title.casefold() == 'mixed team relay':
                title = 'Mixed 2000 m Relay'
            session = 'Q' if local.date().isoformat() == station['date_start'] else 'F'
            if re.match(r'rep(?:\.|echage)\s', stage, re.I):
                session = 'R'
            row = event(title + ' ' + stage, session)
            if stage.casefold() == 'finals':
                row['group'] = '-'  # ISU gives a single start for the whole finals block.
            rows.append({'date': local.date().isoformat(), 'time': local.strftime('%H:%M'), **row})
        return rows
    except (KeyError, TypeError, json.JSONDecodeError) as exc:
        raise ValueError('Schedule tab is published but no programme rows could be read') from exc


def sync_station(station, fetcher=fetch, now=None, directory=stations.SCHEDULES, meta=None):
    """Check one station's official programme. Returns (action, time changes)."""
    now = now or stations.utc_now()
    meta = meta if meta is not None else {}
    url = stations.page_url(station, 'schedule')
    html = fetcher(url)
    text = page_text(html)
    if not identity(text[:5000], station):
        raise ValueError("ISU page is not labelled with the station's city and dates")
    found = parse_text(text, station)
    path = stations.schedule_path(station['id'], directory)
    previous = read(path)
    source = 'official_isu_schedule_html'
    if not found and 'loading_schedule' in text:
        if (
            previous
            and now < stations.local_start(station)
            and (meta.get(station['id']) or {}).get('source') != 'official_isu_schedule_api'
        ):
            return 'live', []
        if re.search(rf'[?&]tab=schedule_{station["isu"]["event_id"]}\b', html):
            url = 'https://front-api.isu.org/events/getschedule/' + station['isu']['slug']
            found = dynamic_programme(fetcher(url), station)
            source = 'official_isu_schedule_api'
    if not found:
        # The requested URL itself names the schedule tab, so ask the plain event page whether
        # ISU lists one: a listed tab without readable rows is a parsing failure, not "unpublished".
        if re.search(rf'[?&]tab=schedule_{station["isu"]["event_id"]}\b', fetcher(stations.page_url(station))):
            raise ValueError('Schedule tab is published but no programme rows could be read')
        return 'not_published', []
    found = validate(found, station)
    during_race_api = source == 'official_isu_schedule_api' and previous and now >= stations.local_start(station)
    if during_race_api:
        action, rows, changes = merge_future_api_times(found, previous, station, now)
    else:
        action, rows, changes = merge(found, previous, station, now)
    if rows is not None:
        write(rows, path)
    stamp = now.isoformat()
    last = (meta.get(station['id']) or {}).get('last_successful_schedule_check_utc') or ''
    # A successful check is published once per UTC day, or immediately when the programme changed.
    if rows is not None or last[:10] != stamp[:10]:
        meta[station['id']] = {
            'last_successful_schedule_check_utc': stamp,
            'source': source,
            'source_url': url,
            'notes': (
                'Official live programme checked; only exact future round times may change.'
                if during_race_api
                else "Full programme verification passed: every discipline reaches its finals on the station's dates."
            ),
        }
    return action, changes


def save_stations(config, path=stations.CONFIG):
    path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--station', help='Check one station id; default: every station due a check')
    p.add_argument('--fixture', help='Parse a saved schedule page instead of fetching (requires --station)')
    args = p.parse_args()
    now = stations.utc_now()
    config = stations.load()
    meta = stations.load_meta()
    if args.fixture:
        station = stations.get(args.station)
        rows = validate(parse_text(page_text(Path(args.fixture).read_text(encoding='utf-8')), station), station)
        print('Fixture programme valid:', len(rows), 'rounds')
        return 0
    unexpected = False
    taken = {s['isu']['slug'] for s in config['stations'] + config['championships'] if s.get('isu')}
    for station in stations.stations_to_sync(config['stations']):
        if args.station and station['id'] != args.station:
            continue
        if not args.station and not stations.within(station, now, LOOKAHEAD_DAYS, 0):
            continue
        try:
            if not station.get('isu'):
                found = discover(station, taken)
                if not found:
                    print(station['id'], 'ISU event page not listed yet')
                    continue
                station['isu'] = found
                taken.add(found['slug'])
                save_stations(config)
                print(station['id'], 'ISU event page found:', found)
            action, changes = sync_station(station, now=now, meta=meta)
            print(station['id'], 'official schedule', action, '; time changes:', changes)
        except ValueError as exc:
            print(
                f'::warning::{station["id"]}: ISU schedule rejected; previous programme retained: {exc}',
                file=sys.stderr,
            )
        except Exception as exc:
            unexpected = True
            print(f'::error::{station["id"]}: unexpected ISU schedule failure: {exc}', file=sys.stderr)
            traceback.print_exc()
    stations.save_meta(meta)
    return int(unexpected)


if __name__ == '__main__':
    sys.exit(main())
