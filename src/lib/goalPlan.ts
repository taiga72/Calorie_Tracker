import type { GoalPhase, PastGoal, Settings } from '@/types';
import { fromKey } from '@/lib/dateUtils';
import { macroTargets } from '@/lib/macros';

/**
 * The calorie goal for a given day: the goal phase in effect then (cut,
 * maintenance, lean bulk…) or the base goal, plus that weekday's adjustment.
 * Everything that judges a day against "the goal" goes through here, so a
 * past day is judged by the goal it actually had.
 */

const MIN_DAY_GOAL = 800;

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Phases oldest first. */
export function sortedPhases(settings: Settings): GoalPhase[] {
  return [...(settings.prefs?.phases ?? [])].sort((a, b) => a.start.localeCompare(b.start));
}

/** The phase in effect on `dateKey`: the latest one that had started by then. */
export function phaseOn(settings: Settings, dateKey: string): GoalPhase | null {
  let current: GoalPhase | null = null;
  for (const p of sortedPhases(settings)) {
    if (p.start <= dateKey) current = p;
    else break;
  }
  return current;
}

/**
 * Settings after applying `patch`, with the old base goal kept for the days
 * before `today`, so a new goal applies from today onwards. A patch that
 * brings its own goal history (an undo restoring earlier settings) is
 * applied as it is.
 */
export function recordGoalChange(prev: Settings, patch: Partial<Settings>, today: string): Settings {
  const next = { ...prev, ...patch };
  if (prev.calorieGoal === next.calorieGoal && prev.weeklyWeightTarget === next.weeklyWeightTarget) return next;
  if ('prefs' in patch && patch.prefs?.goalHistory !== prev.prefs?.goalHistory) return next;
  const history = next.prefs?.goalHistory ?? [];
  // Changed again today: the days before today already have their goal.
  if (history.some((h) => h.until >= today)) return next;
  const past: PastGoal = { until: today, calorieGoal: prev.calorieGoal, weeklyWeightTarget: prev.weeklyWeightTarget };
  return { ...next, prefs: { ...next.prefs, goalHistory: [...history, past] } };
}

/** Phases after changing the goal of the phase in effect today, from today onwards. */
export function changePhaseGoalFrom(settings: Settings, phaseId: string, calorieGoal: number, today: string): GoalPhase[] {
  const phases = settings.prefs?.phases ?? [];
  const phase = phases.find((p) => p.id === phaseId);
  if (!phase) return phases;
  if (phase.start >= today) return phases.map((p) => (p.id === phaseId ? { ...p, calorieGoal } : p));
  // Started earlier: it keeps its goal until yesterday, and the same phase
  // carries on from today with the new one.
  return [...phases, { ...phase, id: `${phaseId}_${today}`, start: today, calorieGoal }];
}

/** The base goal entry for a day outside any phase: an earlier goal, if it changed since. */
function pastGoalOn(settings: Settings, dateKey: string): PastGoal | null {
  for (const h of settings.prefs?.goalHistory ?? []) if (dateKey < h.until) return h;
  return null;
}

/** The goal before any weekday adjustment. */
export function baseGoalOn(settings: Settings, dateKey: string): number {
  return phaseOn(settings, dateKey)?.calorieGoal ?? pastGoalOn(settings, dateKey)?.calorieGoal ?? settings.calorieGoal;
}

export function weekdayOffset(settings: Settings, dateKey: string): number {
  const offsets = settings.prefs?.weekdayOffsets;
  if (!offsets || offsets.length !== 7) return 0;
  return Math.round(offsets[fromKey(dateKey).getDay()] || 0);
}

/** The goal from the plan alone (phase + weekday), before any exercise credit. */
export function plannedGoalOn(settings: Settings, dateKey: string): number {
  return Math.max(MIN_DAY_GOAL, Math.round(baseGoalOn(settings, dateKey) + weekdayOffset(settings, dateKey)));
}

// kcal earned back by exercise, by day (Settings → exercise calories). Kept
// here, like the day-start hour, so every place that judges a day against
// its goal includes it; the store sets it from the workouts as they change.
let exerciseCredit: ReadonlyMap<string, number> = new Map();

export function setExerciseCredit(byDay: ReadonlyMap<string, number>): void {
  exerciseCredit = byDay;
}

export function exerciseCreditOn(dateKey: string): number {
  return exerciseCredit.get(dateKey) ?? 0;
}

/** kcal to add per day: the chosen share of each day's logged exercise. */
export function exerciseCreditByDay(workouts: { date: string; calories: number }[], share: number | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!share || share <= 0) return out;
  for (const w of workouts) out.set(w.date, (out.get(w.date) ?? 0) + w.calories);
  for (const [k, v] of out) out.set(k, Math.round(v * Math.min(share, 1)));
  return out;
}

export function calorieGoalOn(settings: Settings, dateKey: string): number {
  return plannedGoalOn(settings, dateKey) + exerciseCreditOn(dateKey);
}

export function weeklyTargetOn(settings: Settings, dateKey: string): number {
  return phaseOn(settings, dateKey)?.weeklyWeightTarget ?? pastGoalOn(settings, dateKey)?.weeklyWeightTarget ?? settings.weeklyWeightTarget;
}

/** Whether the goal can differ from day to day (for charts' goal line). */
export function goalVaries(settings: Settings): boolean {
  return (settings.prefs?.phases?.length ?? 0) > 0 || (settings.prefs?.goalHistory?.length ?? 0) > 0 || (settings.prefs?.weekdayOffsets ?? []).some((o) => o);
}

/** A function form, for code that judges many days. */
export function goalFor(settings: Settings): (dateKey: string) => number {
  return (dateKey) => calorieGoalOn(settings, dateKey);
}

/**
 * Protein target in grams: per kg of body weight when set (follows the
 * latest weigh-in), otherwise the fixed target from setup, if any.
 */
export function proteinTarget(settings: Settings, latestWeightKg?: number | null): number | null {
  const perKg = settings.prefs?.proteinPerKg;
  if (perKg && perKg > 0 && latestWeightKg && latestWeightKg > 0) return Math.round(latestWeightKg * perKg);
  return macroTargets(settings)?.protein ?? null;
}
