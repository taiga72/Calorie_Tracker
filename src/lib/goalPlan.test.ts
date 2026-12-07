import { afterEach, describe, expect, it } from 'vitest';
import { calorieGoalOn, exerciseCreditByDay, goalVaries, phaseOn, plannedGoalOn, proteinTarget, changePhaseGoalFrom, recordGoalChange, setExerciseCredit, weeklyTargetOn } from '@/lib/goalPlan';
import type { Settings } from '@/types';

const base: Settings = { calorieGoal: 2000, goalWeight: 70, weeklyWeightTarget: -0.4, weightUnit: 'kg', geminiApiKey: '' };
const withPrefs = (prefs: Settings['prefs']): Settings => ({ ...base, prefs });

describe('goal plan', () => {
  it('uses the base goal with no plan', () => {
    expect(calorieGoalOn(base, '2026-10-05')).toBe(2000);
    expect(goalVaries(base)).toBe(false);
  });

  it('switches phases on their start dates', () => {
    const s = withPrefs({
      phases: [
        { id: 'b', name: 'Maintain', start: '2026-11-01', calorieGoal: 2400, weeklyWeightTarget: 0 },
        { id: 'a', name: 'Cut', start: '2026-09-01', calorieGoal: 1800, weeklyWeightTarget: -0.5 },
      ],
    });
    expect(calorieGoalOn(s, '2026-08-31')).toBe(2000); // before any phase
    expect(phaseOn(s, '2026-10-15')?.name).toBe('Cut');
    expect(calorieGoalOn(s, '2026-10-15')).toBe(1800);
    expect(weeklyTargetOn(s, '2026-10-15')).toBe(-0.5);
    expect(calorieGoalOn(s, '2026-11-01')).toBe(2400);
    expect(weeklyTargetOn(s, '2026-12-01')).toBe(0);
    expect(goalVaries(s)).toBe(true);
  });

  it('adds weekday adjustments on top', () => {
    // Sunday first: +300 on Saturdays, −100 on Mondays.
    const s = withPrefs({ weekdayOffsets: [0, -100, 0, 0, 0, 0, 300] });
    expect(calorieGoalOn(s, '2026-10-03')).toBe(2300); // a Saturday
    expect(calorieGoalOn(s, '2026-10-05')).toBe(1900); // a Monday
    expect(calorieGoalOn(s, '2026-10-06')).toBe(2000);
  });

  it('never goes below a safe floor', () => {
    expect(calorieGoalOn(withPrefs({ weekdayOffsets: [-5000, 0, 0, 0, 0, 0, 0] }), '2026-10-04')).toBe(800);
  });

  it('works out protein per kg of body weight', () => {
    const s = withPrefs({ proteinPerKg: 1.8 });
    expect(proteinTarget(s, 80)).toBe(144);
    expect(proteinTarget(s, null)).toBeNull(); // no weigh-in, no fixed target
    expect(proteinTarget(base, 80)).toBeNull();
  });
});

describe('exercise credit', () => {
  afterEach(() => setExerciseCredit(new Map()));

  it('adds nothing when switched off', () => {
    expect(exerciseCreditByDay([{ date: '2026-10-10', calories: 400 }], 0).size).toBe(0);
    expect(exerciseCreditByDay([{ date: '2026-10-10', calories: 400 }], undefined).size).toBe(0);
  });

  it('adds the chosen share of each day\'s exercise to that day\'s goal', () => {
    const credit = exerciseCreditByDay([
      { date: '2026-10-10', calories: 300 },
      { date: '2026-10-10', calories: 101 },
      { date: '2026-10-11', calories: 200 },
    ], 0.5);
    expect(credit.get('2026-10-10')).toBe(201);
    expect(credit.get('2026-10-11')).toBe(100);
    setExerciseCredit(credit);
    const s = { calorieGoal: 2000, goalWeight: 70, weeklyWeightTarget: -0.5, weightUnit: 'kg' as const, geminiApiKey: '' };
    expect(calorieGoalOn(s, '2026-10-10')).toBe(2201);
    expect(plannedGoalOn(s, '2026-10-10')).toBe(2000);
    expect(calorieGoalOn(s, '2026-10-12')).toBe(2000);
  });
});

describe('changing the base goal', () => {
  const today = '2026-12-07';

  it('applies a new goal from today onwards, not to earlier days', () => {
    const next = recordGoalChange(base, { ...base, calorieGoal: 1600, weeklyWeightTarget: -0.7 }, today);
    expect(calorieGoalOn(next, '2026-12-06')).toBe(2000);
    expect(weeklyTargetOn(next, '2026-12-06')).toBe(-0.4);
    expect(calorieGoalOn(next, today)).toBe(1600);
    expect(weeklyTargetOn(next, today)).toBe(-0.7);
    expect(goalVaries(next)).toBe(true);
  });

  it('keeps the goal the day started with when it is changed again the same day', () => {
    const once = recordGoalChange(base, { ...base, calorieGoal: 1900 }, today);
    const twice = recordGoalChange(once, { ...once, calorieGoal: 1600 }, today);
    expect(calorieGoalOn(twice, '2026-12-06')).toBe(2000);
    expect(calorieGoalOn(twice, today)).toBe(1600);
    expect(twice.prefs?.goalHistory).toHaveLength(1);
  });

  it('keeps each earlier goal for its own days', () => {
    const first = recordGoalChange(base, { ...base, calorieGoal: 1800 }, '2026-11-20');
    const second = recordGoalChange(first, { ...first, calorieGoal: 1600 }, today);
    expect(calorieGoalOn(second, '2026-11-19')).toBe(2000);
    expect(calorieGoalOn(second, '2026-11-20')).toBe(1800);
    expect(calorieGoalOn(second, '2026-12-06')).toBe(1800);
    expect(calorieGoalOn(second, today)).toBe(1600);
  });

  it('undoing a change (restoring the earlier settings) leaves no trace', () => {
    const changed = recordGoalChange(base, { ...base, calorieGoal: 1600 }, today);
    const undone = recordGoalChange(changed, { calorieGoal: base.calorieGoal, prefs: base.prefs }, today);
    expect(calorieGoalOn(undone, '2026-12-06')).toBe(2000);
    expect(calorieGoalOn(undone, today)).toBe(2000);
    expect(undone.prefs?.goalHistory ?? []).toHaveLength(0);
  });

  it('records nothing when the goal is unchanged', () => {
    const next = recordGoalChange(base, { ...base, goalWeight: 65 }, today);
    expect(next.prefs?.goalHistory ?? []).toHaveLength(0);
  });

  it('still lets a goal phase decide the days it covers', () => {
    const s = withPrefs({ phases: [{ id: 'a', name: 'Cut', start: '2026-12-01', calorieGoal: 1700, weeklyWeightTarget: -0.5 }] });
    const next = recordGoalChange(s, { ...s, calorieGoal: 1600 }, today);
    expect(calorieGoalOn(next, '2026-12-03')).toBe(1700);
    expect(calorieGoalOn(next, '2026-11-30')).toBe(2000);
  });
});

describe('changing a phase goal', () => {
  const cut = { id: 'a', name: 'Cut', start: '2026-11-01', calorieGoal: 1800, weeklyWeightTarget: -0.5 };

  it('keeps the old goal for the phase days before today', () => {
    const s = withPrefs({ phases: [cut] });
    const next = withPrefs({ phases: changePhaseGoalFrom(s, 'a', 1600, '2026-12-07') });
    expect(calorieGoalOn(next, '2026-12-06')).toBe(1800);
    expect(calorieGoalOn(next, '2026-12-07')).toBe(1600);
    expect(phaseOn(next, '2026-12-07')?.name).toBe('Cut');
    expect(weeklyTargetOn(next, '2026-12-07')).toBe(-0.5);
  });

  it('changes the phase in place when it starts today', () => {
    const s = withPrefs({ phases: [{ ...cut, start: '2026-12-07' }] });
    const phases = changePhaseGoalFrom(s, 'a', 1600, '2026-12-07');
    expect(phases).toEqual([{ ...cut, start: '2026-12-07', calorieGoal: 1600 }]);
  });
});
