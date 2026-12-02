/* UniGuard · Super Admin analytics and documents
 *
 * The Super Admin's own version of Analytics and Reports & Documents: accounts,
 * the changes Super Admins made, change requests and barangay coverage. A
 * switch above both pages chooses between these and the Operations pages
 * (js/screens.js dAnalytics, js/reporting.js), which are not changed.
 *
 * It reads everything in the chosen period itself: the console only keeps the
 * newest 500 log entries and 25 accounts a page, too few to count from.
 * Reading is limited by the database to a Super Admin (migrations 043, 045,
 * 072); the checks here are only defence in depth.
 */
const UG_SAR = (function () {
  const esc = UG_UTIL.esc;
  const X = () => UG_EXPORT;
  const I = (n, s) => UG.icon(n, s || 16);
  const SA = () => UG_SUPERADMIN;
  const app = () => window.UG_APP || {};
  const S = () => app().S || {};
  const render = () => { if (app().render) app().render(); };
  const toast = (m, t) => { if (app().toast) app().toast(m, t); };
  const A = (act, data) => ' data-act="' + act + '"' + Object.keys(data || {}).map((k) => ' data-' + k + '="' + esc(String(data[k])) + '"').join('');
  const DAY = 86400000;
  const PAGE = 1000, MAX_PAGES = 20;            /* log rows read at most: 20,000 */
  const ACCOUNT_PAGE = 25, MAX_ACCOUNT_PAGES = 80;

  const isSuper = (st) => !!(st && st.session && st.session.role === 'lgu_ldrrmc' && st.session.superAdmin);

  /* ------------------------------------------------------------ state */
  const addDays = (iso, n) => X().isoDate(Date.parse(iso + 'T12:00:00+08:00') + n * DAY);
  const daysIn = (from, to) => Math.round((Date.parse(to + 'T12:00:00+08:00') - Date.parse(from + 'T12:00:00+08:00')) / DAY) + 1;
  const fresh = () => {
    const to = X().todayIso();
    return { scope: { admin: 'super' }, preset: '30', from: addDays(to, -29), to: to,
      tab: 'accounts', doc: 'summary', data: null, loading: false, error: '', request: 0 };
  };
  let s = null;
  const st = () => (s = s || fresh());
  function reset() { const n = s ? s.request + 1 : 0; s = fresh(); s.request = n; }

  /* the Operations half shows Operations only. The Super Admin half starts on
     the Super Admin's own and can switch; that choice is kept */
  const scope = (route) => SA().sideFor(route) === 'ops' ? 'ops' : st().scope.admin;

  /* ------------------------------------------------------------ reading */
  /* every row of a query, page by page; `cut` when the limit was reached */
  async function readAll(make) {
    const rows = [];
    for (let i = 0; i < MAX_PAGES; i++) {
      const r = await make().range(i * PAGE, (i + 1) * PAGE - 1);
      if (r.error) throw r.error;
      rows.push.apply(rows, r.data || []);
      if ((r.data || []).length < PAGE) return { rows: rows, cut: false };
    }
    return { rows: rows, cut: true };
  }
  async function readAccounts() {
    const rows = [];
    let first = null;
    for (let p = 1; p <= MAX_ACCOUNT_PAGES; p++) {
      const page = await Repo.adminAccountDirectory({ query: '', role: 'all', status: 'all', page: p });
      first = first || page;
      rows.push.apply(rows, (page && page.rows) || []);
      if (!page || !(page.rows || []).length || p * ACCOUNT_PAGE >= page.matched) break;
    }
    /* an account created between two pages would show up on both */
    const seen = new Set();
    const list = rows.filter((u) => !seen.has(u.id) && seen.add(u.id));
    return { rows: list, cut: !!first && list.length < first.total };
  }
  async function load() {
    if (!isSuper(S())) return;
    const me = st(), owner = S().session, request = ++me.request;
    const from = me.from, to = me.to;
    const prevFrom = addDays(from, -daysIn(from, to));
    const c = Repo.client();
    if (!c) {   /* preview without a server */
      me.data = shape({ from: from, to: to, prevFrom: prevFrom, accounts: { rows: UG.DATA.users || [] }, audit: { rows: UG.DATA.audit || [] },
        requests: { rows: UG.DATA.changeRequests || [] }, barangays: (S().barangays || []).map((b) => b.name), at: new Date() });
      me.loading = false; me.error = ''; render();
      return;
    }
    me.loading = true; me.error = ''; render();
    const start = prevFrom + 'T00:00:00+08:00', end = addDays(to, 1) + 'T00:00:00+08:00';
    try {
      const got = await Promise.all([
        readAccounts(),
        readAll(() => c.from('audit_log_with_actor').select('*').gte('created_at', start).lt('created_at', end)
          .order('created_at', { ascending: false }).order('id')),
        readAll(() => c.from('change_requests').select('*').order('created_at', { ascending: false }).order('id')),
        (S().barangays && S().barangays.length) ? S().barangays : Repo.listBarangays()
      ]);
      if (s !== me || me.request !== request || S().session !== owner) return;
      me.data = shape({ from: from, to: to, prevFrom: prevFrom, accounts: got[0], audit: got[1], requests: got[2],
        barangays: (got[3] || []).map((b) => b.name), at: new Date() });
      me.loading = false;
    } catch (e) {
      if (s !== me || me.request !== request || S().session !== owner) return;
      console.warn('[UniGuard] Super Admin analytics', e);
      me.loading = false;
      me.error = 'The figures could not be loaded. Check your connection, then press Refresh.';
      /* never show one period's figures under another period's dates */
      if (me.data && (me.data.from !== from || me.data.to !== to)) me.data = null;
    }
    render();
  }

  /* opening the page: the figures are read only when they are shown, so the
     Operations tab is never redrawn (which would close a menu or a field) */
  function enter(route) {
    if (!isSuper(S())) return;
    remember(route);
    if (scope(route) === 'super') return load();
  }
  /* the side is kept with the page in the browser's history, so Back returns
     to the same side even after visiting the other one */
  function remember(route) {
    try {
      if (S().route === route && location.hash === '#' + route) history.replaceState({ sar: scope(route), side: SA().sideFor(route) }, '', location.href);
    } catch (e) { }
  }
  function choose(v, side) { SA().setSide(side); if (side !== 'ops') st().scope.admin = v; }
  /* before the controller's own popstate listener (js/app.js), which redraws */
  window.addEventListener('popstate', (ev) => {
    const h = ev.state;
    if (h && (h.sar === 'super' || h.sar === 'ops') && (h.side === 'admin' || h.side === 'ops') && isSuper(S())) choose(h.sar, h.side);
  });

  /* ------------------------------------------------------------ figures */
  const tally = (rows, f) => {
    const m = new Map();
    rows.forEach((r) => { const k = f(r); if (k) m.set(k, (m.get(k) || 0) + 1); });
    return Array.from(m).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  };
  const ACCOUNT_ACTION = { 'user.invited': 'Accounts invited', 'user.role_changed': 'Roles changed', 'user.barangay_changed': 'Barangay assignments changed',
    'user.account_updated': 'Account details updated', 'user.disabled': 'Accounts disabled', 'user.enabled': 'Accounts enabled', 'user.removed': 'Accounts removed',
    'user.invitation_resent': 'Setup emails sent again', 'user.invitation_retry_failed': 'Setup emails that failed' };
  const REQUEST_TABLE = { emergency_hotlines: 'Hotline', evacuation_centers: 'Shelter', advisories: 'Advisory', road_status: 'Road status', preparedness_guides: 'Guide' };
  const REQUEST_STATUS = { pending: 'Waiting', approved: 'Approved', rejected: 'Rejected' };
  const requestWhat = (r) => X().titleCase(r.action || 'change') + ' ' + (REQUEST_TABLE[r.target_table] || r.target_table || 'record').toLowerCase();
  const requestName = (r) => { const p = r.proposed_data || {}, q = r.current_data || {};
    return p.agency_name || p.name || p.title || p.road_name || q.agency_name || q.name || q.title || q.road_name || ''; };
  const day = (v) => X().isoDate(v);

  function shape(raw) {
    const d = { from: raw.from, to: raw.to, prevFrom: raw.prevFrom, at: raw.at, days: daysIn(raw.from, raw.to) };
    const prevTo = addDays(raw.from, -1);
    const within = (v, a, b) => { const k = day(v); return !!k && k >= a && k <= b; };
    const cur = (v) => within(v, raw.from, raw.to), old = (v) => within(v, raw.prevFrom, prevTo);
    const A0 = SA();

    /* accounts: as they are now; created in the period for "new" */
    d.accounts = raw.accounts.rows;
    d.byRole = A0.ROLES.map((r) => ({ key: r.role, label: r.label, total: 0, disabled: 0 }));
    d.accounts.forEach((u) => { const r = d.byRole.find((x) => x.key === A0.roleKey(u)); if (r) { r.total++; if (u.disabled) r.disabled++; } });
    d.disabled = d.accounts.filter((u) => u.disabled).length;
    d.newAccounts = d.accounts.filter((u) => cur(u.created_at));
    d.newBefore = d.accounts.filter((u) => old(u.created_at)).length;
    d.invites = ['accepted', 'pending', 'failed'].map((k) => [k, d.accounts.filter((u) => u.invitation_status === k).length]);

    /* what Super Admins did */
    const log = raw.audit.rows;
    d.actions = log.filter((a) => a.actor_role === 'super_admin' && cur(a.created_at));
    d.actionsBefore = log.filter((a) => a.actor_role === 'super_admin' && old(a.created_at)).length;
    d.perDay = tally(d.actions, (a) => day(a.created_at));
    d.byRecord = tally(d.actions, (a) => A0.entityLabel(a.entity));
    d.byKind = tally(d.actions, (a) => A0.actionLabel(a.action));
    d.byAdmin = tally(d.actions, (a) => A0.actorName(a));
    d.accountLog = log.filter((a) => /^user\./.test(a.action || '') && cur(a.created_at));
    d.accountKinds = tally(d.accountLog, (a) => ACCOUNT_ACTION[a.action] || 'Other account changes');

    /* change requests: waiting ones whatever their date, the rest by period */
    d.waiting = raw.requests.rows.filter((r) => r.status === 'pending');
    d.requests = raw.requests.rows.filter((r) => cur(r.created_at));
    d.decided = raw.requests.rows.filter((r) => r.status !== 'pending' && r.decided_at && cur(r.decided_at));
    const hours = d.decided.map((r) => (Date.parse(r.decided_at) - Date.parse(r.created_at)) / 36e5).filter((h) => h >= 0);
    d.avgDecision = hours.length ? hours.reduce((p, q) => p + q, 0) / hours.length : null;
    d.requestKinds = tally(d.requests, requestWhat);
    d.requestBrgy = tally(d.requests, (r) => r.requester_barangay || 'No barangay');

    /* active officials per barangay */
    d.coverage = raw.barangays.slice().sort((a, b) => a.localeCompare(b)).map((name) => ({ name: name,
      officials: d.accounts.filter((u) => u.role === 'barangay_official' && !u.disabled && u.barangay === name).length,
      residents: d.accounts.filter((u) => u.role === 'citizen' && !u.disabled && u.barangay === name).length }));
    d.uncovered = d.coverage.filter((b) => !b.officials);

    d.notes = [];
    if (raw.accounts.cut) d.notes.push('Not every account could be read, so account figures are incomplete.');
    if (raw.audit.cut) d.notes.push('This period has more than ' + (PAGE * MAX_PAGES).toLocaleString('en-PH') + ' log entries; the oldest are not counted. Choose a shorter period.');
    if (raw.requests.cut) d.notes.push('The oldest change requests are not counted.');
    return d;
  }
  const num = (n) => Number(n || 0).toLocaleString('en-PH');
  const plural = (n, one, many) => num(n) + ' ' + (n === 1 ? one : many || one + 's');
  const pct = (n, d) => d ? Math.round(n / d * 100) : 0;
  const versus = (n, before, days) => {
    const diff = n - before;
    return (diff ? num(Math.abs(diff)) + (diff > 0 ? ' more' : ' fewer') + ' than' : 'Same as') + ' the ' + (days === 1 ? 'day' : days + ' days') + ' before';
  };
  const duration = (h) => h == null ? '' : h < 1 ? Math.max(1, Math.round(h * 60)) + ' min' : h < 48 ? h.toFixed(1) + ' hours' : (h / 24).toFixed(1) + ' days';

  /* ------------------------------------------------------------ the switch */
  /* drawn by the console frame (js/barangay.js) as tabs under the top bar;
     nothing for other roles and other pages */
  function tabs(appSt) {
    const route = appSt && appSt.route;
    if (!isSuper(appSt) || (route !== 'analytics' && route !== 'reporting')) return '';
    const value = scope(route);
    /* Operations: nothing to choose, only the marker its page styles look for */
    if (SA().sideFor(route) === 'ops') return '<div class="sar-scope is-ops is-only" hidden></div>' + phoneHead(route, value);
    return '<div class="sar-scope' + (value === 'ops' ? ' is-ops' : '') + '" role="group" aria-label="Which ' + (route === 'analytics' ? 'analytics' : 'documents') + ' to view">' +
      [['super', 'Super Admin'], ['ops', 'Operations']].map((o) =>
        '<button type="button" data-t="' + o[1] + '" class="' + (value === o[0] ? 'is-on' : '') + '"' + A('sar-scope', { v: o[0], route: route }) + ' aria-pressed="' + (value === o[0]) + '">' + o[1] + '</button>').join('') + '</div>' + phoneHead(route, value);
  }
  /* phones: the two pages of this side. The bottom bar and the menu keep the
     sides apart (js/barangay.js), so each is always reached by its own name. */
  function phoneHead(route, value) {
    const ops = value === 'ops';
    return '<nav class="sar-ph sar-ph-n' + (ops ? ' is-ops' : '') + '" aria-label="' + (ops ? 'Operations' : 'Super Admin') + ' reports">' + [['analytics', 'Analytics'], ['reporting', 'Documents']].map((o) =>
      '<button type="button" class="' + (route === o[0] ? 'is-on' : '') + '"' + A('sar-go', { v: value, route: o[0] }) + (route === o[0] ? ' aria-current="page"' : '') + '>' + o[1] + '</button>').join('') + '</nav>';
  }
  /* which side a page shows: 'super', 'ops', or '' when it is not one of these */
  const showing = (appSt) => isSuper(appSt) && (appSt.route === 'analytics' || appSt.route === 'reporting') ? scope(appSt.route) : '';
  /* the page for this route: the Super Admin's, or Operations as it was */
  function page(route, appSt, operations) {
    if (!isSuper(appSt)) return operations();
    const value = scope(route);
    /* no wrapper: the pages' own styles expect to sit directly in .bg-page */
    return value === 'ops' ? operations() : route === 'analytics' ? analytics() : documents();
  }

  /* ------------------------------------------------------------ shared parts */
  /* the top bar and the tabs already name the page: the heading is for screen readers */
  const head = (title) => '<h2 class="sar-sr">' + esc(title) + '</h2>';
  const refreshIcon = '<svg class="ug-i" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';
  const refreshBtn = () => '<button type="button" class="an-ghost sar-refresh' + (st().loading ? ' is-busy' : '') + '"' + A('sar-refresh') + ' aria-label="Refresh">' + refreshIcon + '<span>Refresh</span></button>';
  const exportBtns = (doc) => '<div class="sar-exp">' + [['pdf', 'PDF', 'doc'], ['xlsx', 'Excel', 'layers'], ['csv', 'CSV', 'download']].map((f) =>
    '<button type="button" class="' + (f[0] === 'pdf' ? 'an-solid' : 'an-ghost') + '"' + A('sar-export', { doc: doc, fmt: f[0] }) + (current() ? '' : ' disabled') + '>' + I(f[2], 14) + f[1] + '</button>').join('') + '</div>';
  function rangeCard(extra) {
    const me = st(), today = X().todayIso();
    return '<section class="an-card an-pad an-range sar-range"><div class="an-range-h"><div><h3>Show data for</h3>' +
        '<p class="an-sum">' + esc(X().periodLabel(me.from, me.to)) + ' · ' + plural(daysIn(me.from, me.to), 'day') + '</p></div><div>' + refreshBtn() + '</div></div>' +
      '<div class="an-range-r"><div class="an-seg" role="radiogroup" aria-label="Quick ranges">' + [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']].map((r) =>
          '<button type="button" role="radio" aria-checked="' + (me.preset === r[0]) + '" class="' + (me.preset === r[0] ? 'is-on' : '') + '"' + A('sar-range', { v: r[0] }) + '>' + r[1] + '</button>').join('') + '</div>' +
        '<div class="an-dates' + (me.preset === 'custom' ? ' is-on' : '') + '" role="group" aria-label="Custom range">' +
          '<label><span>From</span><input type="date" data-sar-date="from" value="' + me.from + '" max="' + me.to + '" aria-label="From date"></label>' +
          '<i aria-hidden="true">' + I('chevron', 13) + '</i>' +
          '<label><span>To</span><input type="date" data-sar-date="to" value="' + me.to + '" min="' + me.from + '" max="' + today + '" aria-label="To date"></label>' +
        '</div></div>' + (extra || '') + '</section>';
  }
  function notices() {
    const me = st();
    return (me.error ? '<p class="sar-note is-bad" role="alert">' + esc(me.error) + '</p>' : '') +
      ((me.data && me.data.notes) || []).map((n) => '<p class="sar-note">' + esc(n) + '</p>').join('');
  }
  /* nothing to show yet: loading, or the reason is in the notice */
  const blank = () => st().error ? '' : '<section class="an-card an-pad"><p class="an-muted" role="status">Loading the figures…</p></section>';
  const current = () => { const me = st(); return me.data && me.data.from === me.from && me.data.to === me.to ? me.data : null; };
  const card = (title, sub, inner) => '<section class="an-card"><header class="an-ch"><div><h3>' + esc(title) + '</h3>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div></header>' + inner + '</section>';
  const bars = (rows, empty, total) => {
    const max = Math.max.apply(null, [1].concat(rows.map((r) => r[1])));
    return '<div class="an-pad an-list">' + (rows.length ? rows.map((r) => '<div class="an-row"><div><span>' + esc(r[0]) + '</span><b>' + num(r[1]) + (total ? ' · ' + pct(r[1], total) + '%' : '') + (r[2] ? ' <em>' + esc(r[2]) + '</em>' : '') + '</b></div>' +
      '<div class="an-bar"><i style="width:' + (r[1] ? Math.max(3, Math.round(r[1] / max * 100)) : 0) + '%"></i></div></div>').join('') : '<p class="an-muted">' + esc(empty) + '</p>') + '</div>';
  };
  const top = (rows, n) => rows.length <= n ? rows : rows.slice(0, n).concat([['Other', rows.slice(n).reduce((p, r) => p + r[1], 0)]]);

  /* actions per day; longer periods are grouped so a bar stays readable */
  function dayChart(d) {
    const step = Math.max(1, Math.ceil(d.days / 45));
    const count = new Map(d.perDay), cols = [];
    for (let i = 0; i < d.days; i += step) {
      const a = addDays(d.from, i), b = addDays(d.from, Math.min(i + step, d.days) - 1);
      let n = 0;
      for (let k = i; k < Math.min(i + step, d.days); k++) n += count.get(addDays(d.from, k)) || 0;
      cols.push({ label: a === b ? X().formatDate(a) : X().formatDate(a) + ' to ' + X().formatDate(b), n: n, a: a });
    }
    const max = Math.max.apply(null, [1].concat(cols.map((c) => c.n)));
    const short = (iso) => X().formatDate(iso).replace(/,? \d{4}$/, '');
    return '<div class="an-pad sar-chart"><div class="sar-plot" role="img" aria-label="' + esc(plural(d.actions.length, 'Super Admin action') + ' in this period; at most ' + num(max) + (step === 1 ? ' in a day' : ' in ' + step + ' days')) + '">' +
        '<span class="sar-y" aria-hidden="true"><i>' + num(max) + '</i><i>0</i></span><div class="sar-bars">' + cols.map((c, i) =>
          '<span class="sar-col' + (i > cols.length * .7 ? ' is-end' : i < cols.length * .3 ? ' is-start' : '') + '" data-tip="' + esc(c.label + ': ' + plural(c.n, 'action')) + '"><i style="height:' + (c.n ? Math.max(2, c.n / max * 100) : 0) + '%"></i></span>').join('') + '</div></div>' +
      '<div class="sar-x" aria-hidden="true"><span>' + esc(short(d.from)) + '</span><span>' + esc(short(d.to)) + '</span></div></div>';
  }

  /* ============================================================ analytics */
  function analytics() {
    const me = st(), d = current();
    const kpi = (label, value, note, icon, dot, act) => '<div class="an-kpi' + (act ? ' is-link' : '') + '"' + (act ? ' role="button" tabindex="0"' + act : '') + '>' +
      '<div class="an-kpi-t"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div><span class="an-kpi-ico">' + I(icon, 20) + '</span>' +
      '<div class="an-kpi-f"><i' + (dot ? ' class="is-' + dot + '"' : '') + '></i>' + esc(note) + '</div></div>';
    let body = blank();
    if (d) {
      const TABS = [['accounts', 'Accounts', 'users', plural(d.accounts.length, 'account')], ['actions', 'Actions', 'activity', plural(d.actions.length, 'action')],
        ['requests', 'Requests', 'inbox', num(d.waiting.length) + ' waiting'], ['coverage', 'Barangays', 'pin', num(d.coverage.length - d.uncovered.length) + ' of ' + num(d.coverage.length) + ' covered']];
      const tab = TABS.some((t) => t[0] === me.tab) ? me.tab : 'accounts';
      const inner = tab === 'actions' ? '<div class="an-two">' +
            card('What was changed', 'Super Admin actions by type of record', bars(top(d.byRecord, 8), 'No Super Admin actions in this period.', d.actions.length)) +
            card('Kinds of action', 'Super Admin actions in this period', bars(top(d.byKind, 8), 'No Super Admin actions in this period.', d.actions.length)) +
          '</div><div class="an-two">' +
            card('By Super Admin', 'Who made the changes', bars(top(d.byAdmin, 8), 'No Super Admin actions in this period.', d.actions.length)) +
            card('Account changes', 'Made by any account', bars(d.accountKinds, 'No account changes in this period.')) + '</div>'
        : tab === 'requests' ? '<div class="an-two">' +
            card('Requests sent in this period', plural(d.requests.length, 'request'), bars(['pending', 'approved', 'rejected'].map((k) => [REQUEST_STATUS[k], d.requests.filter((r) => r.status === k).length]), '')) +
            card('How fast requests are decided', 'Decisions made in this period', '<div class="an-split"><div><span>Average time to decide</span><b>' + (d.avgDecision == null ? '<em>None decided yet</em>' : esc(duration(d.avgDecision))) + '</b><small>' + plural(d.decided.length, 'decision') + '</small></div>' +
              '<div><span>Waiting now</span><b>' + num(d.waiting.length) + '</b><small>' + (d.waiting.length ? 'Oldest: ' + esc(X().formatDate(d.waiting.reduce((p, r) => r.created_at < p ? r.created_at : p, d.waiting[0].created_at))) : 'Nothing to review') + '</small></div></div>' +
              (d.waiting.length ? '<div class="an-pad"><button type="button" class="an-ghost"' + A('nav', { route: 'hotlines' }) + '>Review requests</button></div>' : '')) +
          '</div><div class="an-two">' +
            card('What was asked for', 'Requests sent in this period', bars(top(d.requestKinds, 8), 'No requests in this period.', d.requests.length)) +
            card('Where requests come from', 'By barangay', bars(top(d.requestBrgy, 8), 'No requests in this period.', d.requests.length)) + '</div>'
        : tab === 'coverage' ? '<div class="an-two">' +
            card('Barangays without an official', 'No active official account', '<div class="an-pad">' + (d.uncovered.length ? '<div class="sar-chips">' + d.uncovered.map((b) => '<span>' + esc(b.name) + '</span>').join('') + '</div>'
              : '<p class="an-muted">' + (d.coverage.length ? 'Every barangay has an official.' : 'The barangay list is not loaded.') + '</p>') + '</div>') +
            card('Residents by barangay', 'Active resident accounts', bars(top(d.coverage.filter((b) => b.residents).map((b) => [b.name, b.residents]).sort((a, b) => b[1] - a[1]), 10), 'No resident accounts have a barangay yet.')) + '</div>'
        : '<div class="an-two">' +
            card('Accounts by role', plural(d.accounts.length, 'account') + ', as of now', bars(d.byRole.map((r) => [r.label, r.total, r.disabled ? '(' + num(r.disabled) + ' disabled)' : '']), '', d.accounts.length)) +
            card('New accounts by role', plural(d.newAccounts.length, 'account') + ' created in this period', bars(SA().ROLES.map((r) => [r.label, d.newAccounts.filter((u) => SA().roleKey(u) === r.role).length]), '', d.newAccounts.length)) +
          '</div>' + card('Staff invitations', 'Invited accounts, as of now', '<div class="an-pad"><div class="an-tiles an-tiles--3">' + d.invites.map((r) =>
            '<div><span>' + { accepted: 'Accepted', pending: 'Not set up yet', failed: 'Email failed' }[r[0]] + '</span><b>' + num(r[1]) + '</b></div>').join('') + '</div></div>');
      body = '<div class="an-kpis">' +
          kpi('Accounts', num(d.accounts.length), d.disabled ? plural(d.disabled, 'account') + ' disabled' : 'None disabled', 'users', d.disabled ? 'warn' : 'ok', A('sa-open', { view: 'accounts' })) +
          kpi('New accounts', num(d.newAccounts.length), versus(d.newAccounts.length, d.newBefore, d.days), 'plus', '', '') +
          kpi('Super Admin actions', num(d.actions.length), versus(d.actions.length, d.actionsBefore, d.days), 'activity', '', A('sa-open', { view: 'activity' })) +
          kpi('Requests waiting', num(d.waiting.length), d.waiting.length ? 'Waiting for your decision' : 'Nothing to review', 'inbox', d.waiting.length ? 'warn' : 'ok', A('nav', { route: 'hotlines' })) +
        '</div>' + card('Super Admin actions', d.days > 45 ? 'Grouped every ' + Math.ceil(d.days / 45) + ' days' : 'Per day', dayChart(d)) +
        '<div class="an-tabs" role="tablist" aria-label="Super Admin analytics">' + TABS.map((t) =>
          '<button type="button" role="tab" aria-selected="' + (tab === t[0]) + '" class="' + (tab === t[0] ? 'is-on' : '') + '"' + A('sar-tab', { v: t[0] }) + '>' + I(t[2], 18) + '<span><b>' + t[1] + '</b><small>' + esc(t[3]) + '</small></span></button>').join('') + '</div>' + inner;
    }
    return '<div class="ug-col an sar" style="gap:24px"' + (me.loading ? ' aria-busy="true"' : '') + '>' +
      head('Super Admin Analytics') +
      rangeCard(exportBtns('summary')) + notices() + body + '</div>';
  }

  /* ============================================================ documents */
  const DOCS = [
    ['summary', 'Super Admin Summary', 'Key figures in one report', 'layers'],
    ['actions', 'Super Admin Actions', 'What Super Admins changed, newest first', 'activity'],
    ['changes', 'Account Changes', 'Invites, role changes and removals', 'clock'],
    ['accounts', 'Account Register', 'Every account, its role, barangay and status', 'users'],
    ['requests', 'Change Requests', 'What was asked for and what was decided', 'inbox'],
    ['coverage', 'Barangay Coverage', 'Officials and residents in each barangay', 'pin']
  ];
  const col = (label, type, width) => ({ label: label, type: type, width: width });
  function build(key) {
    const d = current();
    if (!d) return null;
    const A0 = SA();
    const role = (r) => A0.ROLE_TEXT[r || ''] || r || 'System';
    const logCols = [col('When', 'datetime', 17), col('Who', 'text', 22), col('Role', 'status', 16), col('Record', 'text', 18), col('What changed', 'longtext', 56)];
    const logRow = (a) => [a.created_at || null, A0.actorName(a), role(a.actor_role), A0.entityLabel(a.entity), A0.describe(a)];
    const two = (name, head1, rows) => ({ name: name, columns: [col(head1, 'text', 60), col('Count', 'int', 16)], rows: rows.map((r) => [r[0], r[1]]) });
    const ROLE_NOTE = 'A person\'s role is the one the account has now, not the one it had at the time.';
    const now = 'As of ' + X().formatDateTime(d.at, true);
    const def = DOCS.find((x) => x[0] === key) || DOCS[0];
    const out = { key: def[0], title: def[1], sub: def[2], period: X().periodLabel(d.from, d.to), dated: true, personal: true, notes: d.notes.slice() };
    if (def[0] === 'actions') { out.tables = [{ name: 'Super Admin actions', columns: logCols, rows: d.actions.map(logRow) }]; out.notes.push(ROLE_NOTE); }
    else if (def[0] === 'changes') { out.tables = [{ name: 'Account changes', columns: logCols, rows: d.accountLog.map(logRow) }]; out.notes.push(ROLE_NOTE); }
    else if (def[0] === 'accounts') {
      out.dated = false; out.period = now;
      out.tables = [{ name: 'Accounts', columns: [col('Name', 'text', 26), col('Email', 'text', 32), col('Role', 'status', 20), col('Barangay', 'text', 18), col('Status', 'status', 11), col('Invitation', 'status', 13), col('Created', 'date', 14)],
        rows: d.accounts.map((u) => [u.full_name || '(no name)', u.email || '', A0.roleLabel(A0.roleKey(u)), u.barangay || '', u.disabled ? 'Disabled' : 'Active', u.invitation_status ? X().titleCase(u.invitation_status) : '', u.created_at || null]) }];
    } else if (def[0] === 'requests') {
      out.tables = [{ name: 'Change requests', columns: [col('Sent', 'datetime', 17), col('Requested by', 'text', 22), col('Barangay', 'text', 16), col('Request', 'text', 18), col('Record', 'text', 24), col('Reason', 'longtext', 30), col('Status', 'status', 12), col('Decided', 'datetime', 17)],
        rows: d.requests.map((r) => [r.created_at || null, r.requester_name || '', r.requester_barangay || '', requestWhat(r), requestName(r), r.reason || '', REQUEST_STATUS[r.status] || r.status || '', r.decided_at || null]) }];
    } else if (def[0] === 'coverage') {
      out.dated = false; out.period = now; out.personal = false;
      out.tables = [{ name: 'Barangay coverage', columns: [col('Barangay', 'text', 34), col('Active officials', 'int', 18), col('Active residents', 'int', 18), col('Coverage', 'status', 22)],
        rows: d.coverage.map((b) => [b.name, b.officials, b.residents, b.officials ? 'Has an official' : 'No official']) }];
    } else {
      out.kpis = [['Accounts', d.accounts.length], ['Disabled accounts', d.disabled], ['New accounts', d.newAccounts.length], ['Super Admin actions', d.actions.length],
        ['Account changes', d.accountLog.length], ['Requests sent', d.requests.length], ['Requests waiting', d.waiting.length], ['Barangays without an official', d.uncovered.length]];
      out.tables = [
        { name: 'Accounts by role', columns: [col('Role', 'text', 40), col('Total', 'int', 14), col('Disabled', 'int', 14), col('New in period', 'int', 16)],
          rows: d.byRole.map((r) => [r.label, r.total, r.disabled, d.newAccounts.filter((u) => A0.roleKey(u) === r.key).length]) },
        two('Super Admin actions by record', 'Record', d.byRecord), two('Super Admin actions by kind', 'Kind', d.byKind), two('Super Admin actions by person', 'Super Admin', d.byAdmin),
        two('Account changes', 'Change', d.accountKinds), two('Change requests by status', 'Status', ['pending', 'approved', 'rejected'].map((k) => [REQUEST_STATUS[k], d.requests.filter((r) => r.status === k).length])),
        { name: 'Barangays without an official', columns: [col('Barangay', 'text', 60)], rows: d.uncovered.map((b) => [b.name]) }];
      out.notes.push('Account, waiting-request and barangay figures are ' + now.charAt(0).toLowerCase() + now.slice(1) + '. The rest cover the reporting period.', ROLE_NOTE);
    }
    out.count = out.tables.length === 1 ? out.tables[0].rows.length : null;
    return out;
  }
  function exportDoc(key, fmt) {
    X().validateScope({ superAdmin: true });
    const doc = build(key);
    if (!doc) throw new Error('The figures are still loading. Try again in a moment.');
    if (doc.count === 0) throw new Error('There is nothing to export for this period.');
    const meta = X().buildMetadata({ title: doc.title, kind: doc.title + ' Report', module: 'Super Admin · Reports & Documents', scope: 'Super Admin',
      from: doc.dated ? st().from : '', to: doc.dated ? st().to : '', period: doc.period, filters: [], count: doc.count, countLabel: 'Records listed', personalData: doc.personal, notices: doc.notes });
    const filename = X().buildFilename({ type: doc.title, from: doc.dated ? st().from : '', to: doc.dated ? st().to : '', ext: fmt });
    if (fmt === 'csv') {
      if (doc.count != null) return X().saveCsv(filename, doc.tables[0].columns, doc.tables[0].rows);
      const rows = doc.kpis.map((k) => ['Key figures', k[0], '', k[1]]);
      doc.tables.forEach((t) => t.rows.forEach((r) => t.columns.length === 1 ? rows.push([t.name, r[0], '', null])
        : t.columns.slice(1).forEach((c, i) => rows.push([t.name, r[0], c.label, r[i + 1]]))));
      return X().saveCsv(filename, [col('Section', 'text'), col('Item', 'text'), col('Measure', 'text'), col('Value', 'int')], rows);
    }
    if (fmt === 'xlsx') return UG_XLSX.report({ meta: meta, filename: filename, keyFigures: (doc.kpis || []).map((k) => [k[0], k[1], 'int']),
      sheets: doc.tables.map((t) => ({ name: t.name.slice(0, 31), title: t.name, columns: t.columns, rows: t.rows })) });
    return UG_PDF.formal({ meta: meta, landscape: doc.count != null, filename: filename, subtitle: doc.sub + '.',
      blocks: (doc.kpis ? [{ type: 'kpis', name: 'Key figures', items: doc.kpis.map((k) => ({ label: k[0], value: num(k[1]), sub: '' })) }] : [])
        .concat(doc.tables.map((t) => ({ type: 'table', name: t.name, columns: t.columns, rows: t.rows, emptyText: 'Nothing to report for this period.', fontSize: doc.count != null ? 7.5 : undefined }))) });
  }
  function preview(t) {
    const CAP = 8;
    const cell = (c, i) => '<td' + (X().isNumericType(t.columns[i].type) ? ' class="rp-n"' : '') + ' data-l="' + esc(t.columns[i].label) + '">' + esc(X().formatCell(c, t.columns[i].type)) + '</td>';
    return '<section class="rl-card rp-tbl"><div class="rl-ch"><h2>' + I('doc', 15) + esc(t.name) + '</h2><div class="rl-ch-r"><span class="rl-count">' + plural(t.rows.length, 'row') + '</span></div></div>' +
      (t.rows.length ? '<div class="rl-tablewrap"><table class="rl-table"><thead><tr>' + t.columns.map((c) => '<th' + (X().isNumericType(c.type) ? ' class="rp-n"' : '') + '>' + esc(c.label) + '</th>').join('') + '</tr></thead><tbody>' +
        t.rows.slice(0, CAP).map((r) => '<tr>' + r.map(cell).join('') + '</tr>').join('') + '</tbody></table></div>' +
        (t.rows.length > CAP ? '<p class="rp-more">+ ' + num(t.rows.length - CAP) + ' more in the exported document</p>' : '')
        : '<p class="rp-empty">Nothing to report for this period.</p>') + '</section>';
  }
  function documents() {
    const me = st(), doc = build(me.doc);
    return '<div class="ug-col an rp sar" style="gap:20px"' + (me.loading ? ' aria-busy="true"' : '') + '>' +
      head('Super Admin Documents') +
      '<div class="sar-docs" role="radiogroup" aria-label="Document">' + DOCS.map((x) =>
        '<button type="button" role="radio" aria-checked="' + (me.doc === x[0]) + '" class="' + (me.doc === x[0] ? 'is-on' : '') + '"' + A('sar-doc', { v: x[0] }) + '><span class="sar-doc-i">' + I(x[3], 18) + '</span><span><b>' + esc(x[1]) + '</b><small>' + esc(x[2]) + '</small></span></button>').join('') + '</div>' +
      rangeCard() + notices() +
      (doc ? '<section class="an-card sar-sheet"><header class="an-ch"><div><h3>' + esc(doc.title) + '</h3><p>' + esc(doc.period) + (doc.dated ? '' : ' (the dates above do not apply)') + '</p></div>' + exportBtns(me.doc) + '</header>' +
          (doc.kpis ? '<div class="sar-kv">' + doc.kpis.map((k) => '<div><span>' + esc(k[0]) + '</span><b>' + num(k[1]) + '</b></div>').join('') + '</div>' : '') + '</section>' +
          doc.tables.map(preview).join('') : blank()) + '</div>';
  }

  /* ============================================================ actions */
  function setRange(from, to, preset) { Object.assign(st(), { from: from, to: to, preset: preset }); return load(); }
  const actions = {
    'sar-scope': (d) => {
      if (!isSuper(S()) || SA().sideFor(d.route) === 'ops') return;
      st().scope.admin = d.v === 'ops' ? 'ops' : 'super';
      remember(d.route);
      render();
      const body = document.querySelector('.bg-body'); if (body) body.scrollTop = 0;
      if (d.v !== 'ops' && !current() && !st().loading) load();
    },
    /* one side's page, by name: the half of the sidebar follows it */
    'sar-go': (d) => {
      if (!isSuper(S()) || (d.route !== 'analytics' && d.route !== 'reporting')) return;
      const v = d.v === 'ops' ? 'ops' : 'super';
      choose(v, v === 'ops' ? 'ops' : 'admin');
      app().actions.nav({ route: d.route });
      const body = document.querySelector('.bg-body'); if (body) body.scrollTop = 0;
    },
    'sar-range': (d) => { const n = Number(d.v) || 30, to = X().todayIso(); return setRange(addDays(to, 1 - n), to, String(n)); },
    'sar-refresh': () => { if (!st().loading) return load(); },
    'sar-tab': (d) => { st().tab = d.v; render(); },
    'sar-doc': (d) => { st().doc = d.v; render(); },
    'sar-export': (d) => {
      const fmt = d.fmt === 'xlsx' || d.fmt === 'csv' ? d.fmt : 'pdf';
      const def = DOCS.find((x) => x[0] === d.doc) || DOCS[0];
      return X().run('sar-export', () => exportDoc(def[0], fmt), { label: def[1] + ' ' + { pdf: 'PDF', xlsx: 'Excel workbook', csv: 'CSV' }[fmt] });
    }
  };
  document.addEventListener('change', (ev) => {
    const el = ev.target && ev.target.closest && ev.target.closest('[data-sar-date]');
    if (!el || !isSuper(S())) return;
    const me = st(), v = el.value, today = X().todayIso();
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(v) && v <= today;
    const from = el.dataset.sarDate === 'from' ? v : me.from, to = el.dataset.sarDate === 'to' ? v : me.to;
    if (!ok || from > to) { toast('Choose a start date on or before the end date.', 'warning'); render(); return; }
    if (daysIn(from, to) > 366) { toast('Choose a period of one year or less.', 'warning'); render(); return; }
    setRange(from, to, 'custom');
  });

  return { page, tabs, showing, enter, load, reset, actions, build, exportDoc, state: st };
})();
window.UG_SAR = UG_SAR;
