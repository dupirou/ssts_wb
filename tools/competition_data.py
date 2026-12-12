"""Small, source-backed competition snapshots shared by sync and build."""

import hashlib
import json
import re
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'data/competitions'
ENTRIES = ROOT / 'data/distance_entries'
KINDS = ('entries', 'rounds', 'rankings')


def athlete_id(name, country, gender):
    # PDF rosters use LAST First, while results can use First LAST.
    tokens = sorted(re.findall(r'\w+', unicodedata.normalize('NFKC', name).casefold()))
    key = '|'.join([country, gender, *tokens])
    return 'ath-' + hashlib.sha256(key.encode()).hexdigest()[:20]


def empty_dataset():
    return dict(
        status='not_published', update_status='not_checked', checked_at=None, updated_at=None, source_urls=[], items=[]
    )


def empty_snapshot(event_id):
    return dict(schema_version=1, event_id=event_id, **{kind: empty_dataset() for kind in KINDS})


def load_snapshot(event_id, directory=DATA):
    path = directory / f'{event_id}.json'
    if not path.exists():
        return empty_snapshot(event_id)
    snapshot = json.loads(path.read_text(encoding='utf-8'))
    validate(snapshot, event_id)
    return snapshot


def surname_last(name):
    """'LI Kun' -> 'Kun LI'. Entry PDFs lead with the upper-case surname. An all-capitals
    two-part name is still 'SURNAME Given' ('SONG KERUI' -> 'Kerui SONG'); None when the
    capitals cannot mark the surname (no capitals, or three or more all-capital parts)."""
    tokens = name.split()
    n = next((i for i, t in enumerate(tokens) if not t.isupper()), len(tokens))
    if n == len(tokens) == 2:
        return '-'.join(part.capitalize() for part in tokens[1].split('-')) + ' ' + tokens[0]
    return ' '.join(tokens[n:] + tokens[:n]) if 0 < n < len(tokens) else None


def given_first(name):
    """Whether a name already reads 'Given SURNAME', as ISU's results feed mostly writes it."""
    tokens = name.split()
    n = next((i for i, t in enumerate(reversed(tokens)) if not t.isupper()), len(tokens))
    return 0 < n < len(tokens)


def display_names(snapshot, extra=()):
    """One spelling per athlete across the site, 'Given SURNAME'.

    Official sources disagree ('LI Kun' in entry PDFs, 'Kun LI' or 'Margherita Betti' in the
    results feed, 'SONG KERUI'), so the entry PDF's capitals decide the surname when they can,
    and any other source already in that form is the fallback. Stored data keeps ISU's text."""
    others = [p for heat in snapshot['rounds']['items'] for p in heat['participants']]
    others += [m for p in others for m in p.get('members', [])] + list(extra)
    names = {p['athlete_id']: ' '.join(p['name'].split()) for p in others if given_first(p['name'])}
    for person in snapshot['entries']['items']:
        flipped = surname_last(person['name'])
        if flipped:
            names[person['athlete_id']] = flipped
    return names


def distance_lists(event_id, directory=ENTRIES):
    """The stored per-distance entry lists, or [] when none were synced."""
    path = directory / f'{event_id}.json'
    return json.loads(path.read_text(encoding='utf-8')).get('lists', []) if path.exists() else []


def distance_entrants(event_id, directory=ENTRIES):
    return [p for entered in distance_lists(event_id, directory) for p in entered['participants']]


def entered_distances(event_id, directory=ENTRIES):
    """athlete_id -> the individual distances entered there.

    A failed refresh leaves the last lists for inspection but publishes no
    distances: last week's entry list may no longer be current.
    """
    path = directory / f'{event_id}.json'
    if not path.exists():
        return {}
    stored = json.loads(path.read_text(encoding='utf-8'))
    if stored.get('update_status') == 'error':
        return {}
    found = {}
    for entered in stored.get('lists', []):
        for person in entered['participants']:
            found.setdefault(person['athlete_id'], []).append(entered['distance_m'])
    return {athlete: sorted(distances) for athlete, distances in found.items()}


def unique_final_heats(items):
    """ISU sometimes publishes the same final under both Final and Finals, with distinct IDs."""
    finals = {}
    unique = []
    for heat in items:
        if heat.get('id', '').startswith('isu-heat-') and heat.get('round') == 'final' and heat.get('source_start'):
            # An official timed result can appear under the same scheduled round
            # with planned and actual start times on the Final / Finals pages.
            timed = (
                heat.get('round_key')
                and heat.get('evidence') == 'official_results'
                and str(heat.get('result_status')).lower() == 'official'
                and any(re.fullmatch(r'(?:\d+:)?\d+\.\d+', p.get('result') or '') for p in heat['participants'])
            )
            key = (
                heat['gender'],
                heat['distance_m'],
                heat['format'],
                heat['group'],
                heat.get('round_key') if timed else heat['source_start'],
            )
            # Preserve re-skates and revisions with different lineups, times, ranks or publication status.
            details = {k: v for k, v in heat.items() if k not in ('id', 'source_url', 'round_label', 'source_start')}
            participants = []
            for participant in heat['participants']:
                row = dict(participant)
                if row.get('members'):
                    row['members'] = [dict(m, name=m['name'].casefold()) for m in row['members']]
                if row.get('penalty'):
                    row['penalty'] = dict(row['penalty'], infringement_code=None)
                participants.append(row)
            details['participants'] = participants
            copies = finals.setdefault(key, [])
            for previous, kept in copies:
                same_time = kept['source_start'] == heat['source_start']
                aliases = {kept.get('round_label'), heat.get('round_label')} == {'Final', 'Finals'}
                if previous != details or not (same_time or (timed and aliases)):
                    continue
                for old, new in zip(kept['participants'], heat['participants']):
                    if not new.get('penalty'):
                        continue
                    code = new['penalty'].get('infringement_code')
                    saved = old['penalty'].get('infringement_code')
                    if code and saved and saved != code:
                        raise ValueError(f'Conflicting referee codes for duplicate final {key}')
                    if code and not saved:
                        old['penalty'] = dict(new['penalty'])
                break
            else:
                copies.append((details, heat))
                unique.append(heat)
            continue
        unique.append(heat)
    return unique


def confirmed_heat(heat):
    return heat.get('evidence') == 'official_results' and str(heat.get('result_status')).casefold() == 'official'


def numbered_heat_slot(heat):
    # Schedule identity distinguishes the repechage and main programme. The
    # planned/actual clock time is mutable; do not use it as the race identity.
    if (
        not heat.get('id', '').startswith('isu-heat-')
        or not heat.get('round_key')
        or heat.get('format') != 'individual'
        or type(heat.get('heat_number')) is not int
        or not re.fullmatch(r'Heat\s+' + str(heat['heat_number']), heat.get('heat_label') or '', re.I)
    ):
        return None
    return tuple(heat.get(k) for k in ('round_key', 'gender', 'distance_m', 'round', 'group', 'heat_number'))


def heat_lineup(heat):
    """An exact, order-independent lane draw backed by ISU competitor IDs."""
    lineup = [
        (p.get('starting_position'), p.get('official_skater_id'), p.get('country'))
        for p in heat.get('participants', [])
    ]
    if not lineup or any(
        type(lane) is not int or lane < 1 or not skater or not country for lane, skater, country in lineup
    ):
        return None
    if len({p[0] for p in lineup}) != len(lineup) or len({p[1] for p in lineup}) != len(lineup):
        return None
    return tuple(sorted(lineup))


def canonical_heats(items):
    """Attach blank start-list aliases to the single confirmed race for a slot.

    Never collapse two actual race results, moved lanes, or explicit re-skate
    labels. Only publication aliases are removed from the projection; raw
    source snapshots remain available for audit and replay.
    """
    official = {}
    for heat in items:
        if confirmed_heat(heat) and (slot := numbered_heat_slot(heat)):
            official.setdefault(slot, []).append(heat)

    aliases, replaced = {}, set()
    for heat in items:
        if (
            heat.get('evidence') != 'official_start_list'
            or str(heat.get('result_status')).casefold() != 'start list'
            or any(
                p.get(k) is not None
                for p in heat.get('participants', [])
                for k in ('rank', 'result', 'qualification', 'penalty', 'last_four_seconds')
            )
        ):
            continue
        candidates = official.get(numbered_heat_slot(heat), [])
        lineup = heat_lineup(heat)
        if len(candidates) != 1 or lineup is None:
            continue
        result = candidates[0]
        if heat.get('source_url') == result.get('source_url') or lineup != heat_lineup(result):
            continue
        aliases.setdefault(result['id'], []).append(heat['id'])
        replaced.add(heat['id'])

    return unique_final_heats(
        [
            dict(heat, alias_ids=sorted(set(heat.get('alias_ids', [])) | set(aliases[heat['id']])))
            if heat.get('id') in aliases
            else heat
            for heat in items
            if heat.get('id') not in replaced
        ]
    )


def display_snapshot(event_id):
    """The stored snapshot with every athlete under their display name, for publishing."""
    snapshot = load_snapshot(event_id)
    snapshot['rounds']['items'] = canonical_heats(snapshot['rounds']['items'])
    names = display_names(snapshot, distance_entrants(event_id))
    people = [p for h in snapshot['rounds']['items'] for p in h['participants']]
    # Classification rows repeat the athlete under yet another spelling ('KERUI SONG'); rename them too.
    ranked = [r for r in snapshot['rankings']['items'] if r.get('athlete_id')]
    for person in snapshot['entries']['items'] + people + [m for p in people for m in p.get('members', [])] + ranked:
        person['name'] = names.get(person['athlete_id'], person['name'])
    return snapshot


def validate(snapshot, event_id):
    if snapshot.get('schema_version') != 1 or snapshot.get('event_id') != event_id:
        raise ValueError('Snapshot event/schema mismatch')
    for kind in KINDS:
        dataset = snapshot[kind]
        if not isinstance(dataset['items'], list):
            raise ValueError('Invalid snapshot items')
        ids = [item['id'] for item in dataset['items']]
        if len(ids) != len(set(ids)):
            raise ValueError('Duplicate snapshot IDs: ' + kind)


def write_snapshot(snapshot, directory=DATA):
    validate(snapshot, snapshot['event_id'])
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / (snapshot['event_id'] + '.json')
    content = json.dumps(snapshot, ensure_ascii=False, indent=2) + '\n'
    if path.exists() and path.read_text(encoding='utf-8') == content:
        return False
    candidate = path.with_suffix('.tmp')
    candidate.write_text(content, encoding='utf-8')
    candidate.replace(path)
    return True


def china_evidence(snapshot):
    """Bridge the new official heat feed to the existing schedule highlighter.

    Return covered keys separately, so official corrections can remove old
    auto-highlights. Human-reviewed overrides still take precedence in build.
    """
    grouped = {}
    for heat in snapshot['rounds']['items']:
        if heat.get('round_key') and heat.get('evidence') in ('official_start_list', 'official_results'):
            # ISU can publish a new race ID for the result of the same numbered heat.
            by_number = grouped.setdefault(heat['round_key'], {})
            number = heat.get('heat_number')
            slot = number if number is not None else heat['id']
            if slot not in by_number or heat['evidence'] == 'official_results':
                by_number[slot] = heat
    records = []
    for key, by_number in grouped.items():
        heats = list(by_number.values())
        chinese = []
        for heat in heats:
            # A relay team is named by its skaters once ISU lists them (after the heat), else by the team.
            names = [
                n
                for p in heat['participants']
                if p['country'] == 'CHN'
                for n in ([m['name'] for m in p.get('members', [])] or [p['name']])
            ]
            number = heat.get('heat_number')
            # Each explicitly named Final A/B is one race within its own
            # schedule row; this does not infer which final a skater enters.
            if number is None and heat.get('group') in ('A', 'B') and len(heats) == 1:
                number = 1
            if names and isinstance(number, int):
                chinese.append(dict(number=number, athletes=names))
        if chinese:
            records.append(
                dict(
                    round_key=key,
                    country='CHN',
                    evidence='official_round_results'
                    if all(h['evidence'] == 'official_results' for h in heats)
                    else 'official_start_list',
                    source_url=heats[0]['source_url'],
                    verified_at=snapshot['rounds']['updated_at'],
                    heats=chinese,
                )
            )
    return records, set(grouped)


def export(out, venues, distances=lambda event_id: {}, season=None, *, archived_events=()):
    """`distances(event_id)` maps athlete_id to the individual distances entered there."""
    directory = out / 'data/competitions'
    directory.mkdir(parents=True, exist_ok=True)
    events = []
    archived_events = set(archived_events)
    for event in venues:
        event_id, city, city_en = event[:3]
        snapshot = display_snapshot(event_id)
        entered = distances(event_id)
        for person in snapshot['entries']['items']:
            if person['athlete_id'] in entered:
                person['distances'] = entered[person['athlete_id']]
        event = dict(id=event_id, city=city, city_en=city_en, **{kind: snapshot[kind]['status'] for kind in KINDS})
        if event_id in archived_events:
            event['archived'] = True
        events.append(event)
        (directory / f'{event_id}.json').write_text(
            json.dumps(snapshot, ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
        )
    (directory / 'index.json').write_text(
        json.dumps(dict(schema_version=1, season=season, events=events), ensure_ascii=False, indent=2) + '\n',
        encoding='utf-8',
    )
