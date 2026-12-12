"""Separate a successful poll from a new public data release.

Only explicitly recognized, validated metadata can be skipped. If the last
published resource check is old, keep a periodic snapshot refresh for readers
without a working heartbeat. Treat every unknown change as publishable.
"""

import json
import re
import subprocess
from datetime import datetime, timedelta, timezone

SNAPSHOT_MAX_AGE = timedelta(hours=24)
DATASET = {'entries', 'rounds', 'rankings'}


def scope(path):
    path = path.removeprefix('dist/')
    if re.fullmatch(r'data/competitions/[a-z0-9-]+\.json', path) and not path.endswith('/index.json'):
        return 'competition'
    if re.fullmatch(r'data/competitions/[a-z0-9-]+/(entries|rounds|rankings)\.json', path):
        return 'dataset'
    if path == 'data/world_tour_rankings.json':
        return 'world-tour'
    if path in (
        'data/quota_roster/standings_2026_27.json',
        'data/quota_roster/quotas_2026_27.json',
        'data/quota_roster/chn_roster_forecast.json',
    ):
        return 'quota'
    if re.fullmatch(r'data/[a-z0-9-]+\.json', path) and path not in (
        'data/calendar.json',
        'data/updates.json',
        'data/sync_meta.json',
    ):
        return 'schedule-evidence'
    return None


def comparisons(old, new, location=()):
    if type(old) is not type(new):
        yield location, old, new
    elif isinstance(old, dict) and old.keys() == new.keys():
        for key in old:
            yield from comparisons(old[key], new[key], (*location, key))
    elif isinstance(old, list) and len(old) == len(new):
        for a, b in zip(old, new, strict=True):
            yield from comparisons(a, b, (*location, '*'))
    elif old != new:
        yield location, old, new


def stamp(value):
    if not isinstance(value, str):
        return None
    try:
        when = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return when if when.tzinfo else None
    except ValueError:
        return None


def metadata_only(path, old, new, now):
    kind = scope(path)
    if not kind:
        return False
    for loc, before, after in comparisons(old, new):
        at_before, at_after = stamp(before), stamp(after)
        if (
            kind in ('competition', 'dataset', 'quota')
            and loc
            and loc[-1] in ('name', 'name_latin')
            and isinstance(before, str)
            and isinstance(after, str)
            and before.casefold() == after.casefold()
        ):
            continue
        if not at_before or not at_after or at_after < at_before:
            return False
        if (
            (kind == 'dataset' and loc == ('checked_at',))
            or (kind == 'world-tour' and loc == ('checked_at',))
            or (kind == 'competition' and len(loc) == 2 and loc[0] in DATASET and loc[1] == 'checked_at')
        ):
            if now - at_before > SNAPSHOT_MAX_AGE:
                return False
            continue
        if (kind == 'dataset' and loc == ('updated_at',)) or (
            kind == 'competition' and len(loc) == 2 and loc[0] in DATASET and loc[1] == 'updated_at'
        ):
            continue
        if kind == 'schedule-evidence' and loc == ('entries', '*', 'china', 'verified_at'):
            continue
        if kind == 'quota' and (
            loc in (('generated_at',), ('fetched_at',))
            or (len(loc) == 2 and loc[0] in ('wrd_as_of', 'relay_as_of'))
            or (
                loc
                and loc[-1] == 'as_of'
                and loc[0] in ('top40_watch', 'world_rankings_individual', 'junior_world_cup_individual')
            )
        ):
            continue
        return False
    return True


def git(*args):
    return subprocess.check_output(['git', *args])


def staged_decision(now):
    parts = git('diff', '--cached', '--name-status', '--no-renames', '-z').split(b'\0')[:-1]
    if not parts:
        return 'unchanged'
    for change, path_bytes in zip(parts[::2], parts[1::2], strict=True):
        path = path_bytes.decode()
        if change != b'M' or scope(path) is None:
            return 'publish'
        try:
            old = json.loads(git('show', 'HEAD:' + path))
            new = json.loads(git('show', ':' + path))
        except (ValueError, OSError, subprocess.CalledProcessError):
            return 'publish'
        if not metadata_only(path, old, new, now):
            return 'publish'
    return 'metadata-only'


if __name__ == '__main__':
    print(staged_decision(datetime.now(timezone.utc)))
