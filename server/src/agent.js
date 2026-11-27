import { db, csv } from './db.js';
import { ensureJobDetails, matchScore, rankedJobsFor, syncJobs } from './jobs.js';
import { AI_MODEL, aiClient, generateCoverLetter } from './ai.js';
import { getResumeInputFingerprint, RESUME_SCORING_VERSION, tailorResume } from './resume.js';
import { normalizeExperienceEntries } from './resumeExperience.js';

let io = null;
export const setIo = (server) => { io = server; };

const emit = (userId, event, payload) => io?.to(`user:${userId}`).emit(event, payload);

// Every profile column except resume_data: the uploaded file (up to 5 MB) is only read by the download route,
// so it is never pulled from the database on the many requests that just need the profile.
const PROFILE_COLS = ['user_id', 'headline', 'phone', 'linkedin', 'resume_text', 'resume_file', 'resume_mime', 'skills', 'titles', 'locations',
  'remote_only', 'experience_years', 'min_salary', 'auto_apply', 'daily_limit', 'min_match', 'resume_evidence'].join(', ');

/** The user's profile, without the stored resume file itself. */
export async function getProfile(userId) {
  const profile = await db.get(`SELECT ${PROFILE_COLS} FROM profiles WHERE user_id = ?`, userId);
  return profile && { ...profile, resume_evidence: normalizeExperienceEntries(profile.resume_evidence) };
}
const getUser = (userId) => db.get('SELECT id, name, email FROM users WHERE id = ?', userId);
const getJobRow = (jobId) => db.get('SELECT * FROM jobs WHERE id = ?', jobId);
export const getApplication = (id, userId) => db.get('SELECT * FROM applications WHERE id = ? AND user_id = ?', id, userId);

export async function logEvent(userId, applicationId, type, message) {
  const { rows: [event] } = await db.run('INSERT INTO events (user_id, application_id, type, message) VALUES (?, ?, ?, ?) RETURNING *', userId, applicationId, type, message);
  emit(userId, 'event:new', event);
}

export async function updateApplication(id, userId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return getApplication(id, userId);
  const { rows: [app] } = await db.run(`UPDATE applications SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = now() WHERE id = ? AND user_id = ? RETURNING *`,
    ...keys.map((k) => fields[k]), id, userId);
  if (app) emit(userId, 'application:update', app);
  return app;
}

const parseTailored = (row) => row && { ...row, ai: !!row.ai, resume: JSON.parse(row.resume), changes: JSON.parse(row.changes), report: JSON.parse(row.report) };

/** Reuse earlier user selections without reusing a stale generated document. */
export async function getSavedResumeChoices(userId, jobId) {
  const row = await db.get('SELECT report FROM tailored_resumes WHERE user_id = ? AND job_id = ?', userId, jobId);
  const clean = values => Array.isArray(values) ? [...new Set(values
    .filter(value => typeof value === 'string' && value.trim() && value.length <= 80)
    .map(value => value.trim().toLowerCase()))].slice(0, 30) : [];
  try {
    const report = JSON.parse(row?.report || '{}');
    const choices = report.skillChoices && typeof report.skillChoices === 'object' && !Array.isArray(report.skillChoices)
      ? report.skillChoices : {
        confirmed: (Array.isArray(report.evidenceMap) ? report.evidenceMap : []).filter(value => value?.status === 'confirmed'
          && Array.isArray(value.sources) && value.sources.some(source => source?.source === 'user-confirmation')).map(value => value.keyword),
        learning: (Array.isArray(report.evidenceMap) ? report.evidenceMap : []).filter(value => value?.status === 'learning').map(value => value.keyword),
      };
    const confirmed = clean(choices.confirmed);
    return { confirmed, learning: clean(choices.learning).filter(value => !confirmed.includes(value)) };
  } catch { return { confirmed: [], learning: [] }; }
}

/** Reports without current input/version metadata remain stored but must be regenerated before use. */
export function isTailoredReportCurrent(report, inputs) {
  try {
    const parsed = typeof report === 'string' ? JSON.parse(report) : report;
    return !!inputs?.profile && !!inputs?.user && !!inputs?.job
      && parsed?.scoringVersion === RESUME_SCORING_VERSION
      && parsed.inputFingerprint === getResumeInputFingerprint(inputs);
  } catch { return false; }
}

export async function getTailoredResume(userId, jobId, inputs) {
  const row = await db.get('SELECT * FROM tailored_resumes WHERE user_id = ? AND job_id = ?', userId, jobId);
  if (!row) return null;
  if (!inputs) {
    const [profile, user, job] = await Promise.all([getProfile(userId), getUser(userId), getJobRow(jobId)]);
    inputs = { resumeText: profile?.resume_text, profile, user, job };
  }
  return isTailoredReportCurrent(row.report, inputs) ? parseTailored(row) : null;
}

/**
 * Creates (or replaces) the user's ATS-tailored resume for a job and saves it.
 * confirmedSkills: missing job keywords the user has confirmed they really have.
 * learningSkills: missing job keywords the user is actively learning (listed under Professional Development).
 */
export async function tailorForJob(userId, jobId, confirmedSkills, learningSkills) {
  await ensureJobDetails(jobId);
  const needChoices = confirmedSkills === undefined || learningSkills === undefined;
  const [job, user, profile, saved] = await Promise.all([getJobRow(jobId), getUser(userId), getProfile(userId), needChoices && getSavedResumeChoices(userId, jobId)]);
  if (!job) throw Object.assign(new Error('Job not found'), { status: 404, expose: true });
  if (needChoices) {
    if (confirmedSkills === undefined) confirmedSkills = saved.confirmed;
    if (learningSkills === undefined) learningSkills = saved.learning;
  }
  const t = await tailorResume({ resumeText: profile.resume_text, profile, user, job, aiClient, model: AI_MODEL, confirmedSkills, learningSkills });
  const report = {
    before: t.before, after: t.after, gap: t.gap, removed: t.removed, inferred: t.inferred, aiNote: t.aiNote,
    evidenceMap: t.evidenceMap, refinement: t.refinement,
    inputFingerprint: t.inputFingerprint, scoringVersion: t.scoringVersion, skillChoices: t.skillChoices,
  };
  const [latestProfile, latestUser, latestJob] = await Promise.all([getProfile(userId), getUser(userId), getJobRow(jobId)]);
  if (!latestProfile || !latestUser || !latestJob || getResumeInputFingerprint({
    resumeText: latestProfile.resume_text, profile: latestProfile, user: latestUser, job: latestJob,
  }) !== t.inputFingerprint) {
    throw Object.assign(new Error('Your resume or this job changed while tailoring. Reload and try again.'), { status: 409, expose: true });
  }
  const { rows: [row] } = await db.run(`INSERT INTO tailored_resumes (user_id, job_id, resume, changes, ats_before, ats_after, report, ai)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id, job_id) DO UPDATE SET resume = EXCLUDED.resume, changes = EXCLUDED.changes, ats_before = EXCLUDED.ats_before,
      ats_after = EXCLUDED.ats_after, report = EXCLUDED.report, ai = EXCLUDED.ai, created_at = now()
    RETURNING *`, userId, jobId, JSON.stringify(t.resume), JSON.stringify(t.changes), t.before.score, t.after.score, JSON.stringify(report), t.ai ? 1 : 0);
  return parseTailored(row);
}

/**
 * Submits the application to the employer.
 * APPLY_MODE=simulate (default) records the application and prepared materials without contacting the employer.
 * Plug real integrations here (e.g. Greenhouse / Lever job-board APIs, or a browser-automation worker).
 */
async function submit(job) {
  const mode = process.env.APPLY_MODE || 'simulate';
  await new Promise((r) => setTimeout(r, Number(process.env.APPLY_DELAY_MS ?? 1500)));
  if (mode === 'simulate') return { ok: true, note: 'Simulated submission (APPLY_MODE=simulate)' };
  throw new Error(`Unknown APPLY_MODE "${mode}"`);
}

/** Queue -> tailor cover letter -> submit, emitting each step in real time. */
export async function applyToJob(userId, jobId, method = 'auto') {
  await ensureJobDetails(jobId);
  const [job, user, profile] = await Promise.all([getJobRow(jobId), getUser(userId), getProfile(userId)]);
  if (!job) throw new Error('Job not found');
  // ON CONFLICT makes double-clicks and overlapping agent runs safe: only one application per job is ever created.
  const { rows: [created] } = await db.run(`INSERT INTO applications (user_id, job_id, title, company, location, url, status, match_score, method)
    VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT (user_id, job_id) DO NOTHING RETURNING *`,
    userId, jobId, job.title, job.company, job.location, job.url, matchScore(job, profile), method);
  if (!created) return db.get('SELECT * FROM applications WHERE user_id = ? AND job_id = ?', userId, jobId);
  const id = created.id;
  emit(userId, 'application:new', created);
  await logEvent(userId, id, 'queued', `Queued ${job.title} at ${job.company}`);

  try {
    await updateApplication(id, userId, { status: 'applying' });
    const coverLetter = await generateCoverLetter(job, profile, user);
    await updateApplication(id, userId, { cover_letter: coverLetter });
    await logEvent(userId, id, 'tailored', `Tailored cover letter for ${job.company}`);
    if ((profile.resume_text || '').trim().length >= 50) {
      // A resume problem shouldn't stop the application; it is sent with the cover letter alone.
      const tailored = await tailorForJob(userId, jobId).catch((e) => { console.error('[agent] resume tailoring failed:', e.message); return null; });
      if (tailored) await logEvent(userId, id, 'tailored', `Tailored resume for ${job.company} (ATS match ${tailored.ats_before}% → ${tailored.ats_after}%)`);
    }
    const result = await submit(job, profile, coverLetter);
    const app = await updateApplication(id, userId, { status: 'applied', applied_at: new Date().toISOString(), notes: result.note || '' });
    await logEvent(userId, id, 'applied', `Applied to ${job.title} at ${job.company}`);
    return app;
  } catch (e) {
    await logEvent(userId, id, 'failed', `Failed to apply at ${job.company}: ${e.message}`);
    return updateApplication(id, userId, { status: 'failed', notes: e.message });
  }
}

const running = new Set();

/** One pass of the auto-apply agent for a single user. */
export async function runAgentForUser(userId) {
  if (running.has(userId)) return { skipped: true };
  running.add(userId);
  try {
    const [profile, { c: today }] = await Promise.all([getProfile(userId), db.get(`SELECT COUNT(*) AS c FROM applications
      WHERE user_id = ? AND method = 'auto' AND (created_at AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date`, userId)]);
    if (!profile) return { applied: 0 };
    const budget = Math.max(0, profile.daily_limit - today);
    if (!budget) return { applied: 0, reason: 'Daily limit reached' };
    const candidates = (await rankedJobsFor(userId, profile, { onlyNew: true, limit: 200 }))
      .filter((j) => j.match_score >= profile.min_match)
      .slice(0, budget);
    emit(userId, 'agent:status', { running: true, queued: candidates.length });
    for (const job of candidates) await applyToJob(userId, job.id, 'auto');
    return { applied: candidates.length };
  } finally {
    running.delete(userId);
    emit(userId, 'agent:status', { running: false });
  }
}

/**
 * "Apply to all saved jobs": for each saved job not applied to yet, tailors the resume and cover letter and applies,
 * one after another, with live progress. Returns how many were queued.
 */
export async function applySavedJobs(userId) {
  const jobs = await db.all(`SELECT s.job_id FROM saved_jobs s WHERE s.user_id = ?
    AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.user_id = s.user_id AND a.job_id = s.job_id) ORDER BY s.created_at`, userId);
  if (!jobs.length || running.has(userId)) return { queued: 0, busy: running.has(userId) };
  running.add(userId);
  (async () => {
    try {
      emit(userId, 'agent:status', { running: true, queued: jobs.length });
      for (const { job_id } of jobs) await applyToJob(userId, job_id, 'one-click').catch((e) => console.error('[apply-saved]', e.message));
    } finally {
      running.delete(userId);
      emit(userId, 'agent:status', { running: false });
    }
  })();
  return { queued: jobs.length };
}

/** Background loop: refresh jobs periodically and run the agent for every user with auto-apply on. */
const agentLoops = new WeakMap();
export function startAgent({ intervalMs = 60_000, syncEveryMs = process.env.SYNC_EVERY_MS === undefined || process.env.SYNC_EVERY_MS === '' ? 15 * 60_000 : Number(process.env.SYNC_EVERY_MS) } = {}) {
  let lastSync = 0;
  const state = { stopping: false, active: new Set() };
  const runTick = async () => {
    try {
      // SYNC_EVERY_MS=0 turns in-app syncing off (when a scheduled job such as the GitHub Action does it instead).
      if (syncEveryMs > 0 && Date.now() - lastSync > syncEveryMs) {
        lastSync = Date.now();
        // Keyword-based sources (Adzuna, JSearch, USAJOBS) search for the job titles users are targeting.
        const terms = [...new Set((await db.all('SELECT p.titles FROM profiles p JOIN users u ON u.id = p.user_id WHERE u.verified = 1')).flatMap((p) => csv(p.titles).map((t) => t.toLowerCase())))];
        if (state.stopping) return;
        const r = await syncJobs(terms);
        console.log(`[jobs] ${r.total} US jobs from ${r.sources} sources in ${r.seconds}s (+${r.added} new, ${r.updated} refreshed, ${r.removed} closed or expired)`, r.errors.length ? r.errors : '');
      }
      if (state.stopping) return;
      // Only verified accounts: an unverified sign-up must never trigger applications.
      for (const { user_id } of await db.all('SELECT p.user_id FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.auto_apply = 1 AND u.verified = 1')) {
        if (state.stopping) break;
        await runAgentForUser(user_id);
      }
    } catch (e) {
      console.error('[agent]', e);
    }
  };
  const tick = () => {
    if (state.stopping) return;
    const work = runTick().finally(() => state.active.delete(work));
    state.active.add(work);
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  agentLoops.set(timer, state);
  return timer;
}

/** Stop future ticks and finish background writes before the database is closed. */
export async function stopAgent(timer) {
  clearInterval(timer);
  const state = timer && agentLoops.get(timer);
  if (state) {
    state.stopping = true;
    await Promise.allSettled([...state.active]);
    agentLoops.delete(timer);
  }
  // Includes detached "apply saved jobs" work accepted just before HTTP shutdown.
  while (running.size) await new Promise((resolve) => setTimeout(resolve, 25));
}
