import {roundForecast} from './private-analysis.mjs';

import { archivedRound } from './forecast-archive.mjs';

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
  if (!match || url.searchParams.getAll('round').length !== 1) return Response.json({error: 'invalid_round'}, {status: 400, headers});
  try {
    const saved = archivedRound(preparedRounds?.archive?.[roundKey]);
    const predictions = saved?.groups ?? publicPrediction(
      await roundForecast(env, preparedRounds, match[1], Number(match[2]), roundKey),
    );
    const responseHeaders = {...headers, 'Cache-Control': 'public, max-age=60'};
    return head ? new Response(null, {headers: responseHeaders}) : Response.json(predictions, {headers: responseHeaders});
  } catch {
    return Response.json({error: 'forecast_unavailable'}, {status: 503, headers});
  }
}
