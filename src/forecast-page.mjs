import {roundForecast} from './private-analysis.mjs';

export const forecastHost = 'forecast.fusu.uk';

const files = new Map([
  ['/', '/forecast/'],
  ['/forecast/app.js', '/forecast/app.js'],
  ['/forecast/style.css', '/forecast/style.css'],
  ['/data/calendar.json', '/data/calendar.json'],
]);
const scheduleAsset = /^\/data\/schedule\/([a-z][a-z0-9-]*)\.json$/;
const roundsAsset = /^\/data\/competitions\/[a-z][a-z0-9-]*\/rounds\.json$/;
const roundPattern = /^\d{4}-\d{2}-\d{2}\/(?:qualifying|repechage|main)\/(men|women)\/(500|1000|1500)\/(?:preliminaries|heats|quarterfinal|semifinal|final)\/[AB-]$/;
const headers = {'X-Robots-Tag': 'noindex, nofollow'};

export async function serveForecastPage(request, env, preparedRounds) {
  const url = new URL(request.url);
  const head = request.method === 'HEAD';
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, {status: 405, headers: {...headers, Allow: 'GET, HEAD'}});
  }
  if (url.pathname === '/api/forecast') {
    const roundKey = url.searchParams.get('round');
    const match = roundPattern.exec(roundKey || '');
    if (!match || url.searchParams.getAll('round').length !== 1) return Response.json({error: 'invalid_round'}, {status: 400, headers});
    try {
      const groups = await roundForecast(env, preparedRounds, match[1], Number(match[2]), roundKey);
      const predictions = groups.map(({id, people}) => ({
        id,
        people: people.map(({id, first, totalAdvance, medals, expectedPlace}) => ({
          id, first, totalAdvance, medals, expectedPlace,
        })),
      }));
      const responseHeaders = {...headers, 'Cache-Control': 'public, max-age=60'};
      return head ? new Response(null, {headers: responseHeaders}) : Response.json(predictions, {headers: responseHeaders});
    } catch {
      return Response.json({error: 'forecast_unavailable'}, {status: 503, headers});
    }
  }
  // Expose the page and its race data on this host, including historical results.
  const schedule = scheduleAsset.exec(url.pathname);
  const path = files.get(url.pathname) ??
    (schedule ? '/data/' + schedule[1] + '.json' : roundsAsset.test(url.pathname) ? url.pathname : null);
  if (!path) return new Response(null, {status: 404, headers});
  const asset = await env.ASSETS.fetch(new Request(new URL(path, url), request));
  const response = new Response(asset.body, asset);
  response.headers.set('X-Robots-Tag', headers['X-Robots-Tag']);
  if (url.pathname === '/') response.headers.set('Cache-Control', 'no-cache');
  return response;
}
