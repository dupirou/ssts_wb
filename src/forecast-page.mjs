import {roundForecast} from './private-analysis.mjs';

import {archiveForHeat, hasFullForecast, matchForecastLineup} from './forecast-archive.mjs';

export const forecastHost = 'forecast.fusu.uk';

const roundPattern = /^\d{4}-\d{2}-\d{2}\/(?:qualifying|repechage|main)\/(men|women)\/(500|1000|1500)\/(?:preliminaries|heats|quarterfinal|semifinal|final)\/[AB-]$/;
const headers = {'X-Robots-Tag': 'noindex, nofollow'};

export function publicPrediction(groups, replay = false) {
  return groups.map(({id, people}) => ({
    id,
    ...(replay ? {replay} : {}),
    people: people.map(({id, first, direct, totalAdvance, medals, expectedPlace, expectedFinalPlace}) => ({
      id, first, direct, totalAdvance, medals, expectedPlace, expectedFinalPlace,
    })),
  }));
}

export async function serveRoundForecast(request, env, preparedRounds) {
  const url = new URL(request.url);
  const head = request.method === 'HEAD';
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, {status: 405, headers: {...headers, Allow: 'GET, HEAD'}});
  }
  const roundKey = url.searchParams.get('round');
  const match = roundPattern.exec(roundKey || '');
  if (!match || url.searchParams.getAll('round').length !== 1) {
    return head ? new Response(null, {status: 400, headers}) : Response.json({error: 'invalid_round'}, {status: 400, headers});
  }
  try {
    const responseHeaders = {...headers, 'Cache-Control': 'public, max-age=60'};
    if (head) return new Response(null, {headers: responseHeaders});
    const lineups = preparedRounds?.forecastLineups?.[roundKey];
    const archive = preparedRounds?.archive?.[roundKey];
    let predictions = [];
    if (lineups && archive) {
      predictions = lineups.heats.flatMap(heat => {
        const saved = archiveForHeat(archive, heat, lineups.cutoff, lineups.qualificationCode);
        if (['lineup_changed', 'rule_changed', 'timing_unverified'].includes(saved.mode)) {
          return [{id: heat.id, mode: saved.mode, people: []}];
        }
        if (!saved.group) return [];
        const [group] = publicPrediction([{...saved.group, id: heat.id}], saved.mode === 'replay');
        return [{
          ...group, mode: saved.mode, lineup_verified: saved.lineupVerified,
          ...(saved.recordedAt ? {recorded_at: saved.recordedAt} : {}),
        }];
      });
    } else if (lineups && Date.now() < lineups.cutoff) {
      const current = publicPrediction(await roundForecast(env, preparedRounds, match[1], Number(match[2]), roundKey));
      predictions = lineups.heats.flatMap(heat => {
        const group = current.find(entry => entry.id === heat.id);
        const lineup = matchForecastLineup(group, heat);
        return lineup && hasFullForecast(group) ? [{...group, mode: 'live', lineup_verified: lineup.lanesKnown}] : [];
      });
    }
    return Response.json(predictions, {headers: responseHeaders});
  } catch {
    return Response.json({error: 'forecast_unavailable'}, {status: 503, headers});
  }
}
