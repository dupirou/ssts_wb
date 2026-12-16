(function () {
  'use strict';
  const { h, requestJSON } = window.SSTS.ui;
  const { publicForecast } = window.SSTS.navigation;
  // The preference only avoids requests for ordinary readers. The Worker verifies the cookie.
  const ANALYSIS_CACHE_TTL = 60_000;
  const analysisCache = new Map();
  let analysisUnlocked = false;
  try {
    analysisUnlocked = localStorage.getItem('ssts.analysis') === '1';
  } catch {}

  function rememberAnalysis(value) {
    analysisUnlocked = value;
    if (!value) analysisCache.clear();
    try {
      if (value) localStorage.setItem('ssts.analysis', '1');
      else localStorage.removeItem('ssts.analysis');
    } catch {}
  }

  function attachAnalysis({
    dialog,
    body,
    toolbar,
    trigger,
    round,
    initialHeats,
    cells,
    heatHeads,
    cls,
    onTab,
    changeOrder
  }) {
    const controls = h('div', { class: 'analysis-controls' });
    const message = h('span', { class: 'analysis-msg faint tiny', role: 'status' });
    const call = (data) =>
      fetch('/internal/analysis', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
    body.prepend(controls);
    let predicting = false;
    let generation = 0;
    let lineupVersion = '';
    let openedDives = new Set();
    function clearUI() {
      for (const cell of cells.values()) {
        cell.metrics.hidden = true;
        cell.metrics.replaceChildren();
        cell.dive.hidden = true;
        cell.dive.replaceChildren();
      }
      for (const head of heatHeads.values()) {
        head.querySelectorAll('.analysis-heat-meta').forEach((el) => el.remove());
      }
    }
    const PACE_LABELS = {
      fast: '预计节奏快于同轮',
      slow: '预计节奏慢于同轮'
    };
    const BLOCKED_FORECAST = {
      lineup_changed: '名单已调整 · 不显示旧预测',
      rule_changed: '晋级规则已更新 · 不显示旧预测',
      timing_unverified: '生成时间未核实 · 不显示预测'
    };
    const FACTOR_LABELS = [
      ['base_skill', '基础实力'],
      ['lane', '起跑道次'],
      ['opening_split', '首圈启动'],
      ['finishing_kick', '末两圈冲刺'],
      ['venue_pace', '冰场净速度'],
      ['recent_form', '近期状态'],
      ['repechage_context', '复活赛背景']
    ];
    function buildHistoryParts(person) {
      const parts = [];
      if (person.starts) {
        parts.push(
          '赛季胜率 ' +
            Math.round((100 * person.wins) / person.starts) +
            '% (' +
            person.wins +
            '/' +
            person.starts +
            ')'
        );
      }
      if (person.opening != null) {
        parts.push('首段均时 ' + person.opening.toFixed(2) + 's (' + person.openingSamples + '次)');
      }
      if (person.china) {
        parts.push(
          '近三季单项 ' +
            person.china.count +
            '次 · 最好第' +
            person.china.best +
            ' · 领奖台' +
            person.china.podiums +
            '次'
        );
      }
      return parts;
    }
    function buildDeepDivePanel(person, dive, heat, group) {
      const box = h('details', { class: 'analysis-dive' }, h('summary', { text: '数据分析' }));
      const grid = h('div', { class: 'analysis-dive-body' });

      if (round.round !== 'final') {
        const pathParts = [];
        if (person.first != null)
          pathParts.push('小组第一 ' + Math.round(person.first * 100) + '%');
        if (person.direct != null) pathParts.push('大Q ' + Math.round(person.direct * 100) + '%');
        if (
          person.smallQ != null &&
          ((heat?.qualificationRule?.small_q_actual ?? 0) > 0 || person.smallQ > 0)
        ) {
          pathParts.push('小q ' + Math.round(person.smallQ * 100) + '%');
        }
        if (pathParts.length) {
          grid.append(
            h('span', { class: 'analysis-dive-label', text: '晋级路径' }),
            h('span', {
              class: 'analysis-dive-val num',
              text: pathParts.join(' · ')
            })
          );
        }
      }
      if (person.incident != null) {
        const incPct = Math.round(person.incident * 100);
        const incText =
          person.pen != null && person.dnf != null
            ? incPct +
              '%（犯规 ' +
              Math.round(person.pen * 100) +
              '% · 未完赛 ' +
              Math.round(person.dnf * 100) +
              '%）'
            : incPct + '%';
        grid.append(
          h('span', { class: 'analysis-dive-label', text: '意外概率' }),
          h('span', {
            class: 'analysis-dive-val num',
            text: incText
          })
        );
      }
      if (dive) {
        const attr = dive.factor_attribution || {};
        const factors = FACTOR_LABELS.map(([k, label]) => [label, Number(attr[k] || 0)])
          .filter(([, val]) => Math.abs(val) >= 0.005)
          .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
        if (factors.length) {
          grid.append(
            h('span', { class: 'analysis-dive-label', text: '战力拆解' }),
            h(
              'div',
              { class: 'analysis-factor-list' },
              ...factors.map(([lbl, v]) =>
                h('span', {
                  class: cls('analysis-factor-pill num', v >= 0 ? 'factor-pos' : 'factor-neg'),
                  text: lbl + ' ' + (v >= 0 ? '+' : '') + v.toFixed(2)
                })
              )
            )
          );
        }

        if (Array.isArray(dive.key_rivals) && dive.key_rivals.length) {
          grid.append(
            h('span', { class: 'analysis-dive-label', text: '关键对手' }),
            h(
              'div',
              { class: 'analysis-rivals' },
              ...dive.key_rivals.map((rv) =>
                h(
                  'div',
                  { class: 'analysis-rival-item' },
                  h('span', { text: rv.name + ' (' + rv.country + ')' }),
                  h('span', {
                    class: 'analysis-rival-h2h num',
                    text:
                      rv.h2h_total > 0 ? rv.h2h_wins + '胜 ' + rv.h2h_losses + '负' : '暂无正赛交手'
                  })
                )
              )
            )
          );
        }

        if (
          dive.what_if_clean_race &&
          dive.path_breakdown &&
          (person.totalAdvance != null || (round.round === 'final' && group === 'A'))
        ) {
          const hasAdvance = person.totalAdvance != null;
          const prefix = hasAdvance ? '总晋级 ' : '纯竞速第1 ';
          const curPct = Math.round(
            (hasAdvance ? dive.path_breakdown.p_total_advance : dive.path_breakdown.p_first) * 100
          );
          const cleanPct = Math.round(
            (hasAdvance
              ? dive.what_if_clean_race.p_total_advance
              : dive.what_if_clean_race.p_first) * 100
          );
          const diff = cleanPct - curPct;
          grid.append(
            h('span', { class: 'analysis-dive-label', text: '无意外假设' }),
            h(
              'span',
              { class: 'analysis-dive-val num' },
              prefix + curPct + '% → ' + cleanPct + '% ',
              h('span', {
                class: cls(
                  'analysis-delta',
                  diff > 0 ? 'delta-pos' : diff < 0 ? 'delta-neg' : null
                ),
                text: '(' + (diff >= 0 ? '+' : '') + diff + '%)'
              })
            )
          );
        }
      }

      const histParts = buildHistoryParts(person);
      if (histParts.length) {
        grid.append(
          h('span', { class: 'analysis-dive-label', text: '历史参考' }),
          h('span', { class: 'analysis-dive-val num', text: histParts.join(' · ') })
        );
      }

      if (!grid.childNodes.length) return null;
      box.append(grid);
      return box;
    }
    function renderRoundGroups(groups) {
      clearUI();
      let displayed = 0;
      let changed = 0;
      for (const heat of groups) {
        const head = heatHeads.get(heat.id);
        if (!head) continue;
        const people = Array.isArray(heat.people) ? heat.people : [];
        // Old servers did not label matchup changes; never silently zip a stale field together.
        const blocked =
          (Object.hasOwn(BLOCKED_FORECAST, heat.mode) && heat.mode) ||
          (people.some((person) => !cells.has(heat.id + '/' + person.id)) && 'lineup_changed');
        const metaParts = [];
        if (blocked) {
          metaParts.push(BLOCKED_FORECAST[blocked]);
          changed++;
        } else {
          if (heat.mode === 'replay' || heat.replay) metaParts.push('赛后回算');
          else if (heat.mode === 'pre_race') metaParts.push('赛前生成');
          else if (heat.mode === 'live') metaParts.push('当前分组预测');
          if (heat.lineup_verified === false) metaParts.push('名单未完整核验');
          if (PACE_LABELS[heat.heatPace?.pace_label]) {
            metaParts.push(PACE_LABELS[heat.heatPace.pace_label]);
          }
          if (heat.qualificationRule?.n_adv > 0) {
            metaParts.push('已判进占 ' + heat.qualificationRule.n_adv + ' 席');
          }
          if (!round.qualification && heat.qualificationRule?.code) {
            metaParts.push(heat.qualificationRule.code);
          }
        }
        if (metaParts.length) {
          head.append(
            h('span', {
              class: cls(
                'pill analysis-heat-meta',
                blocked && 'analysis-forecast-blocked',
                blocked === 'lineup_changed' && 'analysis-lineup-changed',
                heat.heatPace?.pace_label && 'pace-' + heat.heatPace.pace_label
              ),
              title: Number.isFinite(Date.parse(heat.recorded_at))
                ? '生成时间：' +
                  new Intl.DateTimeFormat('zh-CN', {
                    timeZone: 'Asia/Shanghai',
                    dateStyle: 'short',
                    timeStyle: 'short'
                  }).format(new Date(heat.recorded_at)) +
                  '（北京时间）'
                : null,
              text: metaParts.join(' · ')
            })
          );
        }
        if (blocked) continue;
        for (const person of people) {
          const cell = cells.get(heat.id + '/' + person.id);
          if (!cell) continue;
          const chips = [];
          function chip(label, value, tone = '') {
            chips.push(
              h('span', {
                class: cls('analysis-chip num', tone),
                text: label + ' ' + value
              })
            );
          }
          const percent = (value) => Math.round(value * 100) + '%';
          const advTier = (p) =>
            p >= 0.7 ? 'is-tier-high' : p >= 0.3 ? 'is-tier-mid' : 'is-tier-low';
          if (round.round === 'final' && cell.group === 'A' && person.medals) {
            person.medals.forEach((p, i) =>
              chip(['金牌', '银牌', '铜牌'][i], percent(p), i === 0 ? 'is-primary' : '')
            );
          } else if (
            round.round === 'final' &&
            cell.group === 'B' &&
            person.expectedPlace != null
          ) {
            if (person.expectedFinalPlace != null)
              chip('预计最终第', person.expectedFinalPlace.toFixed(1), 'is-primary');
            else chip('预计 B 组第', person.expectedPlace.toFixed(1), 'is-primary');
          } else {
            if (publicForecast && person.first != null) chip('小组第一', percent(person.first));
            if (person.totalAdvance != null)
              chip('晋级', percent(person.totalAdvance), advTier(person.totalAdvance));
            else if (person.direct != null)
              chip('按名次晋级', percent(person.direct), advTier(person.direct));
            if (person.expectedPlace != null) chip('预估第', person.expectedPlace.toFixed(1));
          }
          cell.metrics.replaceChildren(...chips);
          cell.metrics.hidden = !chips.length;
          displayed += chips.length;
          const hasForecastData =
            person.first != null ||
            person.direct != null ||
            person.deepDive != null ||
            person.medals != null ||
            person.expectedPlace != null;
          const divePanel = hasForecastData
            ? buildDeepDivePanel(person, person.deepDive, heat, cell.group)
            : null;
          if (divePanel) {
            divePanel.open = openedDives.has(heat.id + '/' + person.id);
            cell.dive.replaceChildren(divePanel);
            cell.dive.hidden = false;
          } else {
            cell.dive.replaceChildren();
            cell.dive.hidden = true;
          }
        }
      }
      message.textContent = '';
      controls.replaceChildren();
      return { displayed, changed };
    }
    async function loadRound() {
      const sequence = ++generation;
      if (!heatHeads.size) return;
      const cacheKey =
        round.round_key + '|' + round.gender + '|' + round.distance_m + '|' + lineupVersion;
      const cached = analysisCache.get(cacheKey);
      if (cached && Date.now() - cached.at < ANALYSIS_CACHE_TTL) {
        showForecast(cached.groups);
        return;
      }
      message.textContent = '正在加载预测…';
      if (!controls.querySelector('form, .analysis-lock-bar')) {
        controls.replaceChildren(message);
      }
      let groups;
      if (publicForecast)
        groups = await requestJSON(
          '/api/forecast?' + new URLSearchParams({ round: round.round_key })
        );
      else {
        const response = await call({
          action: 'round',
          roundKey: round.round_key,
          gender: round.gender,
          distance: round.distance_m
        });
        if (sequence !== generation || !dialog.open) return;
        if ([401, 404].includes(response.status)) {
          rememberAnalysis(false);
          clearUI();
          controls.replaceChildren();
          return;
        }
        if (!response.ok) throw new Error();
        groups = await response.json();
      }
      if (!Array.isArray(groups)) throw new Error();
      if (sequence !== generation || !dialog.open || (publicForecast && !predicting)) return;
      analysisCache.set(cacheKey, { groups, at: Date.now() });
      showForecast(groups);
    }
    function showForecast(groups) {
      const { displayed, changed } = renderRoundGroups(groups);
      if (publicForecast && !displayed && !changed) {
        message.textContent = '本轮暂无预测。';
        controls.append(message);
      }
    }
    function requestForecast() {
      const task = loadRound();
      const sequence = generation;
      task.catch(() => {
        if (sequence !== generation || !dialog.open || (publicForecast && !predicting)) return;
        message.textContent = '预测暂时无法加载';
        controls.replaceChildren(
          message,
          h('button', {
            type: 'button',
            class: 'analysis-btn',
            text: '重试',
            onclick: requestForecast
          })
        );
      });
    }
    function refresh(nextRound, nextHeats, initial = false) {
      round = nextRound;
      lineupVersion = JSON.stringify(
        nextHeats.map((heat) => [
          heat.id,
          heat.participants.map((person) => [person.athlete_id, person.starting_position]).sort()
        ])
      );
      if (!initial) {
        changeOrder(predicting);
        if (predicting || (!publicForecast && analysisUnlocked)) requestForecast();
      }
    }
    refresh(round, initialHeats, true);
    if (publicForecast) {
      const results = h('button', { type: 'button', class: 'analysis-btn', text: '成绩' });
      const forecast = h('button', { type: 'button', class: 'analysis-btn', text: '预测' });
      const toggle = h(
        'div',
        { class: 'competition-view', role: 'group', 'aria-label': '比赛详情视图' },
        results,
        ' ',
        forecast
      );
      toolbar.prepend(toggle);
      function setView(showPrediction, send = false) {
        predicting = showPrediction;
        results.setAttribute('aria-pressed', String(!predicting));
        forecast.setAttribute('aria-pressed', String(predicting));
        results.classList.toggle('is-primary', !predicting);
        forecast.classList.toggle('is-primary', predicting);
        body.classList.toggle('show-forecast', predicting);
        changeOrder(predicting);
        if (predicting) {
          requestForecast();
        } else {
          generation++;
          clearUI();
          controls.replaceChildren();
        }
        if (send) onTab(predicting ? 'forecast' : 'results');
      }
      results.addEventListener('click', () => setView(false, true));
      forecast.addEventListener('click', () => setView(true, true));
      return { refresh, setView, rememberDives: (keys) => (openedDives = keys) };
    }
    function toggleLockBar() {
      if (controls.querySelector('.analysis-lock-bar')) {
        message.textContent = '';
        controls.replaceChildren();
        return;
      }
      const lock = h('button', {
        type: 'button',
        class: 'analysis-btn is-danger',
        text: '锁定预测'
      });
      const cancel = h('button', { type: 'button', class: 'analysis-btn', text: '取消' });
      const bar = h('div', { class: 'analysis-lock-bar' }, lock, cancel, message);
      lock.onclick = async () => {
        lock.disabled = true;
        try {
          if (!(await call({ action: 'logout' })).ok) throw new Error();
          rememberAnalysis(false);
          clearUI();
          controls.replaceChildren();
        } catch {
          message.textContent = '锁定失败，请重试';
          lock.disabled = false;
        }
      };
      cancel.onclick = () => {
        message.textContent = '';
        controls.replaceChildren();
      };
      message.textContent = '';
      controls.replaceChildren(bar);
    }
    function login() {
      if (controls.querySelector('form')) return;
      const input = h('input', {
        type: 'password',
        required: true,
        autocomplete: 'current-password',
        'aria-label': '预测密码',
        placeholder: '输入预测密码'
      });
      const submit = h('button', {
        type: 'submit',
        class: 'analysis-btn is-primary',
        text: '解锁'
      });
      const form = h('form', { class: 'analysis-login' }, input, submit, message);
      message.textContent = '';
      controls.replaceChildren(form);
      input.focus();
      form.onsubmit = async (event) => {
        event.preventDefault();
        submit.disabled = true;
        try {
          const response = await call({ action: 'login', password: input.value });
          if (!response.ok) {
            message.textContent = response.status === 401 ? '密码有误' : '暂时无法解锁';
            input.select();
            return;
          }
          input.value = '';
          rememberAnalysis(true);
          await loadRound();
        } catch {
          message.textContent = '连接失败，请重试';
        } finally {
          submit.disabled = false;
        }
      };
    }
    let taps = 0,
      since = 0;
    trigger.addEventListener('click', () => {
      if (Date.now() - since > 2500) taps = 0;
      if (!taps) since = Date.now();
      if (++taps === 5) {
        taps = 0;
        if (analysisUnlocked) toggleLockBar();
        else login();
      }
    });
    if (analysisUnlocked) requestForecast();
    return { refresh, rememberDives: (keys) => (openedDives = keys) };
  }

  function showCompetition(
    r,
    heats,
    { icon, eventName, roundName, external, phrases, cls, selection, onSelection, onClose }
  ) {
    const cells = new Map();
    const heatHeads = new Map();
    const individual = r.format === 'individual';
    const label = eventName(r) + ' · ' + roundName(r);
    const trigger =
      individual && !publicForecast
        ? h('button', {
            type: 'button',
            text: label,
            style: { all: 'unset', cursor: 'pointer', touchAction: 'manipulation' }
          })
        : null;
    const titleId = 'competition-title';
    const close = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        'aria-label': '关闭比赛详情',
        autofocus: ''
      },
      icon('close')
    );
    const linkFeedback = h('span', { class: 'sr-only', role: 'status' });
    const copy = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        'aria-label': '复制本轮链接',
        title: '复制本轮链接',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(location.href);
            linkFeedback.textContent = '链接已复制';
          } catch (_) {
            const link = h('input', {
              class: 'competition-link',
              readonly: '',
              value: location.href,
              'aria-label': '本轮链接'
            });
            body.prepend(link);
            link.focus();
            link.select();
            link.addEventListener('blur', () => link.remove(), { once: true });
          }
        }
      },
      icon('copy')
    );
    const heatNav = h('div', {
      class: 'competition-heat-nav',
      role: 'group',
      'aria-label': '跳到分组'
    });
    const toolbar = h('div', { class: 'competition-toolbar' }, heatNav);
    const qualification = h('p', { class: 'qual-rule' });
    const list = h('div', { class: 'competition-list' });
    const source = h('div');
    const body = h('div', { class: 'competition-body', tabindex: 0 }, qualification, list, source);
    const dialog = h(
      'dialog',
      { class: 'competition-dialog', 'aria-labelledby': titleId },
      h(
        'header',
        { class: 'competition-head' },
        h('h2', { id: titleId }, trigger || label),
        h('div', { class: 'competition-actions' }, copy, close, linkFeedback)
      ),
      toolbar,
      body
    );
    let chosenHeat = selection?.heat || null;
    let chosenTab = selection?.tab || null;
    let orderedHeats = [];
    let analysis;
    function publish() {
      onSelection?.({ key: r.round_key, heat: chosenHeat, tab: chosenTab });
    }
    function applyHeat(key, scroll, send = false) {
      const chosen = [...list.querySelectorAll('.competition-heat')].find(
        (item) => item.dataset.heat === key
      );
      chosenHeat = key || null;
      for (const button of heatNav.querySelectorAll('button')) {
        const on = button.dataset.heat === key;
        button.setAttribute('aria-pressed', String(on));
        if (on) {
          const left = button.offsetLeft - heatNav.offsetLeft;
          if (
            left < heatNav.scrollLeft ||
            left + button.offsetWidth > heatNav.scrollLeft + heatNav.clientWidth
          )
            heatNav.scrollLeft = Math.max(0, left - 8);
        }
      }
      if (chosen && scroll) {
        list.classList.add('is-heat-anchored');
        body.scrollTop += chosen.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
      }
      if (send) publish();
    }
    function changeOrder(forecast) {
      const top = body.scrollTop;
      for (const people of list.querySelectorAll('.result-people')) {
        const rows = [...people.children];
        const lane = (row) => (Number(row.dataset.lane) > 0 ? Number(row.dataset.lane) : Infinity);
        rows.sort(
          (a, b) =>
            (forecast ? lane(a) - lane(b) : 0) || Number(a.dataset.index) - Number(b.dataset.index)
        );
        for (const row of rows) {
          const rank = row.querySelector('.result-rank[data-lane]');
          if (rank) {
            rank.textContent = forecast ? rank.dataset.lane : rank.dataset.rank;
            rank.title = !forecast && rank.dataset.result === 'rank' ? '名次' : '出发位';
          }
        }
        // Move only when the ordering differs; preserve existing focused descendants otherwise.
        if (rows.some((row, index) => row !== people.children[index])) people.append(...rows);
      }
      body.scrollTop = top;
    }
    function heatLabel(heat, compact = false) {
      return heat.group
        ? heat.group + ' 组' + (compact ? '' : '决赛')
        : heat.heat_number
          ? (compact ? '' : '第 ') + heat.heat_number + ' 组'
          : heat.heat_label || '分组';
    }
    function renderHeats() {
      orderedHeats = [...heats].sort((a, b) => (a.heat_number ?? 0) - (b.heat_number ?? 0));
      cells.clear();
      heatHeads.clear();
      list.replaceChildren();
      source.replaceChildren();
      qualification.replaceChildren(
        ...(r.qualification
          ? [
              h('b', { class: 'num', text: r.qualification.code }),
              document.createTextNode(r.qualification.zh ?? '')
            ]
          : [])
      );
      qualification.hidden = !r.qualification;
      const focusedHeat = document.activeElement?.dataset?.heat;
      heatNav.replaceChildren(
        ...orderedHeats.map((heat) =>
          h(
            'button',
            {
              type: 'button',
              class: 'heat-jump',
              dataset: { heat: heat.id },
              'aria-label': '跳到' + heatLabel(heat),
              onclick: () => applyHeat(heat.id, true, true)
            },
            heatLabel(heat, true)
          )
        )
      );
      heatNav.hidden = orderedHeats.length < 2;
      if (focusedHeat)
        [...heatNav.children]
          .find((button) => button.dataset.heat === focusedHeat)
          ?.focus({ preventScroll: true });
      toolbar.hidden = !((publicForecast && individual) || orderedHeats.length > 1);
      if (!orderedHeats.length)
        list.append(h('p', { class: 'faint', role: 'status', text: '分组与成绩尚不可用' }));
      for (const heat of orderedHeats) {
        const results = heat.evidence === 'official_results';
        const provisional = results && heat.result_status?.toLowerCase() !== 'official';
        const heading = heat.group
          ? heat.group + ' 组决赛'
          : heat.heat_number
            ? '第 ' + heat.heat_number + ' 组'
            : heat.heat_label;
        const people = h('ol', { class: 'result-people' });
        for (const [index, p] of heat.participants.entries()) {
          const result = p.penalty
            ? p.penalty.code +
              (p.penalty.infringement_code ? ' · ' + p.penalty.infringement_code : '') +
              ' 判罚'
            : p.result || '—';
          const metrics = individual ? h('div', { class: 'analysis-metrics', hidden: true }) : null;
          const analysis = individual
            ? h('div', { class: 'analysis-cell tiny faint', hidden: true })
            : null;
          if (analysis)
            cells.set(heat.id + '/' + p.athlete_id, {
              metrics,
              dive: analysis,
              group: heat.group || r.group
            });
          people.append(
            h(
              'li',
              {
                class: cls('result-person', p.country === 'CHN' && 'is-china'),
                dataset: {
                  index,
                  lane: p.starting_position ?? '',
                  person: heat.id + '/' + (p.athlete_id ?? p.country ?? index)
                }
              },
              h('span', {
                class: 'result-rank num',
                text: results ? (p.rank ?? '—') : (p.starting_position ?? '—'),
                title: results ? '名次' : '出发位',
                'data-lane': publicForecast ? String(p.starting_position ?? '—') : null,
                'data-rank': publicForecast
                  ? String((results ? p.rank : p.starting_position) ?? '—')
                  : null,
                'data-result': results ? 'rank' : 'lane'
              }),
              h(
                'div',
                { class: 'result-identity' },
                h(
                  'div',
                  { class: 'result-name-row' },
                  h('b', {}, window.SSTS.navigation.profileName(p, heat.distance_m)),
                  metrics
                ),
                h(
                  'div',
                  { class: 'result-meta-row' },
                  h('span', {
                    class: 'faint tiny',
                    text: p.country + (p.helmet_number != null ? ' · #' + p.helmet_number : '')
                  }),
                  analysis
                ),
                p.members?.length
                  ? h(
                      'span',
                      { class: 'result-members tiny' },
                      phrases(...p.members.map((m) => m.name))
                    )
                  : null
              ),
              results
                ? h(
                    'div',
                    {
                      class: cls(
                        'result-value num',
                        (p.penalty || p.result === 'PEN') && 'penalty-value'
                      )
                    },
                    h('b', { text: result }),
                    p.qualification
                      ? h('small', {
                          text:
                            { Q: '晋级', q: '按成绩晋级', p: '小 q 晋级待定', ADV: '判进' }[
                              p.qualification
                            ] || p.qualification
                        })
                      : null
                  )
                : null
            )
          );
        }
        const heatHead = h(
          'div',
          { class: 'competition-heat-head' },
          h('h3', { text: heading }),
          provisional ? h('span', { class: 'pill', text: '暂定成绩' }) : null
        );
        heatHeads.set(heat.id, heatHead);
        list.append(
          h('section', { class: 'competition-heat', dataset: { heat: heat.id } }, heatHead, people)
        );
      }
      const protocol = heats.find((heat) => heat.result_protocol?.source_url)?.result_protocol;
      if (protocol) {
        const url = new URL(protocol.source_url);
        if (Number.isInteger(protocol.source_page)) url.hash = 'page=' + protocol.source_page;
        source.append(h('p', { class: 'source-line' }, external(url.href, '正式成绩册')));
      } else if (heats[0]?.source_url) {
        source.append(h('p', { class: 'source-line' }, external(heats[0].source_url, '官方来源')));
      }
    }
    function snapshot(round, groups) {
      return JSON.stringify([round.t, round.qualification, groups]);
    }
    let current = snapshot(r, heats);
    const handle = {
      key: r.round_key,
      dialog,
      applyLocation(next) {
        chosenTab = next?.tab || null;
        if (analysis?.setView)
          analysis.setView(
            chosenTab ? chosenTab === 'forecast' : !list.querySelector('.result-value')
          );
        applyHeat(next?.heat, true);
      },
      update(updatedRound, updatedHeats) {
        const version = snapshot(updatedRound, updatedHeats);
        if (version === current) return;
        current = version;
        const top = body.scrollTop;
        const frameTop = body.getBoundingClientRect().top;
        const oldSections = [...list.querySelectorAll('.competition-heat')];
        const anchor = oldSections.find((item) => item.getBoundingClientRect().bottom > frameTop);
        const anchorOffset = anchor?.getBoundingClientRect().top - frameTop;
        const firstGroups = !heats.length;
        const dives = new Set(
          [...list.querySelectorAll('details.analysis-dive[open]')]
            .map((el) => el.closest('.result-person')?.dataset?.person)
            .filter(Boolean)
        );
        r = updatedRound;
        heats = updatedHeats;
        renderHeats();
        analysis?.rememberDives(dives);
        analysis?.refresh(r, heats);
        if (firstGroups && chosenHeat) applyHeat(chosenHeat, true);
        else {
          const newAnchor = [...list.querySelectorAll('.competition-heat')].find(
            (item) => item.dataset.heat === anchor?.dataset.heat
          );
          if (newAnchor && Number.isFinite(anchorOffset) && top > 0) {
            list.classList.add('is-heat-anchored');
            body.scrollTop += newAnchor.getBoundingClientRect().top - frameTop - anchorOffset;
          } else body.scrollTop = top;
          applyHeat(chosenHeat, false);
        }
      }
    };
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      dialog.remove();
      onClose?.(handle);
    });
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const b = dialog.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)
        dialog.close();
    });
    renderHeats();
    document.body.append(dialog);
    dialog.showModal();
    if (individual) {
      analysis = attachAnalysis({
        dialog,
        body,
        toolbar,
        trigger,
        round: r,
        initialHeats: heats,
        cells,
        heatHeads,
        cls,
        changeOrder,
        onTab: (tab) => {
          chosenTab = tab;
          publish();
        }
      });
      if (analysis.setView)
        analysis.setView(
          chosenTab ? chosenTab === 'forecast' : !list.querySelector('.result-value')
        );
    }
    applyHeat(chosenHeat, Boolean(chosenHeat));
    return handle;
  }

  window.SSTS.roundDetail = { showCompetition };
})();
