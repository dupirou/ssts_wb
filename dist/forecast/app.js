const stationSelect = document.querySelector('#station');
const roundSelect = document.querySelector('#round');
const predictionTab = document.querySelector('#prediction');
const officialTab = document.querySelector('#official');
const container = document.querySelector('#heats');
const status = document.querySelector('#status');
const dateRange = document.querySelector('#station-dates');

const roundNames = {
  preliminaries: '预赛',
  heats: '小组赛',
  quarterfinal: '四分之一决赛',
  semifinal: '半决赛',
  final: '决赛'
};
const groupNames = { men: '男子', women: '女子', mixed: '混合' };
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const params = new URLSearchParams(location.search);
const official = (heat) =>
  heat.evidence === 'official_results' && heat.result_status?.toLowerCase() === 'official';
const forecastable = (heat) =>
  heat.format === 'individual' && heat.evidence === 'official_start_list';
let showResults = params.get('view') === 'results';
let stations = [];
let rounds = [];
let viewRequest = 0;
let stationRequest = 0;

function element(tag, value) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  return node;
}

async function json(path, missing = null) {
  const response = await fetch(path);
  if (response.status === 404 && missing) return missing;
  if (!response.ok) throw new Error('Data unavailable');
  return response.json();
}

function roundLabel(key, timetable) {
  const [date, session, gender, distance, round, group] = key.split('/');
  const name = timetable.get(key);
  const time = name?.beijing_time ? ' ' + name.beijing_time : '';
  const stage = session === 'repechage' ? '复活赛 · ' : '';
  const finalGroup = group === '-' ? '' : ' ' + group + ' 组';
  const relay = Number(distance) >= 2000 ? '接力' : '';
  return `${(name?.beijing_date || date).slice(5)}${time} · ${groupNames[gender] || ''}${distance} 米${relay} · ${stage}${roundNames[round] || round}${finalGroup}`;
}

function setOptions(select, options) {
  select.replaceChildren(...options.map(([id, name]) => new Option(name, id)));
  select.disabled = options.length === 0;
}

function visibleHeats(round) {
  return showResults ? round.heats.filter(official) : round.heats.filter(forecastable);
}

function rate(value) {
  return Number.isFinite(value) ? percent.format(value) : '—';
}

function heatCard(heat, forecast) {
  const card = element('section');
  const title = heat.group
    ? heat.group + ' 组'
    : heat.heat_number
      ? '第 ' + heat.heat_number + ' 组'
      : '比赛';
  const heading = element('h2', title);
  const table = element('table');
  const labels = showResults
    ? ['选手', '名次', '成绩', '晋级']
    : heat.group === 'A' && heat.round === 'final'
      ? ['选手', '道次', '夺冠', '奖牌']
      : heat.round === 'final'
        ? ['选手', '道次', '第一', '预计名次']
        : ['选手', '道次', '第一', '晋级'];
  const header = element('thead');
  const headerRow = element('tr');
  for (const label of labels) {
    const cell = element('th', label);
    cell.scope = 'col';
    headerRow.append(cell);
  }
  header.append(headerRow);
  const body = element('tbody');
  const predictions = new Map((forecast?.people ?? []).map((person) => [person.id, person]));
  const participants = [...heat.participants].sort((a, b) =>
    showResults
      ? (a.rank ?? Infinity) - (b.rank ?? Infinity)
      : a.starting_position - b.starting_position
  );
  for (const person of participants) {
    const row = element('tr');
    const athlete = element('th', person.name);
    athlete.scope = 'row';
    const country = element('span', person.country);
    country.className = 'country';
    athlete.append(country);
    row.append(athlete);
    const prediction = predictions.get(person.athlete_id);
    const medal = prediction?.medals?.reduce((sum, probability) => sum + probability, 0);
    let last = rate(prediction?.totalAdvance);
    if (heat.round === 'final') {
      last = heat.group === 'A' ? rate(medal) : (prediction?.expectedPlace?.toFixed(1) ?? '—');
    }
    const values = showResults
      ? [person.rank, person.result || person.penalty?.code, person.qualification]
      : [person.starting_position, rate(prediction?.first), last];
    for (const value of values) row.append(element('td', value ?? '—'));
    body.append(row);
  }
  table.append(header, body);
  card.append(heading, table);
  return card;
}

async function renderRound() {
  const request = ++viewRequest;
  const round = rounds.find((item) => item.key === roundSelect.value);
  container.replaceChildren();
  if (!round) {
    status.textContent = showResults ? '本站暂无正式成绩。' : '本站暂无可预测的已公布分组。';
    return;
  }
  let forecasts = [];
  if (!showResults) {
    status.textContent = '正在读取预测…';
    try {
      forecasts = await json('/api/forecast?' + new URLSearchParams({ round: round.key }));
    } catch {
      if (request === viewRequest) status.textContent = '预测暂时无法读取，请稍后刷新。';
      return;
    }
  }
  if (request !== viewRequest) return;
  if (
    !showResults &&
    !forecasts.some((group) => group.people.some((person) => person.first != null))
  ) {
    status.textContent = '本轮预测暂未发布。';
    return;
  }
  status.textContent = '';
  const byGroup = new Map(forecasts.map((forecast) => [forecast.id, forecast]));
  container.replaceChildren(
    ...visibleHeats(round).map((heat) => heatCard(heat, byGroup.get(heat.id)))
  );
}

function selectView(results, preferred = roundSelect.value) {
  showResults = results;
  predictionTab.setAttribute('aria-pressed', String(!results));
  officialTab.setAttribute('aria-pressed', String(results));
  const visible = rounds.filter((round) => visibleHeats(round).length);
  setOptions(
    roundSelect,
    visible.map((round) => [round.key, round.label])
  );
  if (visible.some((round) => round.key === preferred)) roundSelect.value = preferred;
  else if (results && visible.length) roundSelect.value = visible.at(-1).key;
  void renderRound();
}

async function loadStation(preferred) {
  const request = ++stationRequest;
  ++viewRequest;
  const id = stationSelect.value;
  const station = stations.find((item) => item.id === id);
  if (!station) return;
  dateRange.textContent = station.date_start + ' – ' + station.date_end;
  rounds = [];
  roundSelect.disabled = true;
  container.replaceChildren();
  status.textContent = '正在加载比赛数据…';
  try {
    const [schedule, groupData] = await Promise.all([
      json('/data/schedule/' + id + '.json', { entries: [] }),
      json('/data/competitions/' + id + '/rounds.json', { items: [] })
    ]);
    if (request !== stationRequest) return;
    const timetable = new Map(schedule.entries.map((entry) => [entry.round_key, entry]));
    const byRound = new Map();
    for (const heat of groupData.items) {
      if (!heat.round_key || (!official(heat) && !forecastable(heat))) continue;
      if (!byRound.has(heat.round_key)) byRound.set(heat.round_key, []);
      byRound.get(heat.round_key).push(heat);
    }
    rounds = [...byRound].map(([key, heats]) => ({
      key,
      label: roundLabel(key, timetable),
      start: timetable.get(key)?.utc_start || heats[0].source_start || key,
      heats: heats.sort(
        (a, b) => (a.group || '').localeCompare(b.group || '') || a.heat_number - b.heat_number
      )
    }));
    rounds.sort((a, b) => a.start.localeCompare(b.start));
    selectView(showResults, preferred);
  } catch {
    if (request === stationRequest) status.textContent = '比赛数据暂时无法读取，请稍后刷新。';
  }
}

predictionTab.addEventListener('click', () => selectView(false));
officialTab.addEventListener('click', () => selectView(true));
stationSelect.addEventListener('change', () => void loadStation());
roundSelect.addEventListener('change', () => void renderRound());

try {
  const data = await json('/data/calendar.json');
  stations = data.stations;
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const active = stations.find(
    (station) => station.date_start <= today && today <= station.date_end
  );
  const recent = stations.filter((station) => station.date_start <= today).at(-1);
  setOptions(
    stationSelect,
    stations.map((station) => [station.id, station.city || station.city_en])
  );
  const initial =
    stations.find((station) => station.id === params.get('station')) ||
    active ||
    (showResults ? recent : null) ||
    stations.find((station) => station.date_start >= today) ||
    recent ||
    stations[0];
  if (initial) {
    stationSelect.value = initial.id;
    await loadStation(params.get('round'));
  } else {
    status.textContent = '暂无分站。';
  }
} catch {
  status.textContent = '赛历暂时无法读取，请稍后刷新。';
}
