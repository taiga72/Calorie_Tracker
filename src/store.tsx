import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MealEntry, WeightEntry, Settings, Profile, DaySummary, PinnedMeal, Prefs, Workout } from '@/types';
import { storage, DEFAULT_SETTINGS, DEFAULT_PROFILE, type BackupPayload, type MealPhotos, type TableSync } from '@/lib/storage';
import { addDays, setDayStartHour, toKey, todayKey } from '@/lib/dateUtils';
import { unitToKg } from '@/lib/units';
import { exerciseCreditByDay, recordGoalChange, setExerciseCredit } from '@/lib/goalPlan';
import { findDuplicatePin } from '@/lib/pinnedMeals';
import { isDataUrl, photoStorageAvailable, photoToDataUrl, storeInlinePhotos } from '@/lib/photoStorage';
import {
  applyPending, describeOp, enqueue, isOnline, isRejection, loadOutbox, loadParked, loadSnapshot, saveOutbox, saveParked, saveSnapshot,
  type OutboxOp, type QueuedOp, type Snapshot, type SyncCursors,
} from '@/lib/offline';
import { useAuth } from '@/auth';

interface StoreValue {
  meals: MealEntry[];
  weights: WeightEntry[];
  settings: Settings;
  profile: Profile;
  pinned: PinnedMeal[];
  /** Newest first. */
  workouts: Workout[];
  /** False until the workouts table exists; workouts then stay on this device. */
  activitySyncEnabled: boolean;
  /** False until the pinned_meals table exists; pins then stay on this device. */
  pinsSyncEnabled: boolean;
  /** False until settings.prefs exists; personalization then stays on this device. */
  prefsSyncEnabled: boolean;
  loading: boolean;
  /** Logs a meal; returns its id (undefined when signed out). */
  addMeal: (m: Omit<MealEntry, 'id' | 'createdAt'>) => string | undefined;
  updateMeal: (id: string, patch: Partial<Omit<MealEntry, 'id' | 'createdAt'>>) => void;
  deleteMeal: (id: string) => void;
  logWeight: (value: number) => void; // value in display unit
  logWeightForDate: (value: number, dateKey: string) => void; // value in display unit
  deleteWeight: (dateKey: string) => void;
  updateSettings: (patch: Partial<Settings>) => void;
  /** Merges into settings.prefs (layout, goal plan, milestones, coach memory…). */
  updatePrefs: (patch: Partial<Prefs>) => void;
  updateProfile: (patch: Partial<Profile>) => void;
  /** Pins a meal; returns the existing pin instead when the same meal is already pinned. */
  pinMeal: (m: Omit<PinnedMeal, 'id' | 'createdAt'>) => { pin: PinnedMeal; alreadyPinned: boolean };
  unpinMeal: (id: string) => void;
  /** Renames/edits a pinned meal (name, type, nutrition). */
  updatePin: (id: string, patch: Partial<Omit<PinnedMeal, 'id' | 'createdAt'>>) => void;
  /** Puts a previously removed pin back exactly as it was (for undo). */
  restorePin: (pin: PinnedMeal) => void;
  /** Logs a workout; returns its id. */
  addWorkout: (w: Omit<Workout, 'id' | 'createdAt'>) => string | undefined;
  updateWorkout: (id: string, patch: Partial<Omit<Workout, 'id' | 'createdAt'>>) => void;
  deleteWorkout: (id: string) => void;
  /** Puts a deleted workout back exactly as it was (for undo). */
  restoreWorkout: (w: Workout) => void;
  clearAll: () => void;
  importBackup: (payload: BackupPayload) => void;
  exportBackup: () => BackupPayload;
  /**
   * The full backup, photos included: fetches any photos not loaded yet.
   * `missingPhotos` is true when some couldn't be fetched (e.g. offline).
   */
  prepareExport: () => Promise<{ payload: BackupPayload; missingPhotos: boolean }>;
  /** Loads photos for these meals if they haven't been yet (e.g. opening an older day). */
  loadPhotos: (mealIds: string[]) => Promise<boolean>;
  getDay: (dateKey: string) => DaySummary;
  syncError: string | null;
  dismissSyncError: () => void;
  /** A user-initiated refresh (pull-to-refresh, Retry) is in progress. */
  refreshing: boolean;
  /** A background sync (app reopened, back online) is in progress. */
  syncing: boolean;
  online: boolean;
  /** Changes saved on this device that haven't reached the server yet. */
  pendingCount: number;
  lastSyncedAt: number | null;
  /** Re-syncs with the server; resolves true when everything loaded. */
  refresh: () => Promise<boolean>;
}

const StoreContext = createContext<StoreValue | null>(null);

function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// A write rejected this many times while online is given up on, so one bad
// row can't block every change queued behind it forever.
const MAX_ATTEMPTS = 5;
const RETRY_INTERVAL_MS = 15_000;
// Returning to the app re-syncs, but not on every quick app switch.
const FOREGROUND_SYNC_MIN_GAP_MS = 30_000;
const SNAPSHOT_DEBOUNCE_MS = 800;
// Between full downloads, syncs fetch only what changed (see storage.syncMeals).
// A full one now and then is a safety net for anything a cursor could miss.
const FULL_SYNC_EVERY_MS = 12 * 60 * 60 * 1000;

const byCreatedDesc = <T extends { createdAt: number }>(xs: T[]) => xs.sort((a, b) => b.createdAt - a.createdAt);
const byDateAsc = <T extends { date: string }>(xs: T[]) => xs.sort((a, b) => a.date.localeCompare(b.date));

/**
 * One table's fresh list: the changed rows laid over what's already here,
 * minus anything no longer on the server. `null` from `sync` (no updated_at
 * column yet) means a plain full download with `get`.
 */
async function pullTable<T, L extends T[] | null>(
  sync: ((since: string | null) => Promise<TableSync<T> | null>) | undefined,
  get: () => Promise<L>,
  since: string | null,
  base: T[],
  keyOf: (x: T) => string,
  sort: (xs: T[]) => T[],
): Promise<{ list: T[] | L; cursor: string | null }> {
  const res = sync ? await sync(since) : null;
  if (!res) return { list: await get(), cursor: null };
  if (res.full || !res.keys) return { list: res.rows, cursor: res.cursor };
  const onServer = new Set(res.keys);
  const merged = new Map<string, T>();
  for (const x of base) if (onServer.has(keyOf(x))) merged.set(keyOf(x), x);
  for (const x of res.rows) merged.set(keyOf(x), x);
  return { list: sort([...merged.values()]), cursor: res.cursor };
}
// Photos for meals this recent are fetched in the background after each
// sync; older ones only when a day is opened (or for a backup export).
const RECENT_PHOTO_DAYS = 30;
// Moving older inline photos into Storage happens a few meals at a time, in
// the background, once per account per device until done.
const MIGRATION_BATCH = 20;
const MIGRATION_PAUSE_MS = 250;
const MIGRATION_START_DELAY_MS = 3000;
const migratedKey = (uid: string) => `calorie_tracker_photos_migrated_${uid}`;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Personalization is also kept on this device, so it survives even before
// the settings.prefs column exists on the server.
const LOCAL_PREFS_PREFIX = 'cc_prefs:';
function loadLocalPrefs(userId: string): Prefs | undefined {
  try {
    const raw = localStorage.getItem(LOCAL_PREFS_PREFIX + userId);
    return raw ? (JSON.parse(raw) as Prefs) : undefined;
  } catch {
    return undefined;
  }
}
function saveLocalPrefs(userId: string, prefs: Prefs): void {
  try {
    localStorage.setItem(LOCAL_PREFS_PREFIX + userId, JSON.stringify(prefs));
  } catch {
    // storage full or blocked
  }
}

function runOp(userId: string, op: OutboxOp): Promise<boolean> {
  switch (op.kind) {
    case 'insertMeal': return storage.insertMeal(userId, op.meal);
    case 'updateMeal': return storage.updateMeal(userId, op.id, op.patch);
    case 'deleteMeal': return storage.deleteMeal(userId, op.id);
    case 'upsertWeight': return storage.upsertWeight(userId, op.entry);
    case 'deleteWeight': return storage.deleteWeight(userId, op.date);
    case 'setSettings': return storage.setSettings(userId, op.settings);
    case 'setProfile': return storage.setProfile(userId, op.profile);
    case 'upsertPinned': return storage.upsertPinnedMeal(userId, op.pin);
    case 'deletePinned': return storage.deletePinnedMeal(userId, op.id);
    case 'upsertWorkout': return storage.upsertWorkout(userId, op.workout);
    case 'deleteWorkout': return storage.deleteWorkout(userId, op.id);
    // Anything else is a write from an older version (e.g. check-ins): nothing to send.
    default: return Promise.resolve(true);
  }
}

function emptyDay(date: string): DaySummary {
  return { date, meals: [], weight: undefined, totalCalories: 0, totalProtein: 0, totalCarbs: 0, totalFat: 0, totalFiber: 0 };
}

/** Day summaries by date, in one pass over the meals (kept in their list order). */
export function buildDayIndex(meals: MealEntry[], weights: WeightEntry[]): Map<string, DaySummary> {
  const days = new Map<string, DaySummary>();
  const dayOf = (date: string) => {
    let d = days.get(date);
    if (!d) { d = emptyDay(date); days.set(date, d); }
    return d;
  };
  for (const m of meals) {
    const d = dayOf(m.date);
    d.meals.push(m);
    d.totalCalories += m.calories;
    d.totalProtein += m.protein;
    d.totalCarbs += m.carbs;
    d.totalFat += m.fat;
    d.totalFiber += m.fiber;
  }
  for (const w of weights) {
    const d = dayOf(w.date);
    if (!d.weight) d.weight = w;
  }
  return days;
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user, status: authStatus } = useAuth();
  const userId = user?.id;
  // Until the session is confirmed, show the cache but don't talk to the
  // server: an unconfirmed (possibly signed-out) session would load an empty
  // account over the cache, and queued writes would be rejected.
  const canSync = authStatus === 'verified';
  const canSyncRef = useRef(canSync);
  canSyncRef.current = canSync;

  const [meals, setMeals] = useState<MealEntry[]>([]);
  const [weights, setWeights] = useState<WeightEntry[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  // Which day "today" is depends on the day-start hour; set it before any
  // child renders with these settings (idempotent, so safe during render).
  setDayStartHour(settings.prefs?.dayStartHour ?? 0);
  const [profile, setProfile] = useState<Profile>(DEFAULT_PROFILE);
  const [pinned, setPinned] = useState<PinnedMeal[]>([]);
  const [workouts, setWorkouts] = useState<Workout[]>([]);
  const [activitySyncEnabled, setActivitySyncEnabled] = useState(true);
  // Exercise calories earned back, for every goal check (see lib/goalPlan);
  // set during render, like the day-start hour, so children see it at once.
  const exerciseShare = settings.prefs?.exerciseCredit;
  const creditMap = useMemo(() => exerciseCreditByDay(workouts, exerciseShare), [workouts, exerciseShare]);
  setExerciseCredit(creditMap);
  const [pinsSyncEnabled, setPinsSyncEnabled] = useState(true);
  const [prefsSyncEnabled, setPrefsSyncEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [online, setOnline] = useState(isOnline);
  const [pendingCount, setPendingCount] = useState(0);

  const queue = useRef<QueuedOp[]>([]);
  const parked = useRef<QueuedOp[]>([]);
  const flushing = useRef<Promise<void> | null>(null);
  const syncInFlight = useRef<Promise<boolean> | null>(null);
  const lastSyncAttempt = useRef(0);
  // Latest state, for merging a partial load (one table failed) and for undo.
  const current = useRef<Snapshot>({ meals, weights, settings, profile, pinned, workouts });
  const cursors = useRef<SyncCursors | null>(null);
  current.current = { meals, weights, settings, profile, pinned, workouts };

  // Photos by meal id, kept apart from the meal list so a sync (which loads
  // meals without photos) never re-downloads them. A null entry means the
  // meal was checked and has none.
  const photos = useRef(new Map<string, MealPhotos | null>());
  const photosInFlight = useRef(new Set<string>());

  const rememberPhotos = useCallback((m: Pick<MealEntry, 'id' | 'imageData' | 'imageDatas'>) => {
    if (m.imageData || m.imageDatas?.length) photos.current.set(m.id, { id: m.id, imageData: m.imageData, imageDatas: m.imageDatas });
  }, []);

  const withPhotos = useCallback((list: MealEntry[]): MealEntry[] => list.map((m) => {
    const p = photos.current.get(m.id);
    return p ? { ...m, imageData: p.imageData, imageDatas: p.imageDatas } : m;
  }), []);

  const fetchPhotos = useCallback(async (uid: string, ids: string[]): Promise<boolean> => {
    const missing = ids.filter((id) => !photos.current.has(id) && !photosInFlight.current.has(id));
    if (missing.length === 0) return true;
    missing.forEach((id) => photosInFlight.current.add(id));
    try {
      const found = await storage.getMealPhotos(uid, missing);
      missing.forEach((id) => { if (!photos.current.has(id)) photos.current.set(id, null); });
      found.forEach((p) => photos.current.set(p.id, p));
      if (found.length > 0) {
        current.current = { ...current.current, meals: withPhotos(current.current.meals) };
        setMeals((prev) => withPhotos(prev));
      }
      return true;
    } catch {
      return false;
    } finally {
      missing.forEach((id) => photosInFlight.current.delete(id));
    }
  }, [withPhotos]);

  const migrating = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Older meals still carry their photos inline (that's what made loading
  // slow). Upload them to Storage and point the rows at the files. Stops at
  // the first failure (offline, no bucket yet) and picks up next launch.
  const migrateInlinePhotos = useCallback(async (uid: string) => {
    try {
      if (migrating.current || localStorage.getItem(migratedKey(uid))) return;
    } catch {
      return;
    }
    migrating.current = true;
    try {
      await pause(MIGRATION_START_DELAY_MS);
      if (!mounted.current) return;
      const ids = current.current.meals.map((m) => m.id);
      for (let i = 0; i < ids.length; i += MIGRATION_BATCH) {
        if (!mounted.current || !isOnline() || !canSyncRef.current || !photoStorageAvailable()) return;
        const rows = await storage.getMealPhotos(uid, ids.slice(i, i + MIGRATION_BATCH));
        for (const row of rows) {
          const list = row.imageDatas ?? (row.imageData ? [row.imageData] : []);
          if (!list.some(isDataUrl)) continue;
          const stored = await storeInlinePhotos(uid, list);
          if (!stored || !photoStorageAvailable()) return;
          if (!(await storage.replaceMealPhotos(uid, row.id, stored))) return;
        }
        await pause(MIGRATION_PAUSE_MS);
      }
      localStorage.setItem(migratedKey(uid), String(Date.now()));
    } catch {
      // Try again next launch.
    } finally {
      migrating.current = false;
    }
  }, []);

  const persistQueue = useCallback((uid: string, next: QueuedOp[]) => {
    queue.current = next;
    setPendingCount(next.length);
    if (!saveOutbox(uid, next)) {
      setSyncError("Couldn't store your change on this device — it'll only be kept while the app stays open.");
    }
  }, []);

  // Sends queued writes in order. A failure while offline just waits for the
  // connection; a failure while online is reported (and retried) so data never
  // quietly stops persisting while the UI still looks like it saved.
  const flush = useCallback((uid: string): Promise<void> => {
    if (flushing.current) return flushing.current;
    let finished = false;
    const sendAll = async () => {
      // The lock is released the moment sending ends — synchronously when
      // there was nothing to send (e.g. offline), not a microtask later — so a
      // write queued right after always starts a new flush instead of waiting
      // for the retry timer.
      try {
        let hadFailure = false;
        while (queue.current.length > 0 && isOnline() && canSyncRef.current) {
          const item = queue.current[0];
          storage.takeWriteError?.();
          const ok = await runOp(uid, item.op);
          if (ok) {
            persistQueue(uid, queue.current.filter((q) => q.qid !== item.qid));
            continue;
          }
          if (!isOnline()) break;
          const error = storage.takeWriteError?.() ?? null;
          // Refused by the server: it would fail the same way forever and hold
          // up everything queued after it, so it's set aside (kept on this
          // device and still shown) until Retry, and the reason is named.
          if (isRejection(error)) {
            parked.current = [...parked.current, { ...item, attempts: 0 }];
            saveParked(uid, parked.current);
            persistQueue(uid, queue.current.filter((q) => q.qid !== item.qid));
            setSyncError(`Couldn't save ${describeOp(item.op)} — the server didn't accept it (${error?.message ?? 'unknown error'}). It's kept on this device; Retry sends it again.`);
            continue;
          }
          // The sign-in expired (e.g. the app sat in the background): renew it
          // and send again right away.
          if (error?.status === 401 && !item.authRetried) {
            await storage.refreshAuth?.();
            persistQueue(uid, queue.current.map((q) => (q.qid === item.qid ? { ...q, authRetried: true } : q)));
            continue;
          }
          hadFailure = true;
          const attempts = item.attempts + 1;
          if (attempts >= MAX_ATTEMPTS) {
            persistQueue(uid, queue.current.filter((q) => q.qid !== item.qid));
            setSyncError(`Couldn't save ${describeOp(item.op)} after several tries — please re-enter it.`);
            continue;
          }
          persistQueue(uid, queue.current.map((q) => (q.qid === item.qid ? { ...q, attempts } : q)));
          setSyncError(`Couldn't save ${describeOp(item.op)} — check your connection. It'll retry automatically.`);
          break;
        }
        if (!hadFailure && queue.current.length === 0) {
          setSyncError((prev) => (prev?.includes("It'll retry automatically") ? null : prev));
        }
      } finally {
        finished = true;
        flushing.current = null;
      }
    };
    const run = sendAll();
    if (!finished) flushing.current = run;
    return run;
  }, [persistQueue]);

  const commit = useCallback((op: OutboxOp) => {
    if (!userId) return;
    persistQueue(userId, enqueue(queue.current, { qid: makeId(), op, attempts: 0 }));
    void flush(userId);
  }, [userId, flush, persistQueue]);

  const applySnapshot = useCallback((snap: Snapshot) => {
    current.current = snap;
    setMeals(snap.meals);
    setWeights(snap.weights);
    setSettings(snap.settings);
    setProfile(snap.profile);
    setPinned(snap.pinned);
    setWorkouts(snap.workouts);
  }, []);

  // Shared by the initial load, background syncs and pull-to-refresh: push
  // queued writes first, then pull, then lay any still-unsent writes on top.
  const loadAll = useCallback((uid: string): Promise<boolean> => {
    if (syncInFlight.current) return syncInFlight.current;
    const run = (async () => {
      lastSyncAttempt.current = Date.now();
      await flush(uid);
      const base = current.current;
      // Only what changed since the last sync, unless a full download is due.
      const prev = cursors.current;
      const incremental = !!prev && Date.now() - (prev.fullAt ?? 0) < FULL_SYNC_EVERY_MS;
      const since = (c: string | null | undefined) => (incremental ? c ?? null : null);
      const [mr, wr, s, p, pins, wkr] = await Promise.allSettled([
        pullTable(storage.syncMeals && ((x) => storage.syncMeals(uid, x)), () => storage.getMeals(uid), since(prev?.meals), base.meals, (x) => x.id, byCreatedDesc),
        pullTable(storage.syncWeights && ((x) => storage.syncWeights(uid, x)), () => storage.getWeights(uid), since(prev?.weights), base.weights, (x) => x.date, byDateAsc),
        storage.getSettings(uid),
        storage.getProfile(uid),
        storage.getPinnedMeals(uid),
        pullTable(storage.syncWorkouts && ((x) => storage.syncWorkouts(uid, x)), () => storage.getWorkouts(uid), since(prev?.workouts), base.workouts, (x) => x.id, byCreatedDesc),
      ]);
      const m = mr.status === 'fulfilled' ? { status: 'fulfilled' as const, value: mr.value.list } : mr;
      const w = wr.status === 'fulfilled' ? { status: 'fulfilled' as const, value: wr.value.list } : wr;
      const wk = wkr.status === 'fulfilled' ? { status: 'fulfilled' as const, value: wkr.value.list } : wkr;
      // A table that failed keeps its old cursor: its data here didn't change.
      const nextCursors: SyncCursors = {
        meals: mr.status === 'fulfilled' ? mr.value.cursor : prev?.meals ?? null,
        weights: wr.status === 'fulfilled' ? wr.value.cursor : prev?.weights ?? null,
        workouts: wkr.status === 'fulfilled' ? wkr.value.cursor : prev?.workouts ?? null,
        fullAt: incremental ? prev?.fullAt : mr.status === 'fulfilled' && wr.status === 'fulfilled' && wkr.status === 'fulfilled' ? Date.now() : prev?.fullAt,
      };
      base.meals.forEach(rememberPhotos);
      const failed: string[] = [];
      const next: Snapshot = { ...base };
      if (m.status === 'fulfilled') next.meals = withPhotos(m.value); else failed.push('meals');
      if (w.status === 'fulfilled') next.weights = w.value; else failed.push('weight history');
      if (s.status === 'fulfilled') {
        // Without the prefs column (or before the first save), fall back to
        // the copy kept on this device.
        next.settings = s.value.prefs ? s.value : { ...s.value, prefs: loadLocalPrefs(uid) ?? base.settings.prefs };
        setPrefsSyncEnabled(storage.prefsSyncAvailable?.() ?? true);
      } else {
        failed.push('settings');
      }
      if (p.status === 'fulfilled') next.profile = p.value; else failed.push('profile');
      if (pins.status === 'fulfilled') {
        setPinsSyncEnabled(pins.value !== null);
        if (pins.value !== null) next.pinned = pins.value;
      } else {
        failed.push('pinned meals');
      }
      // Without the table yet, the copies on this device (in the cache) stay.
      if (wk.status === 'fulfilled') {
        setActivitySyncEnabled(wk.value !== null);
        if (wk.value !== null) next.workouts = wk.value;
      } else {
        failed.push('workouts');
      }
      applySnapshot(applyPending(next, [...parked.current, ...queue.current]));
      cursors.current = nextCursors;
      // Thumbnails for recent meals arrive shortly after, without holding up
      // the data itself.
      const recentFrom = toKey(addDays(new Date(), -RECENT_PHOTO_DAYS));
      void fetchPhotos(uid, next.meals.filter((meal) => meal.date >= recentFrom).map((meal) => meal.id));
      if (failed.length === 0) {
        setSyncError((prev) => (prev?.startsWith("Couldn't load") ? null : prev));
        setLastSyncedAt(Date.now());
        void migrateInlinePhotos(uid);
        return true;
      }
      // Offline is expected, not an error: the offline pill already says so.
      if (isOnline()) setSyncError(`Couldn't load your ${failed.join(', ')} — check your connection and reload.`);
      return false;
    })();
    syncInFlight.current = run;
    return run.finally(() => { syncInFlight.current = null; });
  }, [flush, applySnapshot, rememberPhotos, withPhotos, fetchPhotos, migrateInlinePhotos]);

  // StoreProvider is only mounted once a user is signed in (see App.tsx), but
  // guard against a transient render before that so hooks stay unconditional.
  useEffect(() => {
    if (!userId) return;
    queue.current = loadOutbox(userId);
    parked.current = loadParked(userId);
    setPendingCount(queue.current.length);
    // The last known state opens the app instantly (and offline); the server
    // copy replaces it as soon as it arrives.
    const cached = loadSnapshot(userId);
    cursors.current = cached?.cursors ?? null;
    if (cached) applySnapshot(applyPending(cached, [...parked.current, ...queue.current]));
    setLoading(!cached);
  }, [userId, applySnapshot]);

  useEffect(() => {
    if (!userId || !canSync) return;
    let active = true;
    setSyncing(true);
    loadAll(userId).then(() => {
      if (!active) return;
      setLoading(false);
      setSyncing(false);
    });
    return () => { active = false; };
  }, [userId, canSync, loadAll]);

  // No connection to confirm the session: carry on with what's cached.
  useEffect(() => {
    if (authStatus === 'offline') setLoading(false);
  }, [authStatus]);

  // Cache what's on screen for the next (possibly offline) launch.
  useEffect(() => {
    if (!userId || loading) return;
    const t = setTimeout(() => saveSnapshot(userId, { meals, weights, settings, profile, pinned, workouts }, cursors.current), SNAPSHOT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [userId, loading, meals, weights, settings, profile, pinned, workouts, lastSyncedAt]);

  // Auto-sync: when the app comes back to the foreground or the connection
  // returns, push queued changes and pull anything changed on other devices.
  useEffect(() => {
    if (!userId || !canSync) return;
    const backgroundSync = () => {
      setSyncing(true);
      void loadAll(userId).finally(() => setSyncing(false));
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastSyncAttempt.current < FOREGROUND_SYNC_MIN_GAP_MS) return;
      backgroundSync();
    };
    const onOnline = () => { setOnline(true); backgroundSync(); };
    const onOffline = () => setOnline(false);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [userId, canSync, loadAll]);

  // While changes are waiting and we seem to be online, keep retrying.
  useEffect(() => {
    if (!userId || !canSync || pendingCount === 0 || !online) return;
    const id = setInterval(() => { void flush(userId); }, RETRY_INTERVAL_MS);
    return () => clearInterval(id);
  }, [userId, canSync, pendingCount, online, flush]);

  const loadPhotos = useCallback<StoreValue['loadPhotos']>(
    (mealIds) => (userId ? fetchPhotos(userId, mealIds) : Promise.resolve(false)),
    [userId, fetchPhotos],
  );

  // Each day's meals and totals, worked out once per change instead of
  // scanning every meal on each lookup (the calendar alone asks for 42 days).
  const dayIndex = useMemo(() => buildDayIndex(meals, weights), [meals, weights]);

  const value = useMemo<StoreValue>(() => {
    const addMeal: StoreValue['addMeal'] = (m) => {
      if (!userId) return;
      const entry: MealEntry = { ...m, id: makeId(), createdAt: Date.now() };
      rememberPhotos(entry);
      setMeals((prev) => [entry, ...prev]);
      commit({ kind: 'insertMeal', meal: entry });
      return entry.id;
    };

    const deleteMeal: StoreValue['deleteMeal'] = (id) => {
      if (!userId) return;
      setMeals((prev) => prev.filter((m) => m.id !== id));
      commit({ kind: 'deleteMeal', id });
    };

    const updateMeal: StoreValue['updateMeal'] = (id, patch) => {
      if (!userId) return;
      if (patch.imageData !== undefined || patch.imageDatas !== undefined) {
        rememberPhotos({ id, imageData: patch.imageData, imageDatas: patch.imageDatas });
      }
      setMeals((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));
      commit({ kind: 'updateMeal', id, patch });
    };

    // Bulk replace/wipe operations go straight to the server (they're not
    // something to replay later) and supersede anything still queued.
    const clearAll: StoreValue['clearAll'] = () => {
      if (!userId) return;
      persistQueue(userId, []);
      parked.current = [];
      saveParked(userId, []);
      photos.current.clear();
      cursors.current = null;
      setMeals([]);
      setWeights([]);
      setSettings(DEFAULT_SETTINGS);
      setProfile(DEFAULT_PROFILE);
      setPinned([]);
      setWorkouts([]);
      void storage.clearAll(userId).then((ok) => {
        if (!ok) setSyncError("Couldn't save the reset — check your connection and try again.");
      });
    };

    const importBackup: StoreValue['importBackup'] = (payload) => {
      if (!userId) return;
      // Older backups have no workouts or pins: those stay as they are.
      const keep = new Set<string>();
      if (!payload.pinned) { keep.add('upsertPinned'); keep.add('deletePinned'); }
      if (!payload.workouts) { keep.add('upsertWorkout'); keep.add('deleteWorkout'); }
      persistQueue(userId, queue.current.filter((q) => keep.has(q.op.kind)));
      parked.current = parked.current.filter((q) => keep.has(q.op.kind));
      saveParked(userId, parked.current);
      const nextSettings = { ...DEFAULT_SETTINGS, ...payload.settings };
      const nextProfile = { ...DEFAULT_PROFILE, ...payload.profile };
      photos.current.clear();
      cursors.current = null;
      (payload.meals ?? []).forEach(rememberPhotos);
      setMeals(payload.meals ?? []);
      setWeights(payload.weights ?? []);
      setSettings(nextSettings);
      setProfile(nextProfile);
      if (payload.workouts) setWorkouts(payload.workouts);
      if (payload.pinned) setPinned(payload.pinned);
      void storage.importBackup(userId, payload).then((ok) => {
        if (!ok) setSyncError("Couldn't save the imported backup — check your connection and try again.");
      });
    };

    const exportBackup: StoreValue['exportBackup'] = () => ({
      version: 1,
      exportedAt: new Date().toISOString(),
      meals,
      weights,
      settings,
      profile,
      workouts,
      pinned,
    });

    // Backups embed photos as data URLs, exactly as before, so they restore
    // anywhere: stored photos are downloaded back into the file.
    const prepareExport: StoreValue['prepareExport'] = async () => {
      let ok = await loadPhotos(current.current.meals.map((m) => m.id));
      const meals: MealEntry[] = [];
      for (const m of current.current.meals) {
        const list = m.imageDatas ?? (m.imageData ? [m.imageData] : []);
        if (list.every(isDataUrl)) { meals.push(m); continue; }
        const embedded = await Promise.all(list.map(async (src) => (await photoToDataUrl(src)) ?? src));
        if (embedded.some((src) => !isDataUrl(src))) ok = false;
        meals.push({ ...m, imageData: undefined, imageDatas: embedded });
      }
      return { payload: { ...exportBackup(), meals }, missingPhotos: !ok };
    };

    const putWeight = (displayValue: number, dateKey: string) => {
      if (!userId) return;
      const kg = unitToKg(displayValue, settings.weightUnit);
      const entry: WeightEntry = { date: dateKey, weight: kg, createdAt: Date.now() };
      setWeights((prev) => {
        const filtered = prev.filter((w) => w.date !== dateKey);
        return [...filtered, entry].sort((a, b) => a.date.localeCompare(b.date));
      });
      commit({ kind: 'upsertWeight', entry });
    };

    const logWeight: StoreValue['logWeight'] = (displayValue) => putWeight(displayValue, todayKey());
    const logWeightForDate: StoreValue['logWeightForDate'] = (displayValue, dateKey) => putWeight(displayValue, dateKey);

    const deleteWeight: StoreValue['deleteWeight'] = (dateKey) => {
      if (!userId) return;
      setWeights((prev) => prev.filter((w) => w.date !== dateKey));
      commit({ kind: 'deleteWeight', date: dateKey });
    };

    const updateSettings: StoreValue['updateSettings'] = (patch) => {
      if (!userId) return;
      const prev = current.current.settings;
      // A new goal applies from today onwards; earlier days keep theirs.
      const next = recordGoalChange(prev, patch, todayKey());
      current.current = { ...current.current, settings: next };
      setSettings(next);
      if (next.prefs !== prev.prefs && next.prefs) saveLocalPrefs(userId, next.prefs);
      commit({ kind: 'setSettings', settings: next });
    };

    const updatePrefs: StoreValue['updatePrefs'] = (patch) => {
      updateSettings({ prefs: { ...current.current.settings.prefs, ...patch } });
    };

    const updateProfile: StoreValue['updateProfile'] = (patch) => {
      if (!userId) return;
      const next = { ...current.current.profile, ...patch };
      current.current = { ...current.current, profile: next };
      setProfile(next);
      commit({ kind: 'setProfile', profile: next });
    };

    const pinMeal: StoreValue['pinMeal'] = (m) => {
      const existing = findDuplicatePin(current.current.pinned, m);
      if (existing) return { pin: existing, alreadyPinned: true };
      const pin: PinnedMeal = { ...m, id: makeId(), createdAt: Date.now() };
      current.current = { ...current.current, pinned: [pin, ...current.current.pinned] };
      setPinned((prev) => [pin, ...prev]);
      commit({ kind: 'upsertPinned', pin });
      return { pin, alreadyPinned: false };
    };

    const unpinMeal: StoreValue['unpinMeal'] = (id) => {
      current.current = { ...current.current, pinned: current.current.pinned.filter((p) => p.id !== id) };
      setPinned((prev) => prev.filter((p) => p.id !== id));
      commit({ kind: 'deletePinned', id });
    };

    const updatePin: StoreValue['updatePin'] = (id, patch) => {
      const existing = current.current.pinned.find((p) => p.id === id);
      if (!existing) return;
      const pin: PinnedMeal = { ...existing, ...patch };
      current.current = { ...current.current, pinned: current.current.pinned.map((p) => (p.id === id ? pin : p)) };
      setPinned((prev) => prev.map((p) => (p.id === id ? pin : p)));
      commit({ kind: 'upsertPinned', pin });
    };

    const restorePin: StoreValue['restorePin'] = (pin) => {
      setPinned((prev) => [...prev.filter((p) => p.id !== pin.id), pin].sort((a, b) => b.createdAt - a.createdAt));
      commit({ kind: 'upsertPinned', pin });
    };

    const addWorkout: StoreValue['addWorkout'] = (w) => {
      if (!userId) return;
      const workout: Workout = { ...w, id: makeId(), createdAt: Date.now() };
      current.current = { ...current.current, workouts: [workout, ...current.current.workouts] };
      setWorkouts((prev) => [workout, ...prev]);
      commit({ kind: 'upsertWorkout', workout });
      return workout.id;
    };

    const updateWorkout: StoreValue['updateWorkout'] = (id, patch) => {
      const existing = current.current.workouts.find((w) => w.id === id);
      if (!existing) return;
      const workout: Workout = { ...existing, ...patch };
      current.current = { ...current.current, workouts: current.current.workouts.map((w) => (w.id === id ? workout : w)) };
      setWorkouts((prev) => prev.map((w) => (w.id === id ? workout : w)));
      commit({ kind: 'upsertWorkout', workout });
    };

    const deleteWorkout: StoreValue['deleteWorkout'] = (id) => {
      current.current = { ...current.current, workouts: current.current.workouts.filter((w) => w.id !== id) };
      setWorkouts((prev) => prev.filter((w) => w.id !== id));
      commit({ kind: 'deleteWorkout', id });
    };

    const restoreWorkout: StoreValue['restoreWorkout'] = (workout) => {
      setWorkouts((prev) => [...prev.filter((w) => w.id !== workout.id), workout].sort((a, b) => b.createdAt - a.createdAt));
      commit({ kind: 'upsertWorkout', workout });
    };

    const getDay: StoreValue['getDay'] = (dateKey) => dayIndex.get(dateKey) ?? emptyDay(dateKey);

    const dismissSyncError: StoreValue['dismissSyncError'] = () => setSyncError(null);

    const refresh: StoreValue['refresh'] = async () => {
      if (!userId) return false;
      // Writes the server refused before get another try (the cause may have
      // been fixed since), ahead of anything queued after them.
      if (parked.current.length > 0) {
        const retry = parked.current;
        parked.current = [];
        saveParked(userId, []);
        persistQueue(userId, [...retry, ...queue.current]);
        setSyncError(null);
      }
      setRefreshing(true);
      const ok = await loadAll(userId);
      setRefreshing(false);
      return ok;
    };

    return {
      meals, weights, settings, profile, pinned, workouts, activitySyncEnabled, pinsSyncEnabled, prefsSyncEnabled, loading,
      addMeal, updateMeal, deleteMeal,
      logWeight, logWeightForDate, deleteWeight,
      updateSettings, updatePrefs, updateProfile,
      pinMeal, unpinMeal, updatePin, restorePin,
      addWorkout, updateWorkout, deleteWorkout, restoreWorkout,
      clearAll, importBackup, exportBackup, prepareExport, loadPhotos, getDay,
      syncError, dismissSyncError,
      refreshing, syncing, online, pendingCount, lastSyncedAt, refresh,
    };
  }, [meals, weights, dayIndex, settings, profile, pinned, workouts, activitySyncEnabled, pinsSyncEnabled, prefsSyncEnabled, loading, userId, syncError, refreshing, syncing, online, pendingCount, lastSyncedAt, loadAll, commit, persistQueue, rememberPhotos, loadPhotos]);

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore must be used within StoreProvider');
  return ctx;
}
