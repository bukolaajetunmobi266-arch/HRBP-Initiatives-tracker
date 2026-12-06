// recruitmentData.js
// Data-fetching + metric-calculation layer for the Recruitment module.
// Depends on a `supabase` client already configured elsewhere in the app
// (same client the Deliverables Tracker uses).

import { supabase } from './supabaseClient'; // adjust path to match existing app

// ---------------------------------------------------------------
// Working-day math (weekends excluded only, per confirmed design)
// ---------------------------------------------------------------
export function workingDaysBetween(startDateStr, endDateStr) {
  if (!startDateStr || !endDateStr) return null;
  const start = new Date(startDateStr);
  const end = new Date(endDateStr);
  if (end < start) return null;
  let count = 0;
  const cur = new Date(start);
  while (cur <= end) {
    const day = cur.getDay(); // 0 = Sun, 6 = Sat
    if (day !== 0 && day !== 6) count++;
    cur.setDate(cur.getDate() + 1);
  }
  return count;
}

// Stalled Onboarding: calendar days (not working days), threshold 14 / escalation 28
export function calendarDaysSince(dateStr) {
  if (!dateStr) return null;
  const then = new Date(dateStr);
  const now = new Date();
  return Math.floor((now - then) / (1000 * 60 * 60 * 24));
}

// ---------------------------------------------------------------
// Current user's recruitment role + scope
// ---------------------------------------------------------------
export async function getCurrentUserScope() {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, recruitment_role, recruitment_hrbp_id, full_name')
    .eq('id', user.id)
    .single();

  if (error) throw error;
  return profile; // { id, recruitment_role, recruitment_hrbp_id, name }
}

// ---------------------------------------------------------------
// Fetch divisions visible to the current user (RLS already scopes this,
// this just wraps the query)
// ---------------------------------------------------------------
export async function fetchDivisions() {
  const { data, error } = await supabase.from('divisions').select('division_id, name, hrbp_id');
  if (error) throw error;
  return data;
}

export async function fetchHRBPs() {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name')
    .not('id', 'is', null)
    .order('full_name');
  if (error) throw error;
  return (data || []).filter(person => person.full_name);
}

export async function fetchRecruitmentYears() {
  const { data, error } = await supabase
    .from('role_locations')
    .select('hiring_year, date_request_received, planned_start_date, required_start_date')
    .is('deleted_at', null)
    .order('date_request_received', { ascending: false });
  if (error) throw error;
  return [...new Set((data || [])
    .map(r => Number(r.hiring_year) || (r.required_start_date ? new Date(r.required_start_date).getFullYear() : null) || (r.planned_start_date ? new Date(r.planned_start_date).getFullYear() : null) || (r.date_request_received ? new Date(r.date_request_received).getFullYear() : null))
    .filter(Boolean)
  )].sort((a, b) => b - a);
}

export async function fetchRolesByDivision(divisionId) {
  let query = supabase.from('roles').select('role_id, role_title, role_type, division_id').is('deleted_at', null);
  if (divisionId) query = query.eq('division_id', divisionId);
  const { data, error } = await query.order('role_title');
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------
// Fetch roles + role_locations + candidate counts, with optional filters
// ---------------------------------------------------------------
export async function fetchRoleLocationsWithCandidates(filters = {}) {
  // filters: { divisionId, hrbpId, roleId, location, year, employmentType, stage }
  // Division/Role/Location are applied client-side below, not as server
  // query filters — filtering through a nested embedded resource
  // (roles.division_id) proved unreliable, and divisionId in particular
  // was never being applied to the query at all. Fetching everything RLS
  // already scopes the user to, then filtering in plain JS, is simpler
  // and something we can actually verify is correct.
  const query = supabase
    .from('role_locations')
    .select(`
      role_location_id, location, no_of_positions, status, planned_start_date,
      date_request_received, date_location_closed, hiring_year, required_start_date,
      required_start_month, recruitment_timeline, team_lead,
      status_reason, status_review_date, deferred_to_year,
      roles!inner ( role_id, role_title, role_type, suggested_grade, division_id,
        divisions!inner ( division_id, name, hrbp_id ) )
    `)
    .is('deleted_at', null)
    .is('roles.deleted_at', null);

  const { data: allRoleLocations, error } = await query;
  if (error) throw error;

  const roleLocations = allRoleLocations.filter(rl => {
    if (filters.divisionId && rl.roles.division_id !== filters.divisionId) return false;
    if (filters.hrbpId && rl.roles.divisions?.hrbp_id !== filters.hrbpId) return false;
    if (filters.roleId && rl.roles.role_id !== filters.roleId) return false;
    if (filters.roleCategory) {
      const title = String(rl.roles.role_title || '').trim().toLowerCase();
      const category = /team lead/.test(title) ? 'Support'
        : /sales associate|relationship officer|relationship manager/.test(title) ? 'Sales'
        : 'Support';
      if (category !== filters.roleCategory) return false;
    }
    if (filters.location && rl.location !== filters.location) return false;
    if (filters.year) {
      const hiringYear = Number(rl.hiring_year) || (rl.required_start_date ? new Date(rl.required_start_date).getFullYear() : null) || (rl.planned_start_date ? new Date(rl.planned_start_date).getFullYear() : null) || (rl.date_request_received ? new Date(rl.date_request_received).getFullYear() : null);
      if (Number(hiringYear) !== Number(filters.year)) return false;
    }
    return true;
  });

  const rlIds = roleLocations.map(rl => rl.role_location_id);
  if (rlIds.length === 0) return [];

  let candQuery = supabase
    .from('candidates')
    .select('*')
    .in('role_location_id', rlIds)
    .is('deleted_at', null);

  if (filters.employmentType) {
    candQuery = candQuery.eq('employment_type', filters.employmentType);
  }
  if (filters.stage && CANDIDATE_STATUS_FILTERS.includes(filters.stage)) {
    candQuery = candQuery.eq('status', filters.stage);
  }

  const { data: candidates, error: candErr } = await candQuery;
  if (candErr) throw candErr;

  const result = roleLocations.map(rl => {
    const row = {
      ...rl,
      candidates: candidates.filter(c => c.role_location_id === rl.role_location_id),
    };
    return { ...row, derived_status: deriveRoleLocationStatus(row) };
  });

  // Candidate-level filters affect the candidate population and therefore the
  // Overview, Roles and Candidates views. Role-location filters such as
  // Sourcing / Yet to Start are evaluated from the derived role status.
  let scoped = result;

  if (filters.employmentType) {
    scoped = scoped.filter(rl => rl.candidates.length > 0);
  }

  if (filters.stage) {
    if (ROLE_LOCATION_STATUS_FILTERS.includes(filters.stage)) {
      // Role/location stages are derived from the requisition and must remain
      // visible even when there are no candidate records (e.g. Sourcing).
      // "Sourcing" can also be a candidate status, so include either case.
      if (filters.stage === 'Sourcing') {
        scoped = scoped.filter(rl =>
          rl.derived_status === 'Sourcing' ||
          rl.candidates.some(c => c.status === 'Sourcing')
        );
      } else {
        scoped = scoped.filter(rl => rl.derived_status === filters.stage);
      }
    } else if (CANDIDATE_STATUS_FILTERS.includes(filters.stage)) {
      scoped = scoped.filter(rl => rl.candidates.some(c => c.status === filters.stage));
    }
  }

  return scoped;
}

// ---------------------------------------------------------------
// Compute dashboard metrics from a set of role_locations (already filtered)
// ---------------------------------------------------------------
const SECURED_STATUSES = ['Offer', 'Awaiting Resumption', 'Closed'];
const FUNNEL_STAGES = [
  'Yet to Start', 'Sourcing', 'Interview', 'Onboarding Approval',
  'Documentation', 'Offer', 'Awaiting Resumption', 'Closed',
];

// Candidate-status funnel stages only (unit = candidates). "Yet to Start" is
// tracked separately in slot units and deliberately excluded from Fill Rate,
// Closure Rate, and the funnel percentage base — see design notes.
const CANDIDATE_FUNNEL_STAGES = FUNNEL_STAGES.filter(s => s !== 'Yet to Start');

const CANDIDATE_STATUS_FILTERS = [...CANDIDATE_FUNNEL_STAGES, 'Dropped', 'Rejected'];
const ROLE_LOCATION_STATUS_FILTERS = ['Yet to Start', 'Sourcing', 'On Hold', 'Deferred', 'Cancelled'];

function deriveRoleLocationStatus(rl) {
  // These are deliberate manual lifecycle states. Closed must remain closed
  // even when there are no candidate rows (e.g. a requisition was withdrawn).
  if (['On Hold', 'Deferred', 'Cancelled', 'Closed'].includes(rl.status)) return rl.status;

  const positions = Number(rl.no_of_positions || 0);
  const closed = rl.candidates.filter(c => c.status === 'Closed').length;
  if (positions > 0 && closed >= positions) return 'Closed';

  // A future planned start date means recruitment has not started yet.
  if (rl.planned_start_date) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const planned = new Date(rl.planned_start_date);
    planned.setHours(0, 0, 0, 0);
    if (planned > today) return 'Yet to Start';
  }

  const activeCandidates = rl.candidates.filter(c => !['Dropped', 'Rejected', 'Closed'].includes(c.status));
  if (activeCandidates.length === 0) return 'Sourcing';

  // The role/location status reflects the most advanced active candidate stage.
  const stageOrder = CANDIDATE_FUNNEL_STAGES;
  return activeCandidates.reduce((current, candidate) => {
    const currentIndex = stageOrder.indexOf(current);
    const candidateIndex = stageOrder.indexOf(candidate.status);
    return candidateIndex > currentIndex ? candidate.status : current;
  }, 'Sourcing');
}

export function computeDashboardMetrics(roleLocationsWithCandidates) {
  let totalPositions = 0;
  let totalSlots = 0;
  let openSlots = 0;
  let securedCount = 0;
  let closedCount = 0;
  let yetToStartSlots = 0;
  let onHoldSlots = 0;
  let deferredSlots = 0;
  let cancelledSlots = 0;
  const uniqueRoleIds = new Set();
  const divisionAgg = {};

  // Position-based recruitment funnel. Each Role + Location contributes its
  // actual number of slots, not the number of candidate records. Closed slots
  // are allocated first, then the most advanced active candidate stages, with
  // any remaining unassigned slots staying in Sourcing.
  const funnelCounts = Object.fromEntries(CANDIDATE_FUNNEL_STAGES.map(s => [s, 0]));
  const funnelStagePriority = [
    'Awaiting Resumption',
    'Offer',
    'Documentation',
    'Onboarding Approval',
    'Interview',
    'Sourcing',
  ];

  for (const rl of roleLocationsWithCandidates) {
    // Count distinct requisitions independently of position quantities. A role
    // remains a role even when its position count has not yet been entered.
    if (rl.roles?.role_id) uniqueRoleIds.add(rl.roles.role_id);
    const positions = Math.max(0, Number(rl.no_of_positions || 0));
    if (!positions) continue;

    const status = rl.derived_status;
    const divisionName = rl.roles?.divisions?.name || 'Unassigned';

    if (!divisionAgg[divisionName]) {
      divisionAgg[divisionName] = { slots: 0, secured: 0, closed: 0 };
    }

    totalPositions += positions;

    // Cancelled positions remain part of the portfolio total, but are excluded
    // from active recruitment denominators and open/secured counts.
    if (status === 'Cancelled') {
      cancelledSlots += positions;
      continue;
    }

    totalSlots += positions;
    divisionAgg[divisionName].slots += positions;

    if (status === 'Yet to Start') {
      yetToStartSlots += positions;
      continue;
    }

    if (status === 'On Hold') {
      onHoldSlots += positions;
      continue;
    }

    if (status === 'Deferred') {
      deferredSlots += positions;
      continue;
    }

    const closedCandidates = Math.min(
      positions,
      rl.candidates.filter(c => c.status === 'Closed').length
    );
    const securedCandidates = Math.min(
      positions,
      rl.candidates.filter(c => SECURED_STATUSES.includes(c.status)).length
    );

    if (status === 'Closed') {
      // A manually closed role/location represents all of its positions as closed.
      closedCount += positions;
      securedCount += positions;
      divisionAgg[divisionName].closed += positions;
      divisionAgg[divisionName].secured += positions;
    } else {
      closedCount += closedCandidates;
      securedCount += securedCandidates;
      divisionAgg[divisionName].closed += closedCandidates;
      divisionAgg[divisionName].secured += securedCandidates;

      openSlots += Math.max(0, positions - closedCandidates - (
        rl.candidates.filter(c => ['Offer', 'Awaiting Resumption'].includes(c.status)).length
      ));
    }

    // Position-based funnel. Non-active portfolio states are handled above.
    if (status === 'Closed') {
      funnelCounts.Closed += positions;
      continue;
    }

    let remaining = positions;

    if (closedCandidates) {
      funnelCounts.Closed += closedCandidates;
      remaining -= closedCandidates;
    }

    for (const stage of funnelStagePriority) {
      if (remaining <= 0) break;
      const count = rl.candidates.filter(c => c.status === stage).length;
      const allocated = Math.min(remaining, count);
      funnelCounts[stage] += allocated;
      remaining -= allocated;
    }

    // Any slots without an active candidate are still in sourcing.
    if (remaining > 0) funnelCounts.Sourcing += remaining;
  }

  const fillTimes = roleLocationsWithCandidates
    .flatMap(rl => rl.candidates.map(candidate => computeTimeToFill(candidate, rl)))
    .filter(d => d !== null);
  const avgTimeToFill = fillTimes.length
    ? Math.round(fillTimes.reduce((a, b) => a + b, 0) / fillTimes.length)
    : null;

  const closeTimes = roleLocationsWithCandidates
    .map(rl => computeTimeToClose(rl))
    .filter(d => d !== null);
  const avgTimeToClose = closeTimes.length
    ? Math.round(closeTimes.reduce((a, b) => a + b, 0) / closeTimes.length)
    : null;

  const onboardTimes = roleLocationsWithCandidates
    .flatMap(rl => rl.candidates)
    .map(c => computeTimeToOnboard(c))
    .filter(d => d !== null);
  const avgTimeToOnboard = onboardTimes.length
    ? Math.round(onboardTimes.reduce((a, b) => a + b, 0) / onboardTimes.length)
    : null;

  const funnelTotal = Object.values(funnelCounts).reduce((sum, n) => sum + n, 0);

  return {
    totalPositions,
    totalSlots,
    openSlots,
    totalRoles: [...uniqueRoleIds].filter(Boolean).length,
    closedRoles: (() => {
      const byRole = new Map();
      for (const rl of roleLocationsWithCandidates) {
        const id = rl.roles?.role_id;
        if (!id) continue;
        if (!byRole.has(id)) byRole.set(id, []);
        byRole.get(id).push(rl.derived_status);
      }
      return [...byRole.values()].filter(statuses => statuses.length > 0 && statuses.every(status => status === 'Closed')).length;
    })(),
    yetToStartRoles: (() => {
      const byRole = new Map();
      for (const rl of roleLocationsWithCandidates) {
        const id = rl.roles?.role_id;
        if (!id) continue;
        if (!byRole.has(id)) byRole.set(id, []);
        byRole.get(id).push(rl.derived_status);
      }
      return [...byRole.values()].filter(statuses => statuses.length > 0 && statuses.every(status => status === 'Yet to Start')).length;
    })(),
    inProgressRoles: (() => {
      const byRole = new Map();
      for (const rl of roleLocationsWithCandidates) {
        const id = rl.roles?.role_id;
        if (!id) continue;
        if (!byRole.has(id)) byRole.set(id, []);
        byRole.get(id).push(rl.derived_status);
      }
      return [...byRole.values()].filter(statuses => statuses.some(status => !['Closed', 'Yet to Start', 'Cancelled'].includes(status))).length;
    })(),
    totalRoleLocations: roleLocationsWithCandidates.filter(
      rl => !['Yet to Start', 'On Hold', 'Deferred', 'Cancelled', 'Closed'].includes(rl.derived_status)
    ).length,
    yetToStartSlots,
    onHoldSlots,
    deferredSlots,
    cancelledSlots,
    closedSlots: closedCount,
    securedSlots: securedCount,
    avgTimeToFill,
    avgTimeToClose,
    avgTimeToOnboard,
    fillRatePct: totalSlots ? Math.round((securedCount / totalSlots) * 100) : 0,
    closureRatePct: totalSlots ? Math.round((closedCount / totalSlots) * 100) : 0,
    funnelCounts,
    funnelTotal,
    funnelPct: Object.fromEntries(
      CANDIDATE_FUNNEL_STAGES.map(s => [
        s,
        funnelTotal ? Math.round((funnelCounts[s] / funnelTotal) * 100) : 0,
      ])
    ),
    byDivision: Object.entries(divisionAgg).map(([name, v]) => ({
      name,
      fillRatePct: v.slots ? Math.round((v.secured / v.slots) * 100) : 0,
      closureRatePct: v.slots ? Math.round((v.closed / v.slots) * 100) : 0,
    })),
  };
}

export function computeOverdueResumptions(roleLocationsWithCandidates, hiringYear = 2027, today = new Date()) {
  if (Number(hiringYear) !== 2027) return [];
  const day = new Date(today); day.setHours(0, 0, 0, 0);
  const todayDate = [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
  const results = [];
  for (const rl of roleLocationsWithCandidates) {
    if (Number(rl.hiring_year || (rl.date_request_received ? new Date(rl.date_request_received).getFullYear() : null)) !== 2027) continue;
    for (const c of rl.candidates || []) {
      const expectedDate = c.expected_resumption_date || rl.required_start_date;
      if (c.status !== 'Awaiting Resumption' || !expectedDate || expectedDate > todayDate || c.actual_resumption_date) continue;
      results.push({ candidateId: c.candidate_id, candidateName: c.candidate_name, roleLocationId: rl.role_location_id, divisionId: rl.roles?.division_id, roleTitle: rl.roles?.role_title, division: rl.roles?.divisions?.name, location: rl.location, expectedResumptionDate: expectedDate, daysOverdue: Math.max(0, Math.floor((day - new Date(expectedDate + 'T00:00:00')) / 86400000)) });
    }
  }
  return results;
}

// ---------------------------------------------------------------
// Stalled Onboarding — 14 calendar days first alert, 28 calendar days escalation
// ---------------------------------------------------------------
export function computeStalledOnboarding(roleLocationsWithCandidates) {
  const results = [];
  for (const rl of roleLocationsWithCandidates) {
    for (const c of rl.candidates) {
      const inWindow = ['Onboarding Approval', 'Documentation', 'Offer'].includes(c.status);
      if (!inWindow || !c.date_sent_for_onboarding_approval || c.date_offer_accepted) continue;
      const days = calendarDaysSince(c.date_sent_for_onboarding_approval);
      if (days >= 14) {
        results.push({
          candidateId: c.candidate_id,
          candidateName: c.candidate_name,
          roleLocationId: rl.role_location_id,
          divisionId: rl.roles.division_id,
          roleTitle: rl.roles.role_title,
          division: rl.roles.divisions.name,
          location: rl.location,
          daysStalled: days,
          isEscalated: days >= 28,
        });
      }
    }
  }
  return results;
}

export async function fetchMyNotifications() {
  const { data, error } = await supabase
    .from('notifications')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------
// Time to Close (working days), per role_location
// ---------------------------------------------------------------
export function computeTimeToFill(candidate, roleLocation) {
  const startDate = roleLocation?.planned_start_date;
  const offerAcceptedDate = candidate?.date_offer_accepted;
  if (!startDate || !offerAcceptedDate || offerAcceptedDate < startDate) return null;
  return workingDaysBetween(startDate, offerAcceptedDate);
}

export function computeTimeToClose(rl) {
  if (!rl.date_request_received || !rl.date_location_closed) return null;
  return workingDaysBetween(rl.date_request_received, rl.date_location_closed);
}

// ---------------------------------------------------------------
// Time to Onboard (working days): date_offer_accepted - date_sent_for_onboarding_approval
// ---------------------------------------------------------------
export function computeTimeToOnboard(candidate) {
  if (!candidate.date_sent_for_onboarding_approval || !candidate.date_offer_accepted) return null;
  return workingDaysBetween(candidate.date_sent_for_onboarding_approval, candidate.date_offer_accepted);
}
