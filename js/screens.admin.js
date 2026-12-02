/* UniGuard · administration screens
 * User management and the audit log for the command console, plus the responder
 * assignment control used on the incident detail screen. Same visual language as
 * the rest of the console: ug-card, ug-table, ug-btn, ug-badge.
 */
const UG_ADMIN = (function () {
  const esc = UG_UTIL.esc;
  const I = UG.icon;
  const U = UG;
  const T = (k) => (typeof UG_I18N !== 'undefined' ? UG_I18N.t(k) : k);
  const ROUTES = ['users', 'audit', 'response-team', 'dispatch-units'];

  const handles = (route) => ROUTES.indexOf(route) !== -1;

  const ROLE_LABEL = {
    citizen: 'Citizen',
    barangay_official: 'Barangay Official',
    lgu_ldrrmc: 'LDRRMO Staff',
    /* not a database role: an lgu_ldrrmc account with is_super_admin = true */
    super_admin: 'Super Admin',
    dispatch_team: 'Dispatch Team'
  };
  /* The role shown for an account: LGU accounts split into two tiers. */
  const roleOf = (u) => (u && u.role === 'lgu_ldrrmc' && u.is_super_admin === true) ? 'super_admin' : ((u && u.role) || 'citizen');
  const isSuper = (st) => !!(st.session && st.session.role === 'lgu_ldrrmc' && st.session.superAdmin);
  const superOnly = (title) => '<div class="ug-col" style="gap:16px">' + head(title, 'Restricted to the Super Admin.') +
    statePanel('empty', 'Super Admin only', 'Accounts, roles and the activity log are managed by the Super Admin. Ask them if you need a change made.') + '</div>';

  /* after: optional markup placed right after the title (e.g. an info button) */
  function head(title, sub, actions, after) {
    return '<div class="ug-rowf ug-between ug-wrap ug-phead" style="gap:14px;align-items:flex-end">' +
      '<div><h2 style="font-size:20px"' + (after ? ' class="ug-phead-t"' : '') + '>' + esc(title) + (after || '') + '</h2>' +
      '<p class="ug-dim" style="font-size:12px;margin-top:4px">' + esc(sub) + '</p></div>' +
      '<div class="ug-rowf ug-gap8" style="gap:8px">' + (actions || '') + '</div></div>';
  }

  function statePanel(kind, title, sub, action) {
    if (kind === 'loading') {
      return '<div class="ug-card"><div class="ug-card-b ug-col" style="gap:10px">' +
        '<div class="ug-skel" style="height:14px;width:38%"></div>' +
        '<div class="ug-skel" style="height:14px;width:72%"></div>' +
        '<div class="ug-skel" style="height:14px;width:56%"></div>' +
        '<div class="ug-skel" style="height:14px;width:64%"></div></div></div>';
    }
    if (kind === 'error') {
      return '<div class="ug-card"><div class="ug-card-b ug-rowf ug-gap10" style="gap:10px;align-items:flex-start">' +
        '<span style="color:var(--ug-emergency);display:flex">' + I('alert', 18) + '</span>' +
        '<div><div style="font-size:13px;font-weight:700;color:var(--ug-emergency)">' + esc(title) + '</div>' +
        '<div class="ug-note" style="margin-top:4px">' + esc(sub) + '</div>' +
        (action || '') + '</div></div></div>';
    }
    return '<div class="ug-card"><div class="ug-empty"><span class="e-ico">' + I('inbox', 20) + '</span>' +
      '<div style="font-size:13px;font-weight:600;color:var(--ug-ink-2)">' + esc(title) + '</div>' +
      '<div style="font-size:11px">' + esc(sub) + '</div></div></div>';
  }

  /* --------------------------------------------------------------- users */
  function users(st) {
    if (!isSuper(st)) return superOnly(T('admin.usersTitle'));
    if (st.loading) return '<div class="ug-col" style="gap:16px">' + head(T('admin.usersTitle'), T('admin.usersSub')) + statePanel('loading') + '</div>';
    if (st.error) return '<div class="ug-col" style="gap:16px">' + head(T('admin.usersTitle'), T('admin.usersSub')) +
      statePanel('error', 'Could not load accounts', st.error,
        '<button class="ug-btn ug-btn--sm" data-act="admin-load" style="margin-top:10px">Try Again</button>') + '</div>';

    const allUsers = UG.DATA.users || [];
    const users = filterUsers(st);
    const barangays = (st.barangays || []).map((b) => ({ id: b.id, name: b.name }));

    const rows = users.map((u) => {
      const cur = roleOf(u);
      /* audit F-07: dispatch_team needs a unit and unit role, which this inline
         select cannot supply; it is shown (read-only) only for current members.
         Move someone into a unit from the Super Admin account editor. */
      const roleOpts = ['citizen', 'barangay_official', 'lgu_ldrrmc', 'super_admin', 'dispatch_team']
        .filter((r) => r !== 'dispatch_team' || cur === 'dispatch_team').map((r) =>
        '<option value="' + r + '"' + (cur === r ? ' selected' : '') + (r === 'dispatch_team' ? ' disabled' : '') + '>' + esc(ROLE_LABEL[r] || r) + '</option>').join('');
      const brgyOpts = '<option value="">Not set</option>' + barangays.map((b) =>
        '<option value="' + esc(b.id) + '"' + (u.barangay_id === b.id ? ' selected' : '') + '>' + esc(b.name) + '</option>').join('');
      return '<tr data-user="' + esc(u.id) + '">' +
        '<td><div style="font-weight:600">' + esc(u.full_name || '(no name)') + '</div>' +
          '<div class="ug-dimmer" style="font-size:11px">' + esc(u.email || '') + (u.unit_role ? ' · ' + u.unit_role : '') + '</div></td>' +
        '<td><select class="ug-sel-inline" data-act="admin-role" data-id="' + esc(u.id) + '" aria-label="Role">' + roleOpts + '</select></td>' +
        '<td><select class="ug-sel-inline" data-act="admin-barangay" data-id="' + esc(u.id) + '" aria-label="Barangay">' + brgyOpts + '</select></td>' +
        '<td>' + (u.disabled ? U.badge('closed', 'Disabled') : U.badge('open', 'Active')) + '</td>' +
        '<td><div class="ug-mono" style="font-size:11px;color:var(--ug-ink-3)">' + esc(UG_UTIL.relTime(u.created_at)) + '</div></td>' +
        '<td class="t-right"><button class="ug-btn ug-btn--sm' + (u.disabled ? '' : ' ug-btn--ghost') + '" data-act="admin-disable" data-id="' + esc(u.id) + '" data-next="' + (u.disabled ? 'false' : 'true') + '">' +
          (u.disabled ? 'Enable' : 'Disable') + '</button></td>' +
        '</tr>';
    }).join('');

    const table = users.length
      ? '<div class="ug-card" style="overflow:hidden"><table class="ug-table">' +
        '<thead><tr><th>Account</th><th>Role</th><th>Barangay</th><th>Status</th><th>Created</th><th class="t-right">Action</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>'
      : statePanel('empty', 'No accounts yet', 'Accounts appear here as residents register and officials are created.');

    return '<div class="ug-col" style="gap:16px">' +
      head(T('admin.usersTitle'), T('admin.usersSub'),
        '<button class="ug-btn ug-btn--ghost ug-btn--sm" data-act="admin-export-users">' + I('download', 15) + 'Export PDF</button>' +
        '<button class="ug-btn ug-btn--signal ug-btn--sm" data-act="admin-create">' + I('plus', 15) + 'Create Official</button>') +
      '<div class="ug-card ug-card--flat"><div class="ug-card-b ug-rowf ug-gap8" style="gap:8px;align-items:flex-end">' +
        '<div class="ug-field" style="margin:0;flex:1;min-width:240px"><label class="ug-lab">Search accounts</label>' +
          '<input class="ug-in" data-field="userSearch" value="' + esc(st.userSearch || '') + '" placeholder="Name, email, role or barangay"></div>' +
        (st.userSearch ? '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="user-clear-search">Clear</button>' : '') +
        '<span class="ug-dimmer" style="font-size:11px;margin-left:auto">' + users.length + ' of ' + allUsers.length + ' accounts</span>' +
      '</div></div>' +
      table +
      '<div class="ug-card ug-card--flat"><div class="ug-card-b ug-rowf ug-gap10" style="gap:10px;align-items:flex-start">' +
        '<span style="color:var(--ug-signal);display:flex">' + I('info', 17) + '</span>' +
        '<div class="ug-note">Four roles: <b>Super Admin</b> (accounts, roles, activity log), <b>LDRRMO Staff</b> (daily operations), <b>Barangay Official</b> (their own barangay) and <b>Dispatch Team</b> (responders, tied to one unit). Creating or promoting an account runs through a server function that checks the caller is the Super Admin and writes an activity log entry. It is the only way a role other than citizen can be assigned.</div>' +
      '</div></div>' +
    '</div>';
  }

  /* ------------------------------------------------------- activity log */
  /* Module H: "who changed what". Rows come from audit_log, which only the
     database writes (triggers and security definer functions). */
  const ENTITY_LABEL = {
    profiles: 'Accounts', reports: 'Incidents', advisories: 'Advisories', evacuation_centers: 'Evacuation centers',
    road_status: 'Road status', road_work_posts: 'Road works', emergency_hotlines: 'Hotlines',
    preparedness_guides: 'Guides', faqs: 'FAQs', sos_log: 'SOS', report_dispatches: 'Dispatches',
    dispatch_units: 'Dispatch units', dispatch_equipment: 'Equipment', damage_assessments: 'Damage assessments',
    situation_reports: 'Situation reports'
  };
  const entityLabel = (e) => ENTITY_LABEL[e] || (e ? String(e).replace(/_/g, ' ') : 'System');
  const actorOf = (a) => a.actor_name || (a.actor_id ? String(a.actor_id).slice(0, 8) : 'System');
  const shortText = (v) => {
    if (v === null || v === undefined || v === '') return '(empty)';
    const t = (typeof v === 'object') ? JSON.stringify(v) : String(v);
    return t.length > 60 ? t.slice(0, 57) + '…' : t;
  };

  /* One readable line for "what changed" instead of raw JSON. */
  /* full = true (used by the activity-log export) keeps every value and key
     untruncated; the on-screen table stays one short line. */
  function describe(a, full) {
    const m = a.meta || {};
    const short = full ? (v) => (v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v))) : shortText;
    try {
      if (m.changed && typeof m.changed === 'object') {
        return Object.keys(m.changed).map((k) => k.replace(/_/g, ' ') + ': ' + short(m.changed[k].from) + ' → ' + short(m.changed[k].to)).join('; ');
      }
      if (m.from !== undefined && m.to !== undefined) return short(m.from) + ' → ' + short(m.to);
      const row = m.after || m.before;
      if (row && typeof row === 'object') {
        const name = row.title || row.name || row.road_name || row.agency_name || row.question || row.barangay || row.code || '';
        return (m.after ? 'Created' : 'Deleted') + (name ? ': ' + short(name) : '');
      }
      const keys = Object.keys(m);
      if (!keys.length) return '';
      return (full ? keys : keys.slice(0, 5)).map((k) => k.replace(/_/g, ' ') + ': ' + short(m[k])).join('; ');
    } catch (e) { return ''; }
  }

  /* user search box: filter by name, email, role or barangay. Shared with the
     account export so the PDF lists exactly the accounts on screen. */
  function filterUsers(st) {
    const allUsers = UG.DATA.users || [];
    const uq = (st.userSearch || '').trim().toLowerCase();
    return uq
      ? allUsers.filter((u) => (u.full_name || '').toLowerCase().indexOf(uq) >= 0 ||
                                (u.email || '').toLowerCase().indexOf(uq) >= 0 ||
                                (u.role || '').toLowerCase().indexOf(uq) >= 0 ||
                                (u.barangay || '').toLowerCase().indexOf(uq) >= 0 ||
                                (u.unit_role || '').toLowerCase().indexOf(uq) >= 0)
      : allUsers;
  }

  function filterAudit(st) {
    const q = String(st.auditQ || '').trim().toLowerCase();
    const from = st.auditFrom ? new Date(st.auditFrom + 'T00:00:00').getTime() : null;
    const to = st.auditTo ? new Date(st.auditTo + 'T23:59:59').getTime() : null;
    return (UG.DATA.audit || []).filter((a) => {
      if (st.auditEntity && st.auditEntity !== 'All' && (a.entity || '') !== st.auditEntity) return false;
      if (st.auditActor && st.auditActor !== 'All' && actorOf(a) !== st.auditActor) return false;
      if (st.auditRole && st.auditRole !== 'All') {
        const r = (a.actor_role === 'super_admin' ? 'super_admin' : (a.actor_role || ''));
        if (r !== st.auditRole) {
          /* "lgu_ldrrmc" filter should also include super_admin (super_admin is
             a tier of lgu_ldrrmc, but in this view we surface them distinctly) */
          if (!(st.auditRole === 'lgu_ldrrmc' && r === 'lgu_ldrrmc')) return false;
        }
      }
      if (st.auditAction && st.auditAction !== 'All') {
        /* action type bucketing: group similar actions (create / edit / delete / status / role / etc) */
        const bucket = actionBucket(a.action || '');
        if (bucket !== st.auditAction) return false;
      }
      if (st.auditBarangay && st.auditBarangay !== 'All') {
        if ((a.actor_barangay || '') !== st.auditBarangay) return false;
      }
      const t = a.created_at ? new Date(a.created_at).getTime() : null;
      if (from !== null && t !== null && t < from) return false;
      if (to !== null && t !== null && t > to) return false;
      if (q && (actorOf(a) + ' ' + (a.action || '') + ' ' + entityLabel(a.entity) + ' ' + describe(a)).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
  }

  /* action type bucket: groups similar actions (e.g. reports.update, advisories.update → "edit") */
  function actionBucket(action) {
    if (!action) return 'other';
    const a = action.toLowerCase();
    if (/\.create|\.insert|invited|received|published|fanned_out|member_invited/.test(a)) return 'create';
    if (/\.update|\.edit|role_changed|barangay_changed|status_changed/.test(a)) return 'edit';
    if (/\.delete|\.deleted/.test(a)) return 'delete';
    if (/verified|lgu-?verify|verify/.test(a)) return 'verify';
    if (/dispatch|advance|resolved|rejected|disabled|enabled|deactivated/.test(a)) return 'status';
    return 'other';
  }

  /* readable label for the actor's role */
  const ROLE_LABEL_AUDIT = {
    citizen: 'Citizen',
    barangay_official: 'Barangay Official',
    lgu_ldrrmc: 'LDRRMO Staff',
    super_admin: 'Super Admin',
    dispatch_team: 'Dispatch Team',
    '': 'System'
  };
  const roleLabelAudit = (r) => ROLE_LABEL_AUDIT[r] || (r ? r.replace(/_/g, ' ') : 'System');

  /* readable label for the action bucket */
  const ACTION_LABEL_AUDIT = {
    create: 'Create', edit: 'Edit / Update', delete: 'Delete',
    verify: 'Verify', status: 'Status / Dispatch', other: 'Other'
  };

  function audit(st) {
    const TITLE = T('title.audit'), SUB = T('admin.auditSub');
    if (!isSuper(st)) return superOnly(TITLE);
    if (st.loading) return '<div class="ug-col" style="gap:16px">' + head(TITLE, SUB) + statePanel('loading') + '</div>';
    if (st.error) return '<div class="ug-col" style="gap:16px">' + head(TITLE, SUB) +
      statePanel('error', T('admin.auditCouldNotLoad'), st.error,
        '<button class="ug-btn ug-btn--sm" data-act="admin-load" style="margin-top:10px">' + esc(T('action.tryAgain')) + '</button>') + '</div>';

    const all = UG.DATA.audit || [];
    const filtered = filterAudit(st);
    const page = st.auditPage || 1;
    const pageSize = st.auditPageSize || 25;
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const curPage = Math.min(page, totalPages);
    const rows = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);
    const uniq = (list) => list.filter((v, i) => v && list.indexOf(v) === i).sort();
    const entities = uniq(all.map((a) => a.entity || ''));
    const actors = uniq(all.map(actorOf));
    const brgys = uniq(all.map((a) => a.actor_barangay || ''));
    const opt = (v, label, cur) => '<option value="' + esc(v) + '"' + (cur === v ? ' selected' : '') + '>' + esc(label) + '</option>';
    const fld = (label, inner, style) => '<div class="ug-field" style="margin:0;' + (style || '') + '"><label class="ug-lab">' + label + '</label>' + inner + '</div>';

    const filters = '<div class="ug-card"><div class="ug-card-b ug-col" style="gap:12px">' +
      '<div class="ug-rowf ug-gap12 ug-wrap" style="gap:12px;align-items:flex-end">' +
        fld(T('action.search'), '<input class="ug-in" data-field="auditQ" value="' + esc(st.auditQ || '') + '" placeholder="' + esc(T('label.search')) + '">', 'flex:1;min-width:200px') +
        fld(T('admin.auditRecordType'), '<select class="ug-sel" data-field="auditEntity">' + opt('All', T('admin.auditAllRecords'), st.auditEntity || 'All') +
          entities.map((e) => opt(e, entityLabel(e), st.auditEntity)).join('') + '</select>', 'min-width:170px') +
        fld(T('admin.auditActionType'), '<select class="ug-sel" data-field="auditAction">' + opt('All', T('admin.auditAllActions'), st.auditAction || 'All') +
          Object.keys(ACTION_LABEL_AUDIT).map((k) => opt(k, ACTION_LABEL_AUDIT[k], st.auditAction)).join('') + '</select>', 'min-width:140px') +
        fld(T('admin.auditChangedBy'), '<select class="ug-sel" data-field="auditActor">' + opt('All', T('admin.auditEveryone'), st.auditActor || 'All') +
          actors.map((n) => opt(n, n, st.auditActor)).join('') + '</select>', 'min-width:170px') +
      '</div>' +
      '<div class="ug-rowf ug-gap12 ug-wrap" style="gap:12px;align-items:flex-end">' +
        fld(T('admin.auditRole'), '<select class="ug-sel" data-field="auditRole">' + opt('All', T('admin.auditAllRoles'), st.auditRole || 'All') +
          opt('super_admin', T('admin.roleSuperAdmin'), st.auditRole) +
          opt('lgu_ldrrmc', T('admin.roleLgu'), st.auditRole) +
          opt('barangay_official', T('admin.roleBarangay'), st.auditRole) +
          opt('dispatch_team', T('admin.roleDispatch'), st.auditRole) +
          opt('citizen', T('admin.roleCitizen'), st.auditRole) +
          opt('system', 'System', st.auditRole) +
          '</select>', 'min-width:170px') +
        fld(T('admin.auditBarangay'), '<select class="ug-sel" data-field="auditBarangay">' + opt('All', T('admin.auditAllBarangays'), st.auditBarangay || 'All') +
          brgys.map((b) => opt(b, b, st.auditBarangay)).join('') + '</select>', 'min-width:170px') +
        fld(T('admin.from'), '<input class="ug-in" type="date" data-field="auditFrom" value="' + esc(st.auditFrom || '') + '">') +
        fld(T('admin.to'), '<input class="ug-in" type="date" data-field="auditTo" value="' + esc(st.auditTo || '') + '">') +
        '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="audit-clear">' + esc(T('action.clear')) + '</button>' +
      '</div></div>';

    const body = rows.map((a) => '<tr data-act="open-audit" data-id="' + esc(a.id) + '" style="cursor:pointer" title="' + esc(T('admin.auditOpenRecord')) + '">' +
      '<td class="t-num" style="white-space:nowrap">' + esc(UG_UTIL.absTime(a.created_at) || UG_UTIL.relTime(a.created_at)) + '</td>' +
      '<td><div style="font-weight:600">' + esc(actorOf(a)) + '</div>' +
        '<div class="ug-dimmer" style="font-size:11px">' + esc(roleLabelAudit(a.actor_role === 'super_admin' ? 'super_admin' : a.actor_role)) + (a.actor_barangay ? ' · ' + esc(a.actor_barangay) : '') + '</div></td>' +
      '<td>' + esc(entityLabel(a.entity)) + '</td>' +
      '<td><span class="ug-badge ug-badge--id">' + esc(a.action) + '</span></td>' +
      '<td style="font-size:12px;max-width:420px">' + esc(describe(a) || '—') + '</td>' +
      '</tr>').join('');

    /* pagination row */
    const pagination = totalPages > 1
      ? '<div class="ug-card ug-card--flat"><div class="ug-card-b ug-rowf ug-between" style="gap:10px;font-size:12px;align-items:center">' +
          '<span class="ug-dim">Page ' + curPage + ' of ' + totalPages + ' · ' + filtered.length + ' entries match the filters</span>' +
          '<div class="ug-rowf ug-gap6" style="gap:6px">' +
            '<button class="ug-btn ug-btn--sm ug-btn--ghost"' + (curPage <= 1 ? ' disabled' : '') + ' data-act="audit-page" data-p="' + Math.max(1, curPage - 1) + '">Prev</button>' +
            '<button class="ug-btn ug-btn--sm ug-btn--ghost"' + (curPage >= totalPages ? ' disabled' : '') + ' data-act="audit-page" data-p="' + Math.min(totalPages, curPage + 1) + '">Next</button>' +
          '</div></div></div>'
      : (filtered.length ? '<div class="ug-card ug-card--flat"><div class="ug-card-b ug-rowf ug-between" style="gap:10px;font-size:12px;align-items:center">' +
          '<span class="ug-dim">' + filtered.length + ' entries match the filters</span>' +
          '<span class="ug-dimmer" style="font-size:11px">All on one page</span></div></div>' : '');

    const table = rows.length
      ? '<div class="ug-card" style="overflow:hidden"><table class="ug-table">' +
        '<thead><tr><th>' + esc(T('admin.auditWhen')) + '</th><th>' + esc(T('admin.auditWho')) + ' · ' + esc(T('admin.auditRole')) + ' · ' + esc(T('admin.auditBarangay')) + '</th><th>' + esc(T('admin.auditModule')) + '</th><th>' + esc(T('admin.auditAction')) + '</th><th>' + esc(T('admin.auditWhatChanged')) + '</th></tr></thead>' +
        '<tbody>' + body + '</tbody></table></div>'
      : (all.length
          ? statePanel('empty', T('admin.auditNoMatch'), T('admin.auditNoMatchHint'))
          : statePanel('empty', T('admin.auditNothingRecorded'), T('admin.auditNothingRecordedHint')));

    return '<div class="ug-col" style="gap:16px">' +
      head(TITLE, SUB,
        '<span class="ug-chip">' + filtered.length + ' / ' + all.length + ' ' + esc(T('admin.auditEntriesOf')) + '</span>' +
        '<button class="ug-btn ug-btn--ghost ug-btn--sm" data-act="admin-load">' + I('wave', 15) + esc(T('action.refresh')) + '</button>' +
        '<button class="ug-btn ug-btn--ghost ug-btn--sm" data-act="admin-export-audit">' + I('download', 15) + esc(T('action.exportPdf')) + '</button>') +
      filters + table + pagination +
      '<div class="ug-card ug-card--flat"><div class="ug-card-b ug-note">' + T('admin.auditFooter') + '</div></div>' +
      '</div>';
  }

  /* ------------------------------------------------- responder assignment */
  const responderAvailable = (r) => r.active !== false && (r.status || 'available') === 'available';
  function assignmentPanel(st, incident) {
    const me = st.session || {};
    const barangayId = incident.brgy_id || (me.role === 'barangay_official' ? me.barangay_id : null);
    const responders = (UG.DATA.responders || []).filter((r) => responderAvailable(r) &&
      ((barangayId && r.barangay_id === barangayId) || (me.role === 'lgu_ldrrmc' && !r.barangay_id)));
    if (!responders.length) {
      return '<div class="ug-rowf ug-between" style="gap:10px;font-size:12px">' +
        '<span class="ug-dim">Responder roster</span>' +
        '<button class="ug-btn ug-btn--sm" data-act="load-responders">' + I('users', 14) + 'Load roster</button></div>';
    }
    const key = 'incident-' + (incident.uuid || incident.id);
    const current = st.responderPicks?.get(key);
    const opts = responders.map((r) => '<option value="' + esc(r.id) + '"' + (r.id === current ? ' selected' : '') +
      '>' + esc(r.name + (r.unit ? ' · ' + r.unit : '')) + '</option>').join('');
    return '<div class="ug-field" style="margin-bottom:10px"><label class="ug-lab">Assign a responder unit</label>' +
      '<div class="ug-rowf" style="gap:8px" data-responder-picker="' + esc(key) + '">' +
        '<select class="ug-sel-inline" style="flex:1;max-width:none" data-field="assignResponder" aria-label="Responder">' +
          '<option value="">Select a unit</option>' + opts + '</select>' +
        '<button class="ug-btn ug-btn--sm ug-btn--signal" data-act="assign-responder" data-id="' + esc(incident.uuid || incident.id) + '">Assign</button>' +
      '</div></div>';
  }

  /* ---------------------------------------------------------- barangay Response Team
   * The barangay_official's Response Team console: incoming dispatches,
   * roster (responders + status), equipment (barangay-owned) and a
   * read-only dispatch directory. Reuses the UG_ADMIN data shape and the
   * existing responder + dispatch helpers in Repo.
   *
   * Oct 24 2026 additions:
   *   B1 — each dispatch row now has an inline roster picker using the
   *        existing assign-responder action (only this barangay's
   *        available responders). The trigger sync_responder_duty still
   *        sets On duty on assignment and back to Available on close
   *        (release_on_close).
   *   A1 — a "Can't respond" button on each open dispatch.
   *   A2 — a status chip + a "Need help" button on each open dispatch.
   *   B4 — a "Beyond our capacity" button on each open dispatch.
   *   D2 — shelter patrol list (LGU/official sees the toggle; the PNP
   *        console reads it).
   */
  function responseTeam(st) {
    const me = st.session || {};
    const isLgu = me.role === 'lgu_ldrrmc';
    const myBrgyId = me.barangay_id;
    const brgyName = me.barangay || 'your barangay';

    /* dispatches — Barangay Response Team rows for the caller's barangay
       (LGU sees every barangay) */
    const disp = (UG.DATA.dispatches ? Object.values(UG.DATA.dispatches).flat() : [])
      .filter((d) => d.team === 'Barangay Response Team');

    const responders = (UG.DATA.responders || [])
      .filter((r) => r.active !== false && (isLgu || (myBrgyId && r.barangay_id === myBrgyId)));

    /* B1: available responders for this barangay, for the inline picker.
       Only 'available' responders can be assigned; the sync_responder_duty
       trigger sets them On duty on assignment. */
    const availResponders = responders.filter(responderAvailable);

    const dispatchRow = (d) => {
      const open = d.dispatch_status && !['done','declined'].includes(d.dispatch_status);
      const statusBadge = U.badge(
        d.dispatch_status === 'declined' ? 'closed'
          : d.dispatch_status === 'on_hold' ? 'warning'
          : d.dispatch_status === 'done' ? 'prepared'
          : 'open',
        d.dispatch_status || (d.done_at ? 'done' : 'sent')
      );
      /* B1: the inline assign-responder picker */
      const key = 'dispatch-' + d.id;
      const current = st.responderPicks?.get(key);
      const opts = ['<option value="">Assign a responder…</option>']
        .concat(availResponders.map((r) => '<option value="' + esc(r.id) + '"' + (r.id === current ? ' selected' : '') + '>' + esc(r.name || '') + '</option>'))
        .join('');
      const roster = open && d.report_id && !st.responderRosterError && availResponders.length
        ? '<div class="ug-rowf" style="gap:6px;margin-top:6px" data-responder-picker="' + esc(key) + '">' +
            '<select class="ug-sel-inline" style="flex:1;max-width:none" data-field="assignResponder" aria-label="Assign a responder">' + opts + '</select>' +
            '<button class="ug-btn ug-btn--sm ug-btn--signal" data-act="assign-responder" data-id="' + esc(d.report_id || '') + '">Assign</button>' +
          '</div>'
        : open ? '<p class="ug-help">' + (st.responderRosterError ? 'Responder roster unavailable.' : !d.report_id
          ? 'This dispatch has no linked incident.' : responders.length ? 'No responders available.' : 'Add a responder to the roster to assign this dispatch.') + '</p>' : '';
      /* A1 / A2 / B4 actions */
      const canAct = open && (me.role === 'barangay_official' || isLgu);
      const actions = canAct
        ? '<div class="ug-rowf ug-gap6" style="gap:6px;margin-top:6px;flex-wrap:wrap">' +
            '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="dispatch-decline" data-id="' + esc(d.id) + '" data-report-id="' + esc(d.report_id || '') + '">Can\'t respond</button>' +
            '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="dispatch-help-new" data-id="' + esc(d.id) + '" data-report-id="' + esc(d.report_id || '') + '">Need help</button>' +
            '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="dispatch-beyond-capacity" data-id="' + esc(d.id) + '" data-report-id="' + esc(d.report_id || '') + '">Beyond capacity</button>' +
          '</div>'
        : '';
      return '<tr>' +
        '<td class="t-num">' + esc(UG_UTIL.absTime(d.dispatched_at) || '') + '</td>' +
        '<td>' + esc(d.team) + '</td>' +
        '<td class="ug-dimmer" style="font-size:11px">' + esc(d.instructions || '') + '</td>' +
        '<td>' + esc(d.dispatched_by_name || '') + '</td>' +
        '<td>' + statusBadge + '</td>' +
        '<td style="min-width:240px">' + roster + actions + '</td>' +
      '</tr>';
    };

    const responderRow = (r) => '<tr>' +
      '<td><div style="font-weight:600">' + esc(r.name || '') + '</div>' +
        '<div class="ug-dimmer" style="font-size:11px">' + esc(r.unit || '') + '</div></td>' +
      '<td>' + esc(r.contact || '') + '</td>' +
      '<td>' + esc(r.status || 'available') + '</td>' +
      '<td class="t-right">' + (r.status === 'on_duty' ? '' : '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="admin-responders-toggle" data-id="' + esc(r.id) + '" data-next="' + (r.status === 'off_duty' ? 'available' : 'off_duty') + '">' + (r.status === 'off_duty' ? 'Set available' : 'Set off duty') + '</button>') + '</td>' +
    '</tr>';

    const units = (UG.DATA.dispatchUnits || []).map((u) => '<tr><td><div style="font-weight:600">' + esc(u.name) + '</div></td>' +
      '<td>' + esc(u.unit_type) + '</td>' +
      '<td>' + esc(u.contact_number || '') + '</td>' +
      '<td>' + esc(u.status) + '</td>' +
      '<td class="t-right"><a class="rt-call" href="tel:' + esc(String(u.contact_number).replace(/[^+\d]/g, '')) + '">' + I('phone', 13) + 'Call</a></td>' +
    '</tr>').join('');

    /* D2: shelters needing patrol (LGU + the barangay's officials can
       toggle the flag through the existing center-edit modal; everyone
       reads the list. PNP sees it on its own console — we expose it
       here too for the Response Team to coordinate. */
    const patrolShelters = (UG.DATA.centers || [])
      .filter((c) => c.needs_patrol === true);
    const patrolRow = (c) => '<tr>' +
      '<td><div style="font-weight:600">' + esc(c.name || '') + '</div>' +
        '<div class="ug-dimmer" style="font-size:11px">' + esc(c.brgy || c.barangay || '') + '</div></td>' +
      '<td class="t-num">' + (c.needs_patrol_at ? esc(UG_UTIL.absTime(c.needs_patrol_at) || '') : '—') + '</td>' +
      '<td class="t-right"><button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="center-detail" data-id="' + esc(c.uuid || c.id) + '">Open</button></td>' +
    '</tr>';

    /* 050 (Oct 25 2026) — equipment for this barangay. The barangay_official
       and the LGU can add / edit / retire / remove. Equipment rows come
       from UG.DATA.dispatchEquipment (loaded by Repo.loadDispatchDirectory);
       filter to this barangay's rows. */
    const barangayEquipment = (UG.DATA.dispatchEquipment || [])
      .filter((e) => e.owner_barangay_id && (isLgu || e.owner_barangay_id === myBrgyId));
    const eqRow = (r) => {
      const label = (function () {
        const list = (UG.DATA.equipmentCatalog || []);
        const c = list.find((x) => x.id === r.catalog_id);
        return c ? c.label : (r.custom_label || r.identifier || 'Equipment');
      })();
      const canManage = (me.role === 'barangay_official' || isLgu);
      const manageBtns = canManage
        ? (r.status !== 'deployed'
          ? '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="dispatch-check" data-id="' + esc(r.id) + '">Check</button>' +
            '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="dispatch-status" data-id="' + esc(r.id) + '">Status</button>'
          : '') +
          '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="equipment-history" data-id="' + esc(r.id) + '">Service history</button>' +
          '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="equipment-edit" data-id="' + esc(r.id) + '">Edit</button>' +
          '<button class="ug-btn ug-btn--sm ug-btn--ghost" data-act="equipment-remove" data-id="' + esc(r.id) + '">' + (r.status === 'unavailable' ? 'Remove' : 'Retire / remove') + '</button>'
        : '';
      return '<tr>' +
        '<td><div style="font-weight:600">' + esc(r.identifier || label) + '</div>' +
          '<div class="ug-dimmer" style="font-size:11px">' + esc(r.notes || '') + '</div></td>' +
        '<td>' + esc(label) + '</td>' +
        '<td>' + U.badge(r.status, (typeof UG_DISPATCH !== 'undefined' && UG_DISPATCH.statusLabel) ? UG_DISPATCH.statusLabel(r.status) : r.status) + '</td>' +
        '<td>' + U.badge(r.condition, (typeof UG_DISPATCH !== 'undefined' && UG_DISPATCH.conditionLabel) ? UG_DISPATCH.conditionLabel(r.condition) : r.condition) + '</td>' +
        '<td class="t-num">' + (r.last_checked_at ? esc(UG_UTIL.relTime(r.last_checked_at) || '') : 'never') + '</td>' +
        '<td class="t-right"><div class="ug-rowf ug-gap6" style="gap:6px;justify-content:flex-end;flex-wrap:wrap">' + manageBtns + '</div></td>' +
      '</tr>';
    };

    return '<div class="ug-col rt-page" style="gap:18px">' +
      head(T('admin.responseTeamTitle'), 'Incoming dispatches, roster and equipment for ' + (isLgu ? 'every barangay' : 'Barangay ' + brgyName) + '.',
        me.role === 'barangay_official' && myBrgyId ? '<button class="hl-ghost hl-primary" data-act="responder-add">' + I('plus', 14) + 'Add responder</button>' : '') +
      '<p class="rt-sec">Dispatches</p>' +
      (disp.length ? '<div class="ug-card" style="overflow:hidden"><table class="ug-table"><thead><tr><th>When</th><th>Team</th><th>Instructions</th><th>By</th><th>Status</th><th>Action</th></tr></thead><tbody>' + disp.map(dispatchRow).join('') + '</tbody></table></div>'
        : statePanel('empty', 'No Response Team dispatches yet', 'When your barangay\'s Response Team is dispatched, the alert lands here.')) +
      '<p class="rt-sec">Roster' + (responders.length ? '<span>' + responders.length + '</span>' : '') + '</p>' +
      (st.responderRosterError ? '<div class="ug-rowf" style="gap:8px"><span role="status">' + esc(st.responderRosterError) +
        '</span><button class="ug-btn ug-btn--sm" data-act="load-responders">Retry roster</button></div>' : '') +
      '<div class="ug-card" style="overflow:hidden"><table class="ug-table"><thead><tr><th>Name / unit</th><th>Contact</th><th>Status</th><th class="t-right">Action</th></tr></thead><tbody>' +
        (responders.length ? responders.map(responderRow).join('') : '<tr><td colspan="4" style="text-align:center;padding:20px">No responders yet</td></tr>') + '</tbody></table></div>' +
      /* 050: barangay equipment table (with Add for the official / LGU) */
      /* Add equipment sits beside the section title as a compact button */
      head('Equipment', 'Boats, life vests, ropes, radios and other barangay-owned equipment.',
        (barangayEquipment.length ? '<button class="hl-ghost" data-act="equipment-csv">' + I('download', 14) + 'Export CSV</button>' : '') +
        ((me.role === 'barangay_official' || isLgu)
          ? '<button class="hl-ghost hl-primary rt-add" data-act="equipment-add" data-owner-brgy="' + esc(myBrgyId || '') + '" data-unit-type="Barangay">' + I('plus', 14) + 'Add equipment</button>'
          : '')) +
      (barangayEquipment.length
        ? '<div class="ug-card" style="overflow:hidden"><table class="ug-table"><thead><tr><th>Equipment</th><th>Type</th><th>Status</th><th>Condition</th><th>Last check</th><th class="t-right">Action</th></tr></thead><tbody>' + barangayEquipment.map(eqRow).join('') + '</tbody></table></div>'
        : statePanel('empty', 'No equipment yet', (me.role === 'barangay_official' || isLgu) ? 'Use "Add equipment" to register a piece of barangay equipment.' : 'The barangay official can add equipment here.')) +
      (patrolShelters.length ? '<div class="ug-card" style="overflow:hidden"><table class="ug-table"><thead><tr><th>Shelter needing patrol</th><th>Flagged</th><th class="t-right">Action</th></tr></thead><tbody>' + patrolShelters.map(patrolRow).join('') + '</tbody></table></div>' : '') +
      (units ? '<div class="ug-card" style="overflow:hidden"><table class="ug-table"><thead><tr><th>Unit</th><th>Type</th><th>Contact</th><th>Status</th><th class="t-right">Action</th></tr></thead><tbody>' + units + '</tbody></table></div>' : '') +
    '</div>';
  }

  /* ---------------------------------------------------------- LGU Dispatch Units
   * The LGU's municipality-wide dispatch unit console: list units, manage
   * accounts (via admin-users), the support request inbox, the dispatch
   * help-request inbox (A2, Oct 24 2026) and the relief escort list (D3).
   */
  function dispatchUnits(st) {
    const allUnits = UG.DATA.dispatchUnits || [];
    const requests = UG.DATA.unitRequests || [];
    /* A2: dispatch_help_requests (per-dispatch "Need Help" messages from a
       unit or barangay official). The LGU moves them sent -> acknowledged
       -> resolved. */
    const helpReqs = UG.DATA.dispatchHelpRequests || [];
    /* D3: relief distributions with an active escort status. */
    const escortRows = (UG.DATA.relief || []).filter((r) => r.escort_status && r.escort_status !== 'none');
    /* search filter: match name, type, address or contact */
    const q = (st.unitSearch || '').trim().toLowerCase();
    const units = q
      ? allUnits.filter((u) => (u.name || '').toLowerCase().indexOf(q) >= 0 ||
                                 (u.unit_type || '').toLowerCase().indexOf(q) >= 0 ||
                                 (u.address || '').toLowerCase().indexOf(q) >= 0 ||
                                 (u.contact_number || '').toLowerCase().indexOf(q) >= 0)
      : allUnits;
    const superAdmin = isSuper(st);
    /* Layout (Nov 2026, uniguard staff look): four quiet figures, the units
       card (search + type pills + table), then the three inboxes as cards.
       Every action and data source is the same as before. */
    const typeF = st.unitType || 'All';
    const TYPES = ['All', 'BFP', 'PNP', 'Rescue', 'Hospital'];
    const shown = typeF === 'All' ? units : units.filter((u) => u.unit_type === typeF);
    const typeCount = (t) => t === 'All' ? units.length : units.filter((u) => u.unit_type === t).length;
    const TYPE_ICON = { BFP: 'flame', PNP: 'shield', Rescue: 'wave', Hospital: 'shelter' };
    const unitName = (id) => { const u = allUnits.find((x) => String(x.id) === String(id)); return u ? u.name : (id || '—'); };
    const cap = (v) => { v = String(v || '').replace(/_/g, ' '); return v ? v.charAt(0).toUpperCase() + v.slice(1) : '—'; };
    /* the dot's colour follows the value: green = ready / done, amber = waiting or under way, grey = off */
    const tone = (v) => /avail|stand|ready|on.?duty|approv|resolv|confirm|^active/i.test(v || '') ? 't-ok'
      : /pend|sent|request|acknow|busy|dispatch|respond|en.?route|scene/i.test(v || '') ? 't-wait' : 't-off';
    const dot = (v, on) => '<span class="du-dot ' + tone(v) + (on ? ' is-on' : '') + '"><i></i>' + esc(cap(v)) + '</span>';
    const cardHead = (icon, title, right) => '<div class="rl-ch"><h2>' + I(icon, 15) + esc(title) + '</h2><div class="rl-ch-r">' + (right || '') + '</div></div>';
    const count = (n, word) => '<span class="rl-count">' + n + ' ' + word + (n === 1 ? '' : 's') + '</span>';
    const btn = (act, label, icon, extra, cls) => '<button type="button" class="rl-ghost du-b' + (cls ? ' ' + cls : '') + '" data-act="' + act + '"' + extra + '>' + (icon ? I(icon, 13) : '') + esc(label) + '</button>';
    const table = (columns, records, render, empty, rowAttrs = () => '') => {
      const head = columns.map(([label, cls]) => '<th scope="col" role="columnheader" class="' + String(cls || '').split(' ').filter((c) => c === 'c' || c === 'r' || c === 'du-txt').join(' ') + '">' + esc(label) + '</th>').join('');
      const rows = records.map((record) => '<tr role="row"' + rowAttrs(record) + '>' +
        render(record).map((value, index) => {
          const [label, cls] = columns[index];
          return '<td role="cell" class="' + (cls || '') + '"><span class="du-field" aria-hidden="true">' + esc(label) + '</span><div class="du-value">' + value + '</div></td>';
        }).join('') + '</tr>').join('');
      return '<div class="rl-tablewrap"><table class="rl-table du-table" role="table">' +
        '<thead role="rowgroup"><tr role="row">' + head + '</tr></thead><tbody role="rowgroup">' +
        (rows || '<tr role="row"><td role="cell" colspan="' + columns.length + '" class="du-none"><span>' + I(empty[0], 15) + '</span>' + esc(empty[1]) + '</td></tr>') +
        '</tbody></table></div>';
    };

    const unitRow = (u) => [
      '<div class="du-who"><span class="du-av">' + I(TYPE_ICON[u.unit_type] || 'truck', 15) + '</span>' +
        '<div><button type="button" class="du-unit-name" data-act="open-unit" data-id="' + esc(u.id) + '">' + esc(u.name) + '</button><small>' + esc(u.address || 'No address on file') + '</small></div></div>',
      '<span class="du-pill">' + esc(u.unit_type === 'Rescue' ? 'LGU Rescue' : u.unit_type || '—') + '</span>',
      esc(u.contact_number || '—'),
      dot(u.status || 'no status', /avail|stand|ready|on/i.test(u.status || '')),
      '<span class="du-act' + (u.active ? ' is-on' : '') + '">' + esc(u.active ? T('admin.unitDetailActive') : T('admin.unitDetailInactive')) + '</span>',
      '<div class="du-acts">' +
        btn('admin-edit-unit', T('action.edit'), 'settings', ' data-id="' + esc(u.id) + '" title="' + esc(T('action.edit')) + '"') +
        btn('admin-unit-accounts', T('admin.unitAccount'), 'users', ' data-id="' + esc(u.id) + '" title="' + esc(T('admin.unitAccountHint')) + '"') +
        /* 050 (Oct 25 2026): the LGU can manage any unit's equipment */
        btn('admin-unit-equipment', 'Equipment', 'shield', ' data-id="' + esc(u.id) + '" data-unit-type="' + esc(u.unit_type) + '" data-unit-name="' + esc(u.name) + '" title="Equipment"') +
        (superAdmin && u.active ? btn('admin-deactivate-unit', 'Deactivate', 'x', ' data-id="' + esc(u.id) + '"', 'du-del') : '') +
      '</div>'
    ];
    const requestRow = (r) => [
      esc(UG_UTIL.absTime(r.created_at) || '—'),
      '<b>' + esc(unitName(r.unit_id)) + '</b>',
      '<span class="du-pill">' + esc(cap(r.kind)) + '</span>',
      esc(r.details || '—'),
      dot(r.status, r.status === 'pending'),
      !superAdmin && r.status === 'pending' ? '<div class="du-acts">' +
        btn('admin-decide-request', T('action.approve'), 'check', ' data-id="' + esc(r.id) + '" data-decision="approved"', 'du-go') +
        btn('admin-decide-request', T('action.decline'), '', ' data-id="' + esc(r.id) + '" data-decision="declined"') + '</div>' : '<span class="du-done">' + (r.status === 'pending' ? 'Awaiting duty staff' : 'Decided') + '</span>'
    ];
    /* A2 row: a dispatch help request */
    const helpRow = (h) => [
      esc(UG_UTIL.absTime(h.created_at) || '—'),
      '<span class="du-pill">' + esc(cap(h.kind)) + '</span>',
      esc(h.message || '—'),
      dot(h.status || 'sent', (h.status || 'sent') === 'sent'),
      '<div class="du-acts">' +
        (!superAdmin && (h.status === 'sent' || !h.status) ? btn('help-request-update', 'Acknowledge', 'check', ' data-id="' + esc(h.id) + '" data-next="acknowledged"', 'du-go') : '') +
        (!superAdmin && h.status === 'acknowledged' && !h.support_dispatch_id ? btn('dispatch-request-backup', 'Assign backup', 'truck',
          ' data-id="' + esc(h.id) + '" data-dispatch="' + esc(h.dispatch_id) + '"', 'du-go') : '') +
        (h.support_dispatch_id ? '<span class="du-done">Backup assigned</span>' : '') +
        (!superAdmin && h.status === 'acknowledged' ? btn('help-request-update', 'Resolve', 'check', ' data-id="' + esc(h.id) + '" data-next="resolved"', 'du-go') : '') +
        (h.status === 'resolved' ? '<span class="du-done">Resolved</span>' : '') +
        (superAdmin && h.status !== 'resolved' && !h.support_dispatch_id ? '<span class="du-done">Awaiting duty staff</span>' : '') +
      '</div>'
    ];
    /* D3 row: a relief distribution with escort requested/confirmed */
    const escortRow = (r) => [
      '<b>' + esc(r.title || '') + '</b><small>' + esc(r.barangay ? 'Brgy. ' + r.barangay : '') + '</small>',
      dot(r.escort_status, r.escort_status === 'requested'),
      esc(r.escort_note || '—'),
      r.escort_unit_id ? 'Unit: ' + esc(unitName(r.escort_unit_id)) : '<span class="du-nil">—</span>',
      r.escort_status === 'requested'
        ? '<span class="du-done">Awaiting PNP confirmation</span>'
        : '<span class="du-done">Confirmed</span>'
    ];

    const pending = requests.filter((r) => r.status === 'pending').length;

    return '<div class="ug-col du" style="gap:20px">' +
      head(T('admin.dispatchUnitsTitle'), T('admin.dispatchUnitsSub'),
        superAdmin ? '<button class="ug-btn ug-btn--signal ug-btn--sm" data-act="admin-create-unit">' + I('plus', 14) + esc(T('action.newUnit')) + '</button>' : '',
        /* "How this page works" as a bare info symbol beside the title; a click
           opens a small card (toggle-more, closed by a tap outside in js/app.js) */
        '<span class="ug-wmore du-info">' +
          '<button type="button" class="du-info-btn" data-act="toggle-more" aria-haspopup="dialog" aria-label="How this page works" title="How this page works">' + I('info', 16) + '</button>' +
          '<span class="du-info-pop" role="dialog" aria-label="How this page works" data-more-panel hidden>' +
            '<b class="du-info-h">How this page works</b>' +
            '<span class="du-hint">' + T('admin.dispatchUnitsHint').split('|').map((line) => {
              const at = line.indexOf(':');
              return '<span class="du-hint-i"><b>' + esc(line.slice(0, at)) + '</b><span>' + esc(line.slice(at + 1)) + '</span></span>';
            }).join('') + '</span>' +
          '</span></span>') +
      /* units */
      '<section class="rl-card">' +
        cardHead('truck', 'Response units', count(shown.length, 'unit')) +
        '<div class="du-tool">' +
          /* unit type as one dropdown (the notification filter's style):
             .ug-wmore + [data-more-panel] reuse toggle-more and tap-outside */
          (() => {
            const name = (t) => t === 'All' ? 'All units' : t === 'Rescue' ? 'LGU Rescue' : t;
            return '<div class="ug-nfilt ug-wmore du-type-dd">' +
              '<button class="ug-nfilt-btn" data-act="toggle-more" aria-haspopup="listbox" aria-label="Unit type: ' + esc(name(typeF)) + '">' +
                I('truck', 14) + '<span>Type</span><b>' + esc(name(typeF)) + '</b><i>' + typeCount(typeF) + '</i>' + I('chevdn', 14) + '</button>' +
              '<div class="ug-nfilt-menu" role="listbox" data-more-panel hidden>' + TYPES.map((t) =>
                '<button role="option" aria-selected="' + (typeF === t) + '" class="' + (typeF === t ? 'is-on' : '') + '" data-act="du-type" data-v="' + t + '">' +
                  '<span>' + esc(name(t)) + '</span><i>' + typeCount(t) + '</i>' + (typeF === t ? I('check', 14) : '') + '</button>').join('') +
              '</div></div>';
          })() +
          '<span class="rl-search rl-search--sm">' + I('search', 14) +
            '<input class="rl-in" data-field="unitSearch" value="' + esc(st.unitSearch || '') + '" placeholder="Search name, type or address" aria-label="' + esc(T('action.search')) + '">' +
            (st.unitSearch ? '<button data-act="unit-clear-search" aria-label="' + esc(T('action.clear')) + '">' + I('x', 11) + '</button>' : '') + '</span>' +
        '</div>' +
        table([[T('label.name') + ' / ' + T('label.address')], [T('label.type'), 'c'], [T('label.contact'), 'rl-mono du-num'],
          [T('label.status')], [T('label.active'), 'c'], [T('label.actions'), 'r']], shown, unitRow,
          [st.unitSearch ? 'search' : 'truck', st.unitSearch || typeF !== 'All' ? 'No units match this search' : T('admin.noUnits')],
          (u) => ' class="du-row" data-act="open-unit" data-id="' + esc(u.id) + '"').replace('du-table"', 'du-table du-units"') +
      '</section>' +
      '<section class="rl-card">' +
        cardHead('inbox', 'Municipal dispatch requests') +
        table([['When', 'k-time'], ['Request', 'k-title'], ['Status', 'k-status'], ['Action', 'r']], UG.DATA.municipalDispatchRequests || [],
          (r) => [esc(UG_UTIL.absTime(r.requested_at)), esc(r.details), r.assigned_dispatch_id ? 'Assigned' : 'Awaiting assignment',
            btn('open-incident', 'Open incident', 'doc', ' data-id="' + esc(r.report_id) + '"')], ['inbox', 'No municipal dispatch requests']) +
      '</section>' +
      /* A1 support requests */
      '<section class="rl-card">' +
        cardHead('inbox', T('admin.supportRequestInbox'), (pending ? '<span class="rl-count">' + pending + ' pending</span>' : '') + count(requests.length, 'request')) +
        table([[T('label.when'), 'du-num k-time'], [T('label.unit'), 'k-title'], [T('label.kind'), 'c k-chip'], [T('label.details'), 'du-txt k-body'],
          [T('label.status'), 'k-status'], [T('label.action'), 'r']], requests, requestRow, ['inbox', T('admin.noSupportRequests')]) +
      '</section>' +
      '<div class="du-pair">' +
        /* A2 inbox */
        '<section class="rl-card">' +
          cardHead('alert', 'Dispatch help requests', count(helpReqs.length, 'request')) +
          table([['When', 'du-num k-time'], ['Kind', 'c k-chip'], ['Message', 'du-txt k-body'], ['Status', 'k-status'], ['Action', 'r']],
            helpReqs, helpRow, ['check', 'No help requests']) +
        '</section>' +
        /* D3 escort list */
        '<section class="rl-card">' +
          cardHead('shield', 'Relief escorts', count(escortRows.length, 'escort')) +
          table([['Distribution', 'k-title'], ['Escort', 'k-status'], ['Note', 'du-txt k-body'], ['Unit', 'k-time'], ['Action', 'r']],
            escortRows, escortRow, ['shield', 'No active escorts']) +
        '</section>' +
      '</div>' +
    '</div>';
  }

  function auditRecordId(row) {
    return row.entity === 'relief_inventory' ? row.meta?.item_id || row.meta?.text_id || row.entity_id : row.entity_id;
  }

  function body(st) {
    if (st.route === 'users') return users(st);
    if (st.route === 'audit') return audit(st);
    if (st.route === 'response-team') return responseTeam(st);
    if (st.route === 'dispatch-units') return dispatchUnits(st);
    return '';
  }

  return { handles, body, users, audit, responseTeam, dispatchUnits, assignmentPanel, ROLE_LABEL, roleOf, describe, filterAudit, filterUsers, actionBucket, entityLabel, auditRecordId, head, statePanel };
})();
