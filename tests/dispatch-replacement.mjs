import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function verifyRoles(db) {
  const query = (sql, params = []) => db.query(sql, params);
  const first = async (sql, params) => (await query(sql, params)).rows[0];
  const runAs = (who, sql, params = []) => db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub:who.id, role:'authenticated' })]);
    return (await tx.query(sql, params)).rows;
  });
  const value = async (who, sql, params) => (await runAs(who, sql, params))[0]?.value;
  await db.exec(`
    grant usage on schema public to authenticated, anon;
    grant select, insert, update, delete on all tables in schema public to authenticated;
    grant select on public.reports, public.profiles to anon;
    grant usage, select on all sequences in schema public to authenticated;
  `);

  const locality = await first("select id, name from public.barangays where name='Poblacion'");
  const other = await first("select id, name from public.barangays where name='Malawa'");
  assert.ok(locality && other, 'Both barangays are available for the scope test');
  async function account(role, barangay, unit, unitRole = '', superAdmin = false) {
    const id = randomUUID();
    await query("insert into auth.users(id,email,raw_user_meta_data) values ($1,$2,$3)", [
      id, id+'@example.test', { full_name:'Fixture '+role, barangay:barangay?.name || '', role:'lgu_ldrrmc' }
    ]);
    assert.equal((await first('select role from public.profiles where id=$1', [id])).role, 'citizen');
    await query('update public.profiles set role=$2,is_super_admin=$3,dispatch_unit_id=$4,unit_role=$5 where id=$1', [
      id,role,superAdmin,unit?.id || null,unitRole
    ]);
    return { id };
  }
  const citizen = await account('citizen', locality);
  const otherCitizen = await account('citizen', other);
  const official = await account('barangay_official', locality);
  const otherOfficial = await account('barangay_official', other);
  const lgu = await account('lgu_ldrrmc');
  const superAdmin = await account('lgu_ldrrmc', null, null, '', true);
  const teams = [];
  for (const [type,name] of [['BFP','BFP'],['PNP','PNP'],['Rescue','Rescue Unit'],['Hospital','Ambulance']]) {
    const unit = await first('insert into public.dispatch_units(name,unit_type) values ($1,$2) returning id', ['Fixture '+type,type]);
    const admin = await account('dispatch_team', null, unit, 'unit_admin');
    const member = await account('dispatch_team', null, unit, 'member');
    teams.push({type,name,unit,admin,member});
  }


  const bfp = teams.find(team => team.type === 'BFP');
  await query("update public.dispatch_units set status='off_duty' where unit_type='BFP' and id<>$1", [bfp.unit.id]);
  const unstaffed = await first("insert into public.dispatch_units(name,unit_type,lat,lng,created_at) values ('Unstaffed closer BFP','BFP',16.0223,120.2312,now()-interval '1 day') returning id");
  const disabled = await account('dispatch_team', null, unstaffed, 'member');
  await query('update public.profiles set disabled=true where id=$1', [disabled.id]);
  const sent = await value(citizen, "select public.submit_sos(16.0223,120.2312,10,'Synthetic fire SOS','fire') as value", []);
  assert.ok(sent.report_id);
  assert.equal(sent.dispatched, 2);
  const status = async () => ({
    report: (await first('select status from public.reports where id=$1', [sent.report_id])).status,
    sos: (await first('select status from public.sos_log where id=$1', [sent.id])).status
  });
  const unit = await first("select * from public.report_dispatches where report_id=$1 and team='BFP'", [sent.report_id]);
  const barangay = await first("select * from public.report_dispatches where report_id=$1 and team='Barangay Response Team'", [sent.report_id]);
  assert.equal(unit.unit_id, bfp.unit.id);
  // A single SOS transaction must enqueue the local barangay, municipal duty
  // staff and the fire unit at once; three minutes is for backup rerouting only.
  const initialFire = (await query(`
    select kind,user_id,created_at from public.emergency_delivery
    where (kind='sos' and event_id=$1)
       or (kind='dispatch' and event_id in (select id from public.report_dispatches where report_id=$2))
  `, [sent.id,sent.report_id])).rows;
  for (const recipient of [lgu,official,bfp.admin,bfp.member])
    assert.ok(initialFire.some(x => x.user_id === recipient.id), 'Fire SOS recipient missing: '+ recipient.id);
  assert.ok(initialFire.some(x => x.kind === 'sos' && x.user_id === official.id));
  assert.ok(initialFire.some(x => x.kind === 'dispatch' && x.user_id === bfp.member.id));
  assert.ok(initialFire.some(x => x.kind === 'dispatch' && x.user_id === official.id));
  assert.equal(new Set(initialFire.map(x => String(x.created_at))).size, 1, 'Fire recipients enqueued together');
  for (const excluded of [superAdmin,otherOfficial,otherCitizen,teams[1].member])
    assert.ok(!initialFire.some(x => x.user_id === excluded.id), 'Unexpected SOS recipient: '+excluded.id);
  const reportFromAssignment = `select r.hazard_type, r.description from public.report_dispatches d
    left join public.reports r on r.id = d.report_id where d.id = $1`;
  for (const who of [bfp.admin, bfp.member]) {
    assert.deepEqual(await runAs(who, reportFromAssignment, [unit.id]), [
      {hazard_type:'Fire',description:'SOS (Fire)'}
    ]);
    assert.equal((await runAs(who, "select id from public.notifications where type='unit_dispatch' and report_id=$1", [sent.report_id])).length,1);
  }
  for (const who of [otherCitizen, otherOfficial, teams[1].member, disabled]) {
    assert.deepEqual(await runAs(who, 'select id from public.reports where id=$1', [sent.report_id]), []);
    assert.deepEqual(await runAs(who, reportFromAssignment, [unit.id]), []);
  }
  await runAs(bfp.member, "select public.decline_dispatch($1,'Fixture equipment unavailable')", [unit.id]);
  assert.deepEqual(await status(), { report:'dispatched', sos:'sent' });
  assert.equal((await first('select dispatch_status from public.report_dispatches where id=$1',[barangay.id])).dispatch_status,'sent');
  await runAs(official, "select public.update_sos_status($1,'acknowledged')", [sent.id]);
  await runAs(official, "select public.decline_dispatch($1,'Fixture team unavailable')", [barangay.id]);
  assert.deepEqual(await status(), { report:'verified', sos:'acknowledged' });
  assert.deepEqual((await query("select dispatch_status from public.report_dispatches where report_id=$1", [sent.report_id])).rows,
    [{dispatch_status:'declined'}, {dispatch_status:'declined'}]);
  assert.equal((await first("select count(*)::int as total from public.notifications where user_id=$1 and report_id=$2 and type='dispatch_declined'",[lgu.id,sent.report_id])).total,2);
  assert.ok(await first("select id from public.emergency_delivery where kind='dispatch_gap' and event_id=$1 and user_id=$2",[sent.report_id,lgu.id]));
  assert.equal((await first("select count(*)::int as total from public.notifications where user_id=$1 and report_id=$2 and title='Responder reassignment'",[citizen.id,sent.report_id])).total,1);
  const replacement = "select report_id, is_overdue from public.dispatch_replacement_queue where report_id=$1";
  assert.deepEqual(await runAs(lgu,replacement,[sent.report_id]),[{report_id:sent.report_id,is_overdue:false}]);
  assert.equal((await runAs(official,replacement,[sent.report_id])).length,1);
  for (const who of [otherOfficial,citizen,superAdmin,bfp.member]) {
    assert.deepEqual(await runAs(who,replacement,[sent.report_id]),[]);
  }
  await query("update public.report_status_history set created_at = now() - interval '4 minutes' where report_id=$1 and reason='all_declined'",[sent.report_id]);
  assert.deepEqual(await runAs(lgu,replacement,[sent.report_id]),[{report_id:sent.report_id,is_overdue:true}]);
  const rescue = teams.find(team => team.type === 'Rescue');
  await runAs(lgu,"select public.dispatch_report_v2($1,'Rescue Unit','Fixture replacement',now()+interval '15 minutes',$2)",[sent.report_id,rescue.unit.id]);
  assert.deepEqual(await status(), { report:'dispatched', sos:'acknowledged' });
  assert.deepEqual(await runAs(lgu,replacement,[sent.report_id]),[]);
  assert.equal((await runAs(rescue.member, 'select id from public.reports where id=$1', [sent.report_id])).length, 1);

  // Newly queued jobs wake the worker even if nobody has the web app open.
  await db.exec(`
    insert into vault.decrypted_secrets values
      ('uniguard_emergency_worker_url','https://worker.example.test'),
      ('uniguard_emergency_worker_secret','fixture-emergency-token');
    create schema net;
    create table net.fixture_calls (url text, headers jsonb);
    create function net.http_post(url text, headers jsonb, body jsonb) returns bigint
    language sql as $$ insert into net.fixture_calls values (url, headers) returning 1::bigint $$;
  `);
  assert.equal((await first("select public.emergency_worker_token_ok('fixture-emergency-token') as allowed")).allowed, true);
  assert.equal((await first("select public.emergency_worker_token_ok('invalid') as allowed")).allowed, false);
  await assert.rejects(runAs(citizen, "select public.emergency_worker_token_ok('fixture-emergency-token')"), /permission denied/);
  await query(`insert into public.rate_limits(user_id,action,window_start,hits)
    values ($1,'report',to_timestamp(floor(extract(epoch from now()) / 600) * 600),5)
    on conflict (user_id,action,window_start) do update set hits = 5`, [citizen.id]);
  const noGPS = await value(citizen, "select public.submit_sos(null,null,null,'Private fixture note','fire') as value");
  assert.ok(noGPS.report_id, 'An SOS with a registered barangay still routes without GPS after the report quota is reached');
  const report = (await runAs(bfp.member, 'select barangay_id,lat,lng,location_note,description from public.reports where id=$1', [noGPS.report_id]))[0];
  assert.equal(report.barangay_id, locality.id);
  assert.equal(report.lat, null);
  assert.equal(report.lng, null);
  assert.match(report.location_note, /Confirm the incident address/);
  assert.equal(report.description, 'SOS (Fire)');
  const noGPSAssignment = await first("select id, eta, instructions from public.report_dispatches where report_id=$1 and unit_id=$2", [noGPS.report_id,bfp.unit.id]);
  assert.equal(noGPSAssignment.eta,null);
  assert.match(noGPSAssignment.instructions,/No GPS location/);
  const deliveries = async (eventId) => (await query('select user_id from public.emergency_delivery where event_id=$1',[eventId])).rows.map(r => r.user_id).sort();
  assert.deepEqual(await deliveries(noGPSAssignment.id), [bfp.admin.id, bfp.member.id].sort());
  const dutyRecipients = (await query("select id from public.profiles where not disabled and removed_at is null and ((role='lgu_ldrrmc' and not coalesce(is_super_admin,false)) or (role='barangay_official' and barangay_id=$1))",[locality.id])).rows.map(r=>r.id).sort();
  assert.deepEqual(await deliveries(noGPS.id), dutyRecipients);
  assert.equal((await first("select count(*)::int as n from net.fixture_calls where url='https://worker.example.test' and headers->>'Authorization'='Bearer fixture-emergency-token'")).n,3);
  // Removing the oldest unit's staff did not silently block or redirect a fire assignment.
  const outside = await value(otherCitizen, "select public.submit_sos(14.6,120.98,10,'Outside service area','fire') as value");
  assert.equal(outside.report_id, null);
  assert.equal(outside.dispatched, 0);
  const [localResponder] = await runAs(official,
    "insert into public.responders(name,barangay_id) values ('Local fixture responder',$1) returning id", [locality.id]);
  const [foreignResponder] = await runAs(otherOfficial,
    "insert into public.responders(name,barangay_id) values ('Outside fixture responder',$1) returning id", [other.id]);
  await assert.rejects(runAs(official,
    "insert into public.responders(name,barangay_id) values ('Invalid fixture responder',$1)", [other.id]), {code:'42501'});
  assert.deepEqual(await runAs(official, 'select id from public.responders where id=$1', [foreignResponder.id]), []);
  assert.deepEqual(await runAs(superAdmin, 'select id from public.responders where id=$1', [foreignResponder.id]), [{id:foreignResponder.id}]);
  await assert.rejects(runAs(superAdmin,
    "insert into public.responders(name,barangay_id) values ('Admin must not allocate responders',$1)", [locality.id]), {code:'42501'});
  const [dutyResponder] = await runAs(lgu,
    "insert into public.responders(name,barangay_id) values ('Duty fixture responder',$1) returning id", [locality.id]);
  assert.ok(dutyResponder.id);
  await assert.rejects(runAs(superAdmin,
    "select public.declare_emergency_once($1,'Test emergency','fixture')", [randomUUID()]), {code:'42501'});
  await assert.rejects(runAs(superAdmin,
    "select public.declare_emergency('Test emergency','fixture')"), {code:'42501'});
  assert.equal((await runAs(superAdmin, 'select public.is_mdrrmo_duty_staff() as ok'))[0].ok,false);
  assert.equal((await runAs(lgu, 'select public.is_mdrrmo_duty_staff() as ok'))[0].ok,true);
  const assign = (actor, reportId, responderId) => value(actor,
    'select public.assign_responder($1,$2) as value', [reportId,responderId]);
  await assert.rejects(assign(otherOfficial, noGPS.report_id, foreignResponder.id), {code:'42501'});
  await assert.rejects(assign(official, noGPS.report_id, foreignResponder.id), /responder from the incident barangay/);
  const assignment = await assign(official, noGPS.report_id, localResponder.id);
  assert.equal(assignment.units, 1);
  assert.deepEqual(await assign(official, noGPS.report_id, localResponder.id), assignment);
  assert.equal((await first('select status from public.responders where id=$1', [localResponder.id])).status, 'on_duty');
  await assert.rejects(assign(official, sent.report_id, localResponder.id), /no longer available/);
  console.log('PASS Barangay officials can register and assign their own available responders.');
  await assert.rejects(runAs(otherCitizen, "insert into public.reports(hazard_type,description,severity) values ('Fire','Fixture standard report without position','emergency')"), /location|GPS|coordinates/i);

  for (const [kind, target] of [['crime', teams[1]], ['rescue', teams[2]], ['medical', teams[3]]]) {
    const result = await value(citizen, "select public.submit_sos(16.0223,120.2312,10,'Fixture SOS',$1) as value", [kind]);
    assert.ok(result.report_id);
    const routed = (await query('select team from public.report_dispatches where report_id=$1',[result.report_id])).rows.map(row => row.team).sort();
    assert.deepEqual(routed, [target.name,'Barangay Response Team'].sort(), kind);
    const assignment = await first('select id,unit_id from public.report_dispatches where report_id=$1 and team=$2',[result.report_id,target.name]);
    assert.equal(assignment.unit_id,target.unit.id);
    assert.equal((await runAs(target.member, reportFromAssignment, [assignment.id])).length, 1);
    assert.deepEqual(await deliveries(assignment.id), [target.admin.id, target.member.id].sort());
    const queuedTogether = (await query(`
      select kind,user_id,created_at from public.emergency_delivery
      where (kind='sos' and event_id=$1)
         or (kind='dispatch' and event_id in (select id from public.report_dispatches where report_id=$2))
    `, [result.id,result.report_id])).rows;
    assert.equal(new Set(queuedTogether.map(x => String(x.created_at))).size, 1, kind + ': queue immediately');
    for (const recipient of [lgu,official,target.admin,target.member])
      assert.ok(queuedTogether.some(x => x.user_id === recipient.id), kind + ': missing '+recipient.id);
    for (const excluded of [superAdmin,otherOfficial,teams.find(t => t !== target).member])
      assert.ok(!queuedTogether.some(x => x.user_id === excluded.id), kind + ': wrong recipient '+excluded.id);
  }

  const unsureSender = await account('citizen', locality);
  const unsure = await value(unsureSender,"select public.submit_sos(16.0223,120.2312,10,'Fixture unknown SOS','other') as value");
  assert.deepEqual((await query('select team from public.report_dispatches where report_id=$1',[unsure.report_id])).rows,
    [{team:'Barangay Response Team'}]);
  assert.deepEqual(await deliveries(unsure.id),dutyRecipients);

  const ordinary = (await runAs(otherCitizen, `insert into public.reports(hazard_type,description,severity,urgency,lat,lng)
    values ('Fire','Fixture hazard report','emergency','emergency',16.0223,120.2312) returning id`))[0];
  assert.deepEqual(await runAs(bfp.member,'select id from public.reports where id=$1',[ordinary.id]),[]);
  await runAs(lgu,"select public.advance_report_status($1,'verified','Fixture verified fire')",[ordinary.id]);
  const ordinaryAssignment = await first("select id from public.report_dispatches where report_id=$1 and unit_id=$2",[ordinary.id,bfp.unit.id]);
  assert.ok(ordinaryAssignment);
  assert.deepEqual(await runAs(bfp.member,reportFromAssignment,[ordinaryAssignment.id]),[{hazard_type:'Fire',description:'Fixture hazard report'}]);
  assert.deepEqual(await deliveries(ordinaryAssignment.id),[bfp.admin.id,bfp.member.id].sort());
  await assert.rejects(runAs(lgu,"select public.dispatch_report_v2($1,'BFP','Fixture manual assignment',now()+interval '15 minutes',$2)",
    [ordinary.id,unstaffed.id]), /no active UniGuard dispatch accounts/);

  await query("update public.report_dispatches set dispatched_at=now()-interval '4 minutes' where id=$1",[ordinaryAssignment.id]);
  assert.equal((await first('select public.ug_reroute_unacknowledged(3) as n')).n,0);
  assert.equal((await first("select count(*)::int as n from public.report_dispatches where report_id=$1 and unit_id=$2",[ordinary.id,unstaffed.id])).n,0);
  assert.ok(await first("select id from public.notifications where user_id=$1 and report_id=$2 and title like 'No response, no other unit:%'",[lgu.id,ordinary.id]));
  assert.ok((await deliveries(ordinary.id)).includes(lgu.id));
  assert.ok(await first("select id from public.emergency_delivery where kind='dispatch_gap' and event_id=$1 and user_id=$2",[ordinary.id,lgu.id]));

  const secondBfp = await first("insert into public.dispatch_units(name,unit_type,status,created_at) values ('Alternate staffed BFP','BFP','on_duty',now()+interval '1 day') returning id");
  const alternateBfpStaff = await account('dispatch_team', null, secondBfp, 'member');
  const local = 'Barangay Response Team';
  const water = ['Rescue Unit', local];
  const earth = ['Rescue Unit', 'Ambulance', local];
  const fire = ['BFP', local];
  const routes = [
    ['flood', 'Flood', water],
    ['river_overflow', 'River Overflow', water],
    ['drainage_blockage', 'Drainage Blockage', water],
    ['storm_surge', 'Storm Surge', water],
    ['coastal_erosion', 'Coastal Erosion', water],
    ['strong_wind', 'Strong Wind / Typhoon Damage', [local]],
    ['fallen_tree', 'Fallen Tree', [local]],
    ['landslide', 'Landslide / Soil Erosion', earth],
    ['earthquake', 'Earthquake', earth],
    ['road_damage', 'Road Damage', ['PNP', local]],
    ['vehicular_accident', 'Vehicular Accident', ['PNP', 'Ambulance']],
    ['fire', 'Fire', fire],
    ['power_line', 'Electrical / Power Line Hazard', fire],
    ['other', 'Others', []]
  ];
  const localRecipients = (await query(`select id from public.profiles where barangay_id=$1
    and role='barangay_official' and not disabled and removed_at is null`, [locality.id])).rows.map(r=>r.id).sort();
  for (const [key, label, expected] of routes) {
    assert.deepEqual((await first("select public.auto_dispatch_teams($1,'warning') as teams",[key])).teams,expected);
    const sender = await account('citizen', locality);
    const incident = (await runAs(sender, `insert into public.reports (hazard_type,hazard_other_text,description,severity,lat,lng,created_at)
      values ($1,$2,'Fixture hazard','emergency',16.0223,120.2312,now()-interval '1 day') returning id`,
      [label, key === 'other' ? 'Fixture unclassified hazard' : null]))[0];
    const queued = await query("select user_id from public.emergency_delivery where kind='report_review' and event_id=$1",[incident.id]);
    assert.ok(queued.rows.some(row => row.user_id === official.id), label);
    assert.ok(queued.rows.some(row => row.user_id === lgu.id), label);
    assert.ok(!queued.rows.some(row => [otherOfficial.id, superAdmin.id, bfp.member.id, alternateBfpStaff.id].includes(row.user_id)), label);
    assert.ok((await runAs(official,"select id from public.notifications where report_id=$1 and type='report_review'",[incident.id])).length, label);
    assert.equal((await runAs(lgu,"select is_severity_bypass from public.reports_feed where id=$1",[incident.id]))[0].is_severity_bypass,
      ['fire','power_line','vehicular_accident','landslide'].includes(key), label);
    await runAs(lgu,"select public.advance_report_status($1,'verified','Fixture verified hazard')",[incident.id]);
    const assignments = (await query('select id,team,assignment_role from public.report_dispatches where report_id=$1',[incident.id])).rows;
    const ordered = expected;
    assert.deepEqual(assignments.map(row => row.team).sort(), [...ordered].sort(), label);
    assert.equal(assignments.find(row => row.assignment_role==='lead')?.team,ordered[0],label);
    for (const assignment of assignments) {
      const team = teams.find(item => item.name === assignment.team);
      const recipients = await deliveries(assignment.id);
      assert.deepEqual(recipients, team ? [team.admin.id,team.member.id].sort() : localRecipients, label);
    }
  }
  const forwarded = (await runAs(otherCitizen, `insert into public.reports(hazard_type,description,severity,lat,lng)
    values ('Electrical / Power Line Hazard','Fixture forwarded hazard','warning',16.0223,120.2312) returning id`))[0];
  await runAs(official,"select public.advance_report_status($1,'verified','Fixture barangay verified')",[forwarded.id]);
  assert.equal((await first('select count(*)::int as n from public.report_dispatches where report_id=$1',[forwarded.id])).n,0);
  const confirmed = (await query("select user_id from public.emergency_delivery where kind='hazard_confirmed' and event_id=$1",[forwarded.id])).rows.map(row => row.user_id).sort();
  assert.deepEqual(confirmed,[...localRecipients,bfp.member.id,bfp.admin.id].sort());
  assert.equal((await runAs(bfp.member,"select id from public.notifications where report_id=$1 and type='hazard_confirmed'",[forwarded.id])).length,1);
  assert.deepEqual(await runAs(bfp.member,'select id from public.reports where id=$1',[forwarded.id]),[]);

  assert.ok(await first("select id from public.emergency_delivery where kind='dispatch_gap' and event_id=$1 and user_id=$2",[forwarded.id,lgu.id]));
  await runAs(lgu,'select public.auto_dispatch_report($1)',[forwarded.id]);
  assert.ok(await first("select id from public.report_dispatches where report_id=$1 and team='BFP'",[forwarded.id]));
  assert.ok(await first("select id from public.emergency_delivery where kind='report_review' and event_id=$1 and user_id=$2 and urgent",[forwarded.id,lgu.id]));
  const routine = (await runAs(unsureSender, `insert into public.reports(hazard_type,description,severity,lat,lng)
    values ('Fallen Tree','Fixture routine local hazard','advisory',16.0223,120.2312) returning id`))[0];
  assert.ok(await first("select id from public.emergency_delivery where kind='report_review' and event_id=$1 and user_id=$2 and not urgent",[routine.id,official.id]));
  assert.equal(await first("select id from public.emergency_delivery where kind='report_review' and event_id=$1 and user_id=$2",[routine.id,lgu.id]),undefined);
  const corroborated = (await runAs(otherCitizen, `insert into public.reports(hazard_type,description,severity,lat,lng)
    values ('Earthquake','Fixture resident verified hazard','warning',16.0223,120.2312) returning id`))[0];
  const firstWitness = await account('citizen', locality);
  const secondWitness = await account('citizen', locality);
  const confirm = "select public.corroborate_report($1,'Fixture confirmation',16.0223,120.2312) as value";
  const countInFeed = async (reportId) => (await runAs(official,
    'select corroborations from public.reports_feed where id=$1',[reportId]))[0].corroborations;
  assert.equal(Number(await countInFeed(corroborated.id)), 1);
  await assert.rejects(runAs(otherCitizen, confirm, [corroborated.id]), /own report/);
  const localOnly = "select public.corroborate_report($1,'Fixture confirmation without GPS',null,null) as value";
  const firstConfirmation = await value(firstWitness, localOnly, [corroborated.id]);
  assert.equal(firstConfirmation.corroborations, 2);
  assert.equal(firstConfirmation.status, 'reported');
  assert.equal(firstConfirmation.auto_verified_now, false);
  assert.equal(Number(await countInFeed(corroborated.id)), 2);
  assert.equal((await value(firstWitness, localOnly, [corroborated.id])).already_confirmed,true);
  assert.equal(Number(await countInFeed(corroborated.id)), 2);
  const decisiveConfirmation = await value(secondWitness, confirm, [corroborated.id]);
  assert.equal(decisiveConfirmation.corroborations, 3);
  assert.equal(decisiveConfirmation.auto_verified_now, true);
  assert.equal(Number(await countInFeed(corroborated.id)), 3);
  await assert.rejects(runAs(firstWitness, confirm, [sent.report_id]), /SOS response status/);
  assert.equal(Number(await countInFeed(sent.report_id)),0);
  assert.equal((await first('select count(*)::int as n from public.corroboration_nearby_reports($1) where corroboration_nearby_reports=$2',
    [ordinary.id,sent.report_id])).n,0);

  const otherHazard = async (reporter, detail) => (await runAs(reporter, `insert into public.reports(hazard_type,hazard_other_text,description,severity,lat,lng)
    values ('Others',$1,'Fixture unrelated hazard','warning',16.0223,120.2312) returning id`,[detail]))[0];
  const separate = await otherHazard(firstWitness, 'Broken street light');
  await otherHazard(secondWitness, 'Blocked footpath');
  await otherHazard(unsureSender, 'Damaged footbridge railing');
  assert.equal((await first('select status from public.reports where id=$1',[separate.id])).status,'reported');
  assert.equal(Number(await countInFeed(separate.id)),1);
  await assert.rejects(runAs(otherCitizen, localOnly, [separate.id]), /GPS fix is required/);
  await runAs(lgu,"select public.advance_report_status($1,'rejected','Fixture hazard closed')",[separate.id]);
  await assert.rejects(runAs(secondWitness, confirm, [separate.id]), /closed/);
  assert.equal((await first('select status from public.reports where id=$1',[corroborated.id])).status,'verified');
  assert.ok(await first("select id from public.emergency_delivery where kind='dispatch_gap' and event_id=$1 and user_id=$2",[corroborated.id,lgu.id]));
  assert.ok(await first("select id from public.notifications where title='Corroborated report needs MDRRMO review' and report_id=$1 and user_id=$2",[corroborated.id,lgu.id]));
  const corroboratedTarget = (await query("select user_id from public.emergency_delivery where kind='hazard_confirmed' and event_id=$1",[corroborated.id])).rows.map(row => row.user_id).sort();
  assert.deepEqual(corroboratedTarget,[...localRecipients,...[teams[2],teams[3]].flatMap(team => [team.admin.id,team.member.id])].sort());

  console.log('PASS Corroboration shows the real threshold, retries count once, unrelated reports and SOS stay separate, and verification alerts only mapped teams.');
  console.log('PASS Every hazard label routes to the expected teams, required review offices receive scoped alerts, and a barangay-verified hazard reaches MDRRMO before municipal dispatch.');

  const coordinationReportId = noGPS.report_id;
  const rescueAssignment = await value(lgu,
    "select public.dispatch_report_v2($1,'Rescue Unit','Fixture support',now()+interval '15 minutes',$2) as value",
    [coordinationReportId,rescue.unit.id]);
  const teamwork = "select unit_name, status from public.dispatch_coordination($1) order by unit_name";
  const assignmentNotice = "select title,body from public.notifications where report_id=$1 and type='response_team_assigned'";
  const [sentToBfp] = (await runAs(bfp.member, assignmentNotice, [coordinationReportId]))
    .filter(row => row.title === 'Fixture Rescue assigned');
  assert.ok(sentToBfp, 'An already assigned team sees the new assignment');
  assert.match(sentToBfp.body, /Teams assigned: .*Fixture BFP.*Fixture Rescue/);
  assert.deepEqual(await runAs(teams[1].member, teamwork, [coordinationReportId]), []);
  assert.deepEqual(await runAs(otherOfficial, teamwork, [coordinationReportId]), []);
  assert.deepEqual(await runAs(otherCitizen, teamwork, [coordinationReportId]), []);
  assert.deepEqual(await runAs(disabled, teamwork, [coordinationReportId]), []);
  assert.equal((await runAs(rescue.member, teamwork, [coordinationReportId])).length, 3);
  await assert.rejects(runAs(rescue.member, "select public.dispatch_respond($1,'acknowledged','')", [noGPSAssignment.id]),
    /Only this unit/);
  const progress = "select title,body from public.notifications where sos_id=$1 and type='response_team_sos_progress' order by created_at";
  const step = "select public.dispatch_respond($1,$2,'Fixture unit update') as value";
  for (const action of ['acknowledged', 'en_route', 'on_scene']) {
    await value(bfp.member, step, [noGPSAssignment.id, action]);
    const rows = await runAs(rescue.member, teamwork, [coordinationReportId]);
    assert.equal(rows.find(row => row.unit_name === 'Fixture BFP').status, action);
  }
  assert.equal((await first('select status from public.sos_log where id=$1', [noGPS.id])).status, 'acknowledged');
  assert.deepEqual(await runAs(official, 'select id from public.list_pending_sos_receipts() where id=$1', [noGPS.id]), [{id:noGPS.id}]);
  for (const recipient of [rescue.admin, rescue.member, official, lgu, superAdmin, citizen]) {
    assert.deepEqual((await runAs(recipient, progress, [noGPS.id])).map(row => row.title),
      ['Fixture BFP acknowledged the SOS', 'Fixture BFP is en route', 'Fixture BFP is on scene']);
  }
  assert.deepEqual(await runAs(teams[1].member, progress, [noGPS.id]), []);
  assert.deepEqual(await runAs(otherOfficial, progress, [noGPS.id]), []);
  const completion = "select title,body,report_id from public.notifications where sos_id=$1 and type='response_team_sos_resolved'";
  assert.deepEqual(await runAs(rescue.member, completion, [noGPS.id]), []);
  const done = await value(bfp.member, step, [noGPSAssignment.id,'done']);
  assert.equal(done.sos_resolved, true);
  for (const recipient of [rescue.admin, rescue.member, official, lgu, superAdmin, citizen]) {
    const [notice] = await runAs(recipient, completion, [noGPS.id]);
    assert.equal(notice.title, 'SOS resolved');
    assert.equal(notice.report_id, coordinationReportId);
    assert.match(notice.body, /Open the record/);
  }
  assert.deepEqual(await runAs(teams[1].member, completion, [noGPS.id]), []);
  assert.deepEqual(await runAs(otherOfficial, completion, [noGPS.id]), []);
  assert.ok((await runAs(rescue.member, teamwork, [coordinationReportId])).every(row => row.status === 'done'));
  assert.equal((await first('select status from public.reports where id=$1',[coordinationReportId])).status, 'resolved');
  assert.equal((await first('select dispatch_status from public.report_dispatches where id=$1',[rescueAssignment.id])).dispatch_status, 'done');
  assert.deepEqual(await runAs(citizen, 'select status,requires_staff_receipt,resolved_by from public.sos_log where id=$1', [noGPS.id]), [
    {status:'resolved',requires_staff_receipt:false,resolved_by:bfp.member.id}
  ]);
  assert.deepEqual(await runAs(official, 'select id from public.list_pending_sos_receipts() where id=$1', [noGPS.id]), []);
  assert.ok((await query("select status from public.emergency_delivery where event_id in ($1,$2,$3)",
    [noGPS.id,noGPSAssignment.id,rescueAssignment.id])).rows.every(row => row.status === 'cancelled'));
  assert.deepEqual(await runAs(rescue.member, 'select id from public.report_dispatches where id=$1', [noGPSAssignment.id]), []);
  assert.equal((await value(rescue.member, step, [rescueAssignment.id,'done'])).already, true);
  assert.equal((await runAs(rescue.member, completion, [noGPS.id])).length, 1);
  assert.equal((await first("select count(*)::int n from public.report_dispatch_events where dispatch_id=$1 and action='done'",[rescueAssignment.id])).n, 0);

  // A duty officer can also resolve the SOS through the linked incident or the
  // SOS log, including an incident where no dispatch was available.
  await runAs(lgu, "select public.advance_report_status($1,'resolved','Fixture incident closed')", [unsure.report_id]);
  assert.equal((await first('select status from public.sos_log where id=$1',[unsure.id])).status, 'resolved');
  assert.equal((await runAs(unsureSender, completion, [unsure.id])).length, 1);
  await runAs(lgu, 'select public.link_sos_response_report($1,$2)', [outside.id,routine.id]);
  await runAs(lgu, "select public.update_sos_status($1,'acknowledged')", [outside.id]);
  await runAs(lgu, "select public.update_sos_status($1,'resolved')", [outside.id]);
  assert.equal((await first('select status from public.reports where id=$1',[routine.id])).status, 'resolved');
  assert.equal((await runAs(otherCitizen, completion, [outside.id])).length, 1);
  await assert.rejects(runAs(otherCitizen, "select public.update_sos_location($1,null,null,null,'After closing')", [outside.id]), /This SOS is resolved/);
  console.log('PASS SOS progress identifies the assigned unit, and either unit or duty officer resolution closes the SOS and linked work across roles.');

  const waiting = await first(`insert into public.sos_log
    (user_id, barangay_id, barangay, status, kind, created_at)
    values ($1,$2,$3,'sent','fire',now()-interval '20 minutes') returning id`,
    [citizen.id,locality.id,locality.name]);
  await db.exec('alter table public.reports disable trigger user');
  const overdueReport = await first(
    "insert into public.reports(hazard_type,description,barangay_id,barangay,status,created_at) values ('Flood','Overdue oversight fixture',$1,$2,'reported',now()-interval '70 minutes') returning id",
    [locality.id,locality.name]);
  await db.exec('alter table public.reports enable trigger user');
  await db.exec('select public.ug_unanswered_sweep()');
  const reminders = (await query(`select user_id, tone from public.notifications where sos_id=$1
    and type='sos' and (title like 'Still waiting %' or title like 'UNANSWERED 15 MIN %') order by tone`, [waiting.id])).rows;
  assert.deepEqual(reminders.filter(row => row.user_id === lgu.id).map(row => row.tone), ['emergency','warning']);
  assert.deepEqual(reminders.filter(row => row.user_id === official.id).map(row => row.tone), ['warning']);
  assert.ok(reminders.every(row => row.user_id !== superAdmin.id && row.user_id !== otherOfficial.id));
  assert.ok(await first("select id from public.audit_log where entity_id=$1 and action='sos.unanswered_escalated'", [waiting.id]));
  const overdueNotices = (await query("select user_id,title,body from public.notifications where report_id=$1 and type='report_status'",[overdueReport.id])).rows;
  assert.ok(overdueNotices.some(n=>n.user_id===lgu.id && /Verify or reject/.test(n.body)));
  assert.ok(overdueNotices.some(n=>n.user_id===official.id && /Verify or reject/.test(n.body)));
  assert.ok(overdueNotices.some(n=>n.user_id===superAdmin.id && /Oversight only:/.test(n.body) && !/Verify or reject/.test(n.body)));
  assert.ok(overdueNotices.every(n=>n.user_id!==otherOfficial.id));

  await query(`insert into public.sos_log
    (user_id, profile_name, barangay_id, barangay, status, kind, created_at)
    select $1, 'Archive fixture ' || n, $2, $3, 'resolved', 'fire', '2025-01-01T12:00:00Z'
    from generate_series(1,27) as n`, [citizen.id,locality.id,locality.name]);
  const archive = 'select id, created_at from public.list_resolved_sos($1,$2,$3)';
  const firstPage = await runAs(official, archive, ['Archive fixture',null,null]);
  assert.equal(firstPage.length, 26);
  const cursor = firstPage[24];
  const secondPage = await runAs(official, archive, ['Archive fixture',cursor.created_at,cursor.id]);
  assert.equal(secondPage.length, 2);
  assert.equal(secondPage[0].id, firstPage[25].id);
  assert.equal((await runAs(superAdmin, archive, ['Archive fixture',null,null])).length, 26);
  assert.deepEqual(await runAs(otherOfficial, archive, ['Archive fixture',null,null]), []);
  assert.deepEqual(await runAs(otherCitizen, archive, ['Archive fixture',null,null]), []);
  assert.deepEqual(await runAs(bfp.member, archive, ['Archive fixture',null,null]), []);
  console.log('PASS Archived SOS pagination preserves scope and tied timestamps, and unanswered reminders reach eligible duty staff only.');

  // Super Admin can review and export documents and audit activity from every
  // barangay without acquiring operational responder permissions.
  const docs = [];
  for (const area of [locality, other]) {
    const assessment = await first("insert into public.damage_assessments(barangay_id,barangay,event_name) values ($1,$2,'Oversight fixture') returning id",[area.id,area.name]);
    const situation = await first("insert into public.situation_reports(barangay_id,barangay,event_name) values ($1,$2,'Oversight fixture') returning id",[area.id,area.name]);
    docs.push({assessment:assessment.id,situation:situation.id});
  }
  assert.equal((await runAs(superAdmin, "select id from public.damage_assessments where event_name='Oversight fixture'")).length,2);
  assert.equal((await runAs(superAdmin, "select id from public.situation_reports where event_name='Oversight fixture'")).length,2);
  assert.equal((await runAs(official, "select id from public.damage_assessments where event_name='Oversight fixture'")).length,1);
  assert.equal((await runAs(official, "select id from public.situation_reports where event_name='Oversight fixture'")).length,1);
  assert.equal((await runAs(superAdmin, 'select id from public.reports where id=$1',[overdueReport.id])).length,1);
  assert.ok((await runAs(superAdmin, 'select id from public.audit_log_with_actor limit 1')).length>0);
  console.log('PASS Super Admin can inspect all documents and records without duty-staff dispatch or roster privileges.');

  // Each SOS disaster type informs EVERY active, staffed matching unit.
  // Only the chosen unit gets an actionable dispatch; standby units receive
  // a distinct awareness notification, with no extra report permission.
  let awarenessToResolve = null;
  for (const [kind, unitType, dispatchedTeam] of [
    ['fire', 'BFP', 'BFP'], ['crime', 'PNP', 'PNP'],
    ['rescue', 'Rescue', 'Rescue Unit'], ['medical', 'Hospital', 'Ambulance']
  ]) {
    const standby = await first(`insert into public.dispatch_units
      (name,unit_type,status,active,created_at)
      values ($1,$2,'on_duty',true,now()+interval '5 days') returning id`,
      ['Standby ' + unitType,unitType]);
    const standbyStaff = await account('dispatch_team',null,standby,'member');
    const sender = await account('citizen',locality);
    const sos = await value(sender,
      "select public.submit_sos(16.0223,120.2312,10,'Disaster-wide awareness fixture',$1) as value", [kind]);
    assert.ok(sos.report_id, kind + ': SOS report created');
    const selected = await first(`select unit_id from public.report_dispatches
      where report_id=$1 and team=$2 and dispatch_status not in ('done','declined')`,
      [sos.report_id,dispatchedTeam]);
    assert.ok(selected?.unit_id, kind + ': selected primary unit');
    assert.notEqual(selected.unit_id, standby.id, kind + ': standby not primary');
    const activeMembers = (await query(`
      select p.id,u.id as unit_id from public.profiles p
      join public.dispatch_units u on u.id=p.dispatch_unit_id
      where u.unit_type=$1 and u.active and u.status<>'off_duty'
        and p.role='dispatch_team' and not p.disabled and p.removed_at is null
    `,[unitType])).rows;
    const expected = activeMembers.filter(x => x.unit_id !== selected.unit_id).map(x => x.id).sort();
    assert.ok(expected.includes(standbyStaff.id), kind + ': standby notified');
    const notices = (await query(`select user_id,body from public.notifications
      where sos_id=$1 and type='sos_unit_awareness'`,[sos.id])).rows;
    assert.deepEqual(notices.map(x=>x.user_id).sort(), expected, kind + ': all and only relevant standby accounts');
    assert.ok(notices.every(n => /NOT dispatched/.test(n.body) && !/Disaster-wide awareness fixture/.test(n.body)));
    const queued = (await query(`select user_id,unit_id,kind,status from public.emergency_delivery
      where event_id=$1 and kind='sos_unit_awareness'`,[sos.id])).rows;
    assert.deepEqual(queued.map(x=>x.user_id).sort(),expected,kind + ': every standby phone/SMS queued');
    assert.ok(queued.every(x=>x.status==='pending' && x.unit_id !== selected.unit_id));
    assert.deepEqual(await runAs(standbyStaff,'select id from public.reports where id=$1',[sos.report_id]),[],
      kind + ': standby gets alert, not the citizen private report');
    assert.equal((await query(`select count(*)::int n from public.report_dispatches
      where report_id=$1 and team=$2`,[sos.report_id,dispatchedTeam])).rows[0].n,1,
      kind + ': only one actual specialized dispatch');
    if (kind==='fire') awarenessToResolve = sos.id;
  }
  await runAs(lgu,"select public.update_sos_status($1,'acknowledged')",[awarenessToResolve]);
  await runAs(lgu,"select public.update_sos_status($1,'resolved')",[awarenessToResolve]);
  assert.ok((await query(`select status from public.emergency_delivery
    where kind='sos_unit_awareness' and event_id=$1`,[awarenessToResolve])).rows.every(x=>x.status==='cancelled'));
  assert.ok((await query(`select read_at from public.notifications
    where type='sos_unit_awareness' and sos_id=$1`,[awarenessToResolve])).rows.every(x=>x.read_at));
  console.log('PASS Every staffed BFP/PNP/Rescue/Ambulance unit receives disaster awareness; only one is deployed; closure cancels awareness.');
  await db.exec('drop schema net cascade');
  console.log('PASS Fire, crime, rescue and medical SOS alert their designated barangay, LDRRMO and response-unit staff within the same transaction; unrelated roles are excluded.');
  console.log('PASS Assigned BFP, PNP, rescue and ambulance staff can open reports and receive queued alerts. Staffless units are skipped, verified hazards reach BFP, and no-GPS SOS leaves no fake coordinates or ETA.');
  console.log('PASS BFP decline leaves Barangay dispatch active, final decline reopens the report and leaves SOS acknowledged, and duty staff can dispatch a replacement.');
}
