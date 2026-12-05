(function () {
  'use strict';
  const { h } = window.SSTS.ui;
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

  function attachAnalysis(dialog, body, trigger, round, cells, heatHeads, cls) {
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
      for (const heat of groups) {
        const head = heatHeads.get(heat.id);
        if (head && (heat.replay || heat.heatPace || heat.qualificationRule?.code)) {
          const metaParts = [];
          if (heat.replay) metaParts.push('赛前回算');
          if (PACE_LABELS[heat.heatPace?.pace_label]) {
            metaParts.push(PACE_LABELS[heat.heatPace.pace_label]);
          }
          if (heat.qualificationRule?.n_adv > 0) {
            metaParts.push('已判进占 ' + heat.qualificationRule.n_adv + ' 席');
          }
          if (!round.qualification && heat.qualificationRule?.code) {
            metaParts.push(heat.qualificationRule.code);
          }
          if (metaParts.length) {
            head.append(
              h('span', {
                class: cls(
                  'pill analysis-heat-meta',
                  heat.heatPace?.pace_label && 'pace-' + heat.heatPace.pace_label
                ),
                text: metaParts.join(' · ')
              })
            );
          }
        }
        for (const person of heat.people) {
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
    }
    async function loadRound() {
      const cacheKey = round.round_key + '|' + round.gender + '|' + round.distance_m;
      const cached = analysisCache.get(cacheKey);
      if (cached && Date.now() - cached.at < ANALYSIS_CACHE_TTL) {
        showForecast(cached.groups);
        return;
      }
      message.textContent = '正在加载预测…';
      if (!controls.querySelector('form, .analysis-lock-bar')) {
        controls.replaceChildren(message);
      }
      const response = publicForecast
        ? await fetch('/api/forecast?' + new URLSearchParams({ round: round.round_key }))
        : await call({
            action: 'round',
            roundKey: round.round_key,
            gender: round.gender,
            distance: round.distance_m
          });
      if (!dialog.open || (publicForecast && !predicting)) return;
      if (!publicForecast && [401, 404].includes(response.status)) {
        rememberAnalysis(false);
        clearUI();
        controls.replaceChildren();
        return;
      }
      if (!response.ok) throw new Error();
      const groups = await response.json();
      if (!dialog.open || (publicForecast && !predicting)) return;
      analysisCache.set(cacheKey, { groups, at: Date.now() });
      showForecast(groups);
    }
    function showForecast(groups) {
      renderRoundGroups(groups);
      if (
        publicForecast &&
        !groups.some((group) => group.people.some((person) => person.first != null))
      ) {
        message.textContent = '本轮暂无预测。';
        controls.append(message);
      }
    }
    if (publicForecast) {
      const results = h('button', { type: 'button', class: 'analysis-btn', text: '正式成绩' });
      const forecast = h('button', { type: 'button', class: 'analysis-btn', text: '预测' });
      const toggle = h(
        'div',
        { class: 'analysis-controls', role: 'group', 'aria-label': '比赛详情视图' },
        results,
        ' ',
        forecast
      );
      controls.before(toggle);
      function setView(showPrediction) {
        predicting = showPrediction;
        results.setAttribute('aria-pressed', String(!predicting));
        forecast.setAttribute('aria-pressed', String(predicting));
        results.classList.toggle('is-primary', !predicting);
        forecast.classList.toggle('is-primary', predicting);
        body.classList.toggle('show-forecast', predicting);
        for (const rank of body.querySelectorAll('.result-rank[data-lane]')) {
          rank.textContent = predicting ? rank.dataset.lane : rank.dataset.rank;
          rank.title = predicting ? '出发位' : '名次';
        }
        if (predicting) {
          loadRound().catch(() => {
            if (!predicting) return;
            message.textContent = '预测暂时无法加载';
            controls.replaceChildren(message);
          });
        } else {
          clearUI();
          controls.replaceChildren();
        }
      }
      results.addEventListener('click', () => setView(false));
      forecast.addEventListener('click', () => setView(true));
      setView(!body.querySelector('.result-value'));
      return;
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
    if (analysisUnlocked)
      loadRound().catch(() => {
        message.textContent = '预测暂时无法加载';
        controls.replaceChildren(message);
      });
  }

  function showCompetition(r, heats, { icon, eventName, roundName, external, phrases, cls }) {
    const cells = new Map();
    const heatHeads = new Map();
    const label = eventName(r) + ' · ' + roundName(r);
    const individual = r.format === 'individual';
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
      { type: 'button', class: 'icon-btn', 'aria-label': '关闭比赛详情', autofocus: '' },
      icon('close')
    );
    const body = h(
      'div',
      { class: 'competition-body' },
      r.qualification
        ? h(
            'p',
            { class: 'qual-rule' },
            h('b', { class: 'num', text: r.qualification.code }),
            r.qualification.zh
          )
        : null
    );
    const dialog = h(
      'dialog',
      { class: 'competition-dialog', 'aria-labelledby': titleId },
      h('header', { class: 'competition-head' }, h('h2', { id: titleId }, trigger || label), close),
      body
    );
    for (const heat of [...heats].sort((a, b) => (a.heat_number ?? 0) - (b.heat_number ?? 0))) {
      const results = heat.evidence === 'official_results';
      const provisional = results && heat.result_status?.toLowerCase() !== 'official';
      const heading = heat.group
        ? heat.group + ' 组决赛'
        : heat.heat_number
          ? '第 ' + heat.heat_number + ' 组'
          : heat.heat_label;
      const people = h('ol', { class: 'result-people' });
      for (const p of heat.participants) {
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
            { class: cls('result-person', p.country === 'CHN' && 'is-china') },
            h('span', {
              class: 'result-rank num',
              text: results ? (p.rank ?? '—') : (p.starting_position ?? '—'),
              title: results ? '名次' : '出发位',
              'data-lane': publicForecast && results ? String(p.starting_position ?? '—') : null,
              'data-rank': publicForecast && results ? String(p.rank ?? '—') : null
            }),
            h(
              'div',
              { class: 'result-identity' },
              h('div', { class: 'result-name-row' }, h('b', { text: p.name }), metrics),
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
      body.append(h('section', { class: 'competition-heat' }, heatHead, people));
    }
    if (heats[0]?.source_url)
      body.append(h('p', { class: 'source-line' }, external(heats[0].source_url, '官方来源')));
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const b = dialog.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)
        dialog.close();
    });
    document.body.append(dialog);
    dialog.showModal();
    if (individual) attachAnalysis(dialog, body, trigger, r, cells, heatHeads, cls);
  }

  window.SSTS.roundDetail = { showCompetition };
})();
