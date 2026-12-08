import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  XCircle,
  Sparkles,
  Loader2,
  Users,
  RotateCcw,
  Send,
  ArrowUp,
  ArrowDown,
  Minus,
  Plus,
  Trash2,
  Check,
  Timer,
  Play,
  Pause,
  Target,
  Layers,
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  BookOpen,
  Search,
  X,
} from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  ApiFetchError,
  errorNeedsReload,
  fetchApiAuthenticated,
  reloadAppFresh,
  stripCahierForTextApi,
} from '../lib/apiClient';
import {
  clearActiveQcmResume,
  clearLocalQcmDraft,
  countNonEmptyAnswers,
  formatQcmRemainingTime,
  getCachedQcmAttempts,
  getLocalQcmDraft,
  getSelectedQcmForLesson,
  isQcmExpired,
  purgeQcmFromLocalCache,
  saveActiveQcmResume,
  saveCachedQcmAttempts,
  saveLocalQcmDraft,
  setSelectedQcmForLesson,
  type ActiveQcmResumeInfo,
} from '../lib/offlineCache';
import { sortLessonsGroupedSmart } from '../lib/lessonSort';
import { getModuleCover, splitModuleTitle } from '../constants/moduleCovers';
import { ModuleCoverBackdrop } from './ModuleCoverBackdrop';
import type {
  CahierData,
  CahierSection,
  LessonDocument,
  ModuleItem,
  QcmAttemptDocument,
  QcmDifficulty,
  QcmDocument,
  QcmFormat,
  QcmQuestion,
} from '../types/cahier';

interface QcmWorkspaceProps {
  roomId: string;
  user: User;
  modules?: ModuleItem[];
  lessons: LessonDocument[];
  selectedModuleId?: string;
  onSelectModule?: (moduleId: string) => void;
  activeLesson: LessonDocument | null;
  onSelectLesson: (lessonId: string) => void;
  qcms: QcmDocument[];
  preferredQcmId?: string;
  onResumeStateChange?: () => void;
  inProgressQcm?: ActiveQcmResumeInfo | null;
  onResumeInProgressQcm?: (info: ActiveQcmResumeInfo) => void;
}

const FORMAT_LABELS: Record<QcmFormat, string> = {
  single_choice: 'Choix unique (QCU)',
  multiple_choice: 'Choix multiples (QCM)',
  true_false: 'Vrai / Faux',
  clinical_case: 'Cas pratique / Exercice',
  mixed: 'Mixte (Varié)',
};

const DIFFICULTY_OPTIONS: { key: QcmDifficulty; label: string }[] = [
  { key: 'facile', label: 'Facile' },
  { key: 'moyen', label: 'Moyen' },
  { key: 'difficile', label: 'Examen' },
];

const DIFFICULTY_LABELS: Record<QcmDifficulty, string> = {
  facile: 'Facile',
  moyen: 'Moyen',
  difficile: 'Examen',
};

const MIN_QCM_COUNT = 1;
const MAX_QCM_COUNT = 30;
const QCM_COUNT_PRESETS = [5, 10, 15, 20, 30] as const;

function clampQcmCount(n: number): number {
  return Math.max(MIN_QCM_COUNT, Math.min(MAX_QCM_COUNT, Math.round(n)));
}

function normalizeAsciiDigits(raw: string): string {
  return raw
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/\D+/g, '');
}

function arraysEqual(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.every((v, idx) => v === sb[idx]);
}

function formatScoreOn20(correct: number, total: number): string {
  if (total <= 0) return '0';
  const raw = (correct / total) * 20;
  const rounded = Math.round(raw * 100) / 100;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2).replace(/\.?0+$/, '');
}

function formatTimerClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildModuleCompositeCahier(
  moduleName: string,
  moduleLessons: LessonDocument[]
): CahierData {
  const maxTotalChars = 24000;
  const perLessonBudget = Math.max(
    1200,
    Math.floor(maxTotalChars / Math.max(1, moduleLessons.length))
  );
  const combinedSections: CahierSection[] = [];

  for (const lesson of moduleLessons) {
    const shortLessonTitle = lesson.title.trim().slice(0, 55);
    let lessonChars = 0;

    for (const sec of lesson.cahierData.sections) {
      if (lessonChars >= perLessonBudget) break;

      const frenchText = sec.frenchBlocks
        .map((b) => b.runs.map((r) => r.text).join(''))
        .join('\n')
        .trim();
      const darijaText = (sec.darijaLines?.map((l) => l.text) || sec.darijaParagraphs)
        .join('\n')
        .trim();

      const remaining = perLessonBudget - lessonChars;
      const clippedFrench = frenchText.slice(0, remaining);
      lessonChars += clippedFrench.length;

      combinedSections.push({
        id: `${lesson.id}_${sec.id}`,
        kind: sec.kind,
        frenchTitle: `[${shortLessonTitle}] ${sec.frenchTitle}`.slice(0, 140),
        darijaTitle: sec.darijaTitle,
        frenchBlocks: clippedFrench
          ? [{ runs: [{ text: clippedFrench, color: 'black' }] }]
          : [],
        darijaParagraphs: !clippedFrench && darijaText ? [darijaText.slice(0, remaining)] : [],
      });
    }
  }

  return {
    lessonTitle: `Module : ${moduleName}`.slice(0, 180),
    subject: moduleName.slice(0, 140),
    sections: combinedSections,
    reviewAudit: {
      pass1Completeness: '',
      pass2FrenchAndColors: '',
      pass3DarijaAndNumerals: '',
      addedMissingItemsCount: 0,
    },
  };
}

function normalizeQcmSearch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .toLowerCase()
    .trim();
}

function lessonBelongsToModule(lesson: LessonDocument, mod: ModuleItem): boolean {
  return (
    lesson.moduleId === mod.id ||
    (!lesson.moduleId &&
      (lesson.subject || '').trim().toLowerCase() === mod.name.trim().toLowerCase())
  );
}

function qcmBelongsToModule(
  qcm: QcmDocument,
  mod: ModuleItem,
  modLessons: LessonDocument[]
): boolean {
  const modNameLower = mod.name.trim().toLowerCase();
  if (qcm.lessonTitle.startsWith('Module : ')) {
    return (
      modLessons.some((l) => l.id === qcm.lessonId) ||
      qcm.lessonTitle.slice(9).trim().toLowerCase() === modNameLower
    );
  }
  return modLessons.some((l) => l.id === qcm.lessonId);
}

export const QcmWorkspace: React.FC<QcmWorkspaceProps> = ({
  roomId,
  user,
  modules = [],
  lessons,
  selectedModuleId = '',
  onSelectModule,
  activeLesson,
  onSelectLesson,
  qcms,
  preferredQcmId,
  onResumeStateChange,
  inProgressQcm,
  onResumeInProgressQcm,
}) => {
  const [qcmSearch, setQcmSearch] = useState<string>('');
  const [count, setCount] = useState<number>(10);
  const [countInput, setCountInput] = useState<string>('10');
  const orderedLessons = useMemo(() => sortLessonsGroupedSmart(lessons), [lessons]);
  const [format, setFormat] = useState<QcmFormat>('single_choice');
  const [difficulty, setDifficulty] = useState<QcmDifficulty>('moyen');
  const [quizScope, setQuizScope] = useState<'lesson' | 'module'>('lesson');
  const [generating, setGenerating] = useState(false);
  const [genStage, setGenStage] = useState<string>('');
  const [genError, setGenError] = useState<string | null>(null);
  const [genNeedsReload, setGenNeedsReload] = useState(false);

  // QCM management & review/drill/timer states
  const [confirmDeleteQcmId, setConfirmDeleteQcmId] = useState<string>('');
  const [deletingQcmId, setDeletingQcmId] = useState<string>('');
  const [reviewFilter, setReviewFilter] = useState<'all' | 'missed' | 'correct'>('all');
  const [drillMode, setDrillMode] = useState<boolean>(false);
  const [drillAnswers, setDrillAnswers] = useState<Record<number, number[]>>({});
  const [drillChecked, setDrillChecked] = useState<Record<number, boolean>>({});

  // Optional exam countdown timer (Chrono)
  const [timerChoice, setTimerChoice] = useState<'auto' | 10 | 15 | 20 | 30>('auto');
  const [timerSecondsLeft, setTimerSecondsLeft] = useState<number | null>(null);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [timerExpired, setTimerExpired] = useState<boolean>(false);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const applyCount = (next: number) => {
    const clamped = clampQcmCount(next);
    setCount(clamped);
    setCountInput(String(clamped));
    return clamped;
  };

  const commitCountInput = (): number => {
    const digits = normalizeAsciiDigits(countInput);
    if (!digits) {
      setCountInput(String(count));
      return count;
    }
    const parsed = Number.parseInt(digits, 10);
    if (!Number.isFinite(parsed)) {
      setCountInput(String(count));
      return count;
    }
    return applyCount(parsed);
  };

  const handleCountInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const digits = normalizeAsciiDigits(e.target.value).slice(0, 3);
    setCountInput(digits);
    if (!digits) return;
    const parsed = Number.parseInt(digits, 10);
    if (Number.isFinite(parsed) && parsed >= MIN_QCM_COUNT && parsed <= MAX_QCM_COUNT) {
      setCount(parsed);
    }
  };

  const stepCount = (delta: number) => {
    const digits = normalizeAsciiDigits(countInput);
    const base = digits ? Number.parseInt(digits, 10) : count;
    applyCount((Number.isFinite(base) ? base : count) + delta);
  };

  const [selectedQcmId, setSelectedQcmId] = useState<string>('');
  const [attempts, setAttempts] = useState<QcmAttemptDocument[]>([]);
  const [resumedBanner, setResumedBanner] = useState<boolean>(false);
  const qcmTopRef = useRef<HTMLDivElement | null>(null);
  const submitCardRef = useRef<HTMLDivElement | null>(null);
  const questionRefs = useRef<Record<number, HTMLDivElement | null>>({});

  // Refs for race-safe optimistic persistence & one-time auto-scroll on resume
  const serverDocExistsRef = useRef<boolean>(false);
  const latestAnswersRef = useRef<Record<string, number[]>>({});
  const pendingWriteCountRef = useRef<number>(0);
  const retakingRef = useRef<boolean>(false);
  const syncedDraftForQcmRef = useRef<string>('');
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const autoScrolledQcmRef = useRef<string>('');
  const userInteractedQcmRef = useRef<string>('');
  const onResumeChangeRef = useRef(onResumeStateChange);
  onResumeChangeRef.current = onResumeStateChange;

  const { activeModuleName, activeModuleLessons, activeModuleLessonIds } = useMemo(() => {
    if (!activeLesson) {
      return {
        activeModuleName: '',
        activeModuleLessons: [] as LessonDocument[],
        activeModuleLessonIds: new Set<string>(),
      };
    }

    const matchedModule = modules.find(
      (m) =>
        m.id === activeLesson.moduleId ||
        (!activeLesson.moduleId &&
          m.name.trim().toLowerCase() === (activeLesson.subject || '').trim().toLowerCase())
    );

    const modName = matchedModule?.name || activeLesson.subject || 'Module';
    const rawList = matchedModule
      ? orderedLessons.filter(
          (l) =>
            l.moduleId === matchedModule.id ||
            (!l.moduleId &&
              (l.subject || '').trim().toLowerCase() === matchedModule.name.trim().toLowerCase())
        )
      : orderedLessons.filter(
          (l) =>
            (l.subject || '').trim().toLowerCase() ===
            (activeLesson.subject || '').trim().toLowerCase()
        );

    const list = rawList.length > 0 ? rawList : [activeLesson];
    return {
      activeModuleName: modName,
      activeModuleLessons: list,
      activeModuleLessonIds: new Set(list.map((l) => l.id)),
    };
  }, [activeLesson, modules, orderedLessons]);

  // Reset scope to lesson if active module only has 1 lesson
  useEffect(() => {
    if (activeModuleLessons.length < 2 && quizScope === 'module') {
      setQuizScope('lesson');
    }
  }, [activeModuleLessons.length, quizScope]);

  const freshAllQcms = useMemo(
    () => qcms.filter((q) => !isQcmExpired(q, nowTick)),
    [qcms, nowTick]
  );

  const lessonQcms = useMemo(() => {
    if (!activeLesson) return freshAllQcms;
    const modNameLower = activeModuleName.trim().toLowerCase();
    return freshAllQcms.filter((q) => {
      if (q.lessonId === activeLesson.id) return true;
      if (q.lessonTitle.startsWith('Module : ')) {
        if (activeModuleLessonIds.has(q.lessonId)) return true;
        return q.lessonTitle.slice(9).trim().toLowerCase() === modNameLower;
      }
      return false;
    });
  }, [activeLesson, freshAllQcms, activeModuleLessonIds, activeModuleName]);

  const [showGenerator, setShowGenerator] = useState<boolean>(() => lessonQcms.length === 0);
  const lastLessonForCollapseRef = useRef<string>(activeLesson?.id || '');
  const prevLessonQcmCountRef = useRef<number>(lessonQcms.length);
  const userOpenedGeneratorRef = useRef<boolean>(false);
  const pendingSelectIntentRef = useRef<{
    lessonId: string;
    qcmId?: string;
    openGenerator?: boolean;
    scope?: 'lesson' | 'module';
  } | null>(null);

  useEffect(() => {
    const currentId = activeLesson?.id || '';
    const countNow = lessonQcms.length;
    if (currentId !== lastLessonForCollapseRef.current) {
      lastLessonForCollapseRef.current = currentId;
      prevLessonQcmCountRef.current = countNow;

      const intent = pendingSelectIntentRef.current;
      if (intent && intent.lessonId === currentId) {
        pendingSelectIntentRef.current = null;
        if (intent.scope) {
          setQuizScope(intent.scope);
        }
        if (intent.qcmId) {
          setSelectedQcmId(intent.qcmId);
        }
        const openGen = Boolean(intent.openGenerator);
        userOpenedGeneratorRef.current = openGen;
        if (!generating) {
          setShowGenerator(openGen);
        }
        return;
      }

      userOpenedGeneratorRef.current = false;
      if (!generating) {
        setShowGenerator(countNow === 0);
      }
      return;
    }
    const prevCount = prevLessonQcmCountRef.current;
    prevLessonQcmCountRef.current = countNow;
    if (countNow === 0 && !showGenerator) {
      setShowGenerator(true);
    } else if (prevCount === 0 && countNow > 0 && !userOpenedGeneratorRef.current && !generating) {
      setShowGenerator(false);
    }
  }, [activeLesson?.id, lessonQcms.length, generating, showGenerator]);

  // Restore exact selected / in-progress quiz for the current lesson whenever mounting or switching lesson
  useEffect(() => {
    if (!activeLesson || lessonQcms.length === 0) {
      setSelectedQcmId('');
      return;
    }

    if (preferredQcmId && lessonQcms.some((q) => q.id === preferredQcmId)) {
      setSelectedQcmId(preferredQcmId);
      setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, preferredQcmId);
      return;
    }

    setSelectedQcmId((prev) => {
      if (prev && lessonQcms.some((q) => q.id === prev)) return prev;

      const savedSel = getSelectedQcmForLesson(roomId, user.uid, activeLesson.id);
      if (savedSel && lessonQcms.some((q) => q.id === savedSel)) {
        return savedSel;
      }

      // Prefer the most recently updated unfinished local draft for this lesson
      let bestDraftQcmId = '';
      let bestDraftTime = 0;
      for (const q of lessonQcms) {
        const draft = getLocalQcmDraft(roomId, user.uid, q.id);
        if (draft && countNonEmptyAnswers(draft.answers) > 0 && draft.updatedAt > bestDraftTime) {
          bestDraftTime = draft.updatedAt;
          bestDraftQcmId = q.id;
        }
      }
      if (bestDraftQcmId) return bestDraftQcmId;

      return lessonQcms[0].id;
    });
  }, [roomId, user.uid, activeLesson?.id, preferredQcmId, lessonQcms.map((q) => q.id).join(',')]);

  const handleSelectQcm = (qcmId: string) => {
    setSelectedQcmId(qcmId);
    if (activeLesson) {
      setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, qcmId);
    }
  };

  const openSpecificQcmFromBrowser = (targetModuleId: string, lessonId: string, qcmId: string) => {
    pendingSelectIntentRef.current = { lessonId, qcmId, openGenerator: false };
    setSelectedQcmForLesson(roomId, user.uid, lessonId, qcmId);
    setSelectedQcmId(qcmId);
    userOpenedGeneratorRef.current = false;
    setShowGenerator(false);
    setQcmSearch('');
    if (onSelectModule && targetModuleId && targetModuleId !== selectedModuleId) {
      onSelectModule(targetModuleId);
    }
    onSelectLesson(lessonId);
  };

  const openCreateQcmFromBrowser = (
    targetModuleId: string,
    lessonId: string,
    scope: 'lesson' | 'module' = 'lesson'
  ) => {
    pendingSelectIntentRef.current = { lessonId, openGenerator: true, scope };
    setQuizScope(scope);
    userOpenedGeneratorRef.current = true;
    setShowGenerator(true);
    setGenError(null);
    setGenNeedsReload(false);
    setQcmSearch('');
    if (onSelectModule && targetModuleId && targetModuleId !== selectedModuleId) {
      onSelectModule(targetModuleId);
    }
    onSelectLesson(lessonId);
  };

  const activeQcm =
    lessonQcms.find((q) => q.id === selectedQcmId) || lessonQcms[0] || null;
  const activeQcmIdRef = useRef<string>('');
  activeQcmIdRef.current = activeQcm?.id || '';

  const safeDisplayName = (user.displayName?.trim() || 'Moi').slice(0, 120);

  const enqueueAttemptWrite = (
    targetQcm: QcmDocument,
    payload: {
      answers: Record<string, number[]>;
      currentIndex: number;
      score: number;
      submitted: boolean;
    },
    isActiveCheck: () => boolean
  ) => {
    const attemptPath = `rooms/${roomId}/qcms/${targetQcm.id}/attempts/${user.uid}`;
    const attemptRef = doc(db, 'rooms', roomId, 'qcms', targetQcm.id, 'attempts', user.uid);
    const totalQ = Math.max(1, Math.min(30, targetQcm.questions.length));
    const safeIdx = Math.max(0, Math.min(30, Math.round(payload.currentIndex)));
    const safeScore = Math.max(0, Math.min(30, Math.round(payload.score)));

    const fullDoc = {
      roomId,
      qcmId: targetQcm.id,
      userId: user.uid,
      displayName: safeDisplayName,
      answers: payload.answers,
      currentIndex: safeIdx,
      score: safeScore,
      totalQuestions: totalQ,
      submitted: payload.submitted,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const updateFields = {
      displayName: safeDisplayName,
      answers: payload.answers,
      currentIndex: safeIdx,
      score: safeScore,
      submitted: payload.submitted,
      updatedAt: serverTimestamp(),
    };

    pendingWriteCountRef.current += 1;
    const task = writeChainRef.current.then(async () => {
      try {
        if (!serverDocExistsRef.current) {
          try {
            await commitOfflineSafe(setDoc(attemptRef, fullDoc));
            if (isActiveCheck()) serverDocExistsRef.current = true;
          } catch (firstErr) {
            if (!navigator.onLine) return;
            const existingSnap = await getDoc(attemptRef).catch(() => null);
            if (existingSnap?.exists()) {
              if (isActiveCheck()) serverDocExistsRef.current = true;
              if (existingSnap.data()?.submitted === true) return;
              await commitOfflineSafe(updateDoc(attemptRef, updateFields));
            } else {
              throw firstErr;
            }
          }
        } else {
          try {
            await commitOfflineSafe(updateDoc(attemptRef, updateFields));
          } catch (updateErr) {
            if (!navigator.onLine) return;
            const existingSnap = await getDoc(attemptRef).catch(() => null);
            if (!existingSnap?.exists()) {
              await commitOfflineSafe(setDoc(attemptRef, fullDoc));
              if (isActiveCheck()) serverDocExistsRef.current = true;
            } else if (existingSnap.data()?.submitted === true) {
              return;
            } else {
              throw updateErr;
            }
          }
        }
      } catch (err) {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.WRITE, attemptPath);
        }
      } finally {
        pendingWriteCountRef.current = Math.max(0, pendingWriteCountRef.current - 1);
      }
    });

    writeChainRef.current = task.catch(() => {});
    return task;
  };

  useEffect(() => {
    if (!activeQcm) {
      setAttempts([]);
      latestAnswersRef.current = {};
      serverDocExistsRef.current = false;
      setResumedBanner(false);
      return;
    }

    let cancelled = false;
    const qcmSnapshotTarget = activeQcm;
    const targetQcmId = activeQcm.id;
    serverDocExistsRef.current = false;
    retakingRef.current = false;
    pendingWriteCountRef.current = 0;
    autoScrolledQcmRef.current = '';
    userInteractedQcmRef.current = '';
    setResumedBanner(false);
    questionRefs.current = {};

    // Hydrate immediately from cached attempts + protected local draft (zero blank flash on return)
    const cached = getCachedQcmAttempts(roomId, targetQcmId);
    const initialDraft = getLocalQcmDraft(roomId, user.uid, targetQcmId);
    const cachedMine = cached.find((a) => a.userId === user.uid);

    if (cachedMine?.submitted) {
      clearLocalQcmDraft(roomId, user.uid, targetQcmId);
      clearActiveQcmResume(roomId, user.uid, targetQcmId);
      latestAnswersRef.current = cachedMine.answers || {};
      setAttempts(cached);
    } else if (initialDraft && countNonEmptyAnswers(initialDraft.answers) > 0) {
      const mergedInitialAnswers = {
        ...(cachedMine?.answers || {}),
        ...initialDraft.answers,
      };
      const draftAttempt: QcmAttemptDocument = {
        id: user.uid,
        roomId,
        qcmId: targetQcmId,
        userId: user.uid,
        displayName: safeDisplayName,
        answers: mergedInitialAnswers,
        currentIndex: initialDraft.currentIndex,
        score: cachedMine?.score ?? 0,
        totalQuestions: activeQcm.questions.length,
        submitted: false,
      };
      const mergedList = cachedMine
        ? cached.map((a) => (a.userId === user.uid ? draftAttempt : a))
        : [...cached, draftAttempt];
      latestAnswersRef.current = mergedInitialAnswers;
      setAttempts(mergedList);
      setResumedBanner(true);
    } else if (cached.length > 0) {
      latestAnswersRef.current = cachedMine?.answers || {};
      setAttempts(cached);
      if (cachedMine && !cachedMine.submitted && countNonEmptyAnswers(cachedMine.answers) > 0) {
        setResumedBanner(true);
      }
    } else {
      latestAnswersRef.current = {};
      setAttempts([]);
    }

    const path = `rooms/${roomId}/qcms/${targetQcmId}/attempts`;
    const unsub = onSnapshot(
      query(collection(db, 'rooms', roomId, 'qcms', targetQcmId, 'attempts'), limit(10)),
      (snap) => {
        if (cancelled) return;
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<QcmAttemptDocument, 'id'>),
        }));

        const serverMine = list.find((a) => a.userId === user.uid) || null;
        if (!snap.metadata.fromCache || serverMine) {
          serverDocExistsRef.current = Boolean(serverMine);
        }

        // Ignore stale snapshots while an explicit retake deletion is finishing
        if (retakingRef.current) {
          if (!serverMine) {
            retakingRef.current = false;
            latestAnswersRef.current = {};
            setAttempts(list);
            saveCachedQcmAttempts(roomId, targetQcmId, list);
          }
          return;
        }

        // Submitted attempt on server is authoritative
        if (serverMine?.submitted) {
          clearLocalQcmDraft(roomId, user.uid, targetQcmId);
          clearActiveQcmResume(roomId, user.uid, targetQcmId);
          onResumeChangeRef.current?.();
          latestAnswersRef.current = serverMine.answers || {};
          setResumedBanner(false);
          setAttempts(list);
          saveCachedQcmAttempts(roomId, targetQcmId, list);
          return;
        }

        // Preserve in-flight local optimistic clicks so older server acks never erase a newer tap
        if (pendingWriteCountRef.current > 0) {
          const others = list.filter((a) => a.userId !== user.uid);
          setAttempts((prev) => {
            const localMine = prev.find((a) => a.userId === user.uid);
            return localMine ? [...others, localMine] : list;
          });
          return;
        }

        const localDraft = getLocalQcmDraft(roomId, user.uid, targetQcmId);
        const draftAnswered = countNonEmptyAnswers(localDraft?.answers);
        const serverAnswered = countNonEmptyAnswers(serverMine?.answers);

        // If local draft has unsynced answers (e.g. answered offline or closed app mid-sync), keep & re-sync once
        if (localDraft && draftAnswered > 0) {
          const hasExtraLocalKeys = Object.entries(localDraft.answers).some(([k, v]) => {
            const sv = serverMine?.answers?.[k];
            if (!Array.isArray(v)) return false;
            if (!Array.isArray(sv)) return v.length > 0;
            return !arraysEqual(v, sv);
          });

          if (!serverMine || (hasExtraLocalKeys && draftAnswered >= serverAnswered)) {
            const mergedAnswers = {
              ...(serverMine?.answers || {}),
              ...localDraft.answers,
            };
            const mergedAttempt: QcmAttemptDocument = {
              id: user.uid,
              roomId,
              qcmId: targetQcmId,
              userId: user.uid,
              displayName: safeDisplayName,
              answers: mergedAnswers,
              currentIndex: localDraft.currentIndex,
              score: serverMine?.score ?? 0,
              totalQuestions: qcmSnapshotTarget.questions.length,
              submitted: false,
            };
            const mergedList = serverMine
              ? list.map((a) => (a.userId === user.uid ? mergedAttempt : a))
              : [...list, mergedAttempt];

            latestAnswersRef.current = mergedAnswers;
            setAttempts(mergedList);
            saveCachedQcmAttempts(roomId, targetQcmId, mergedList);
            if (userInteractedQcmRef.current !== targetQcmId) {
              setResumedBanner(true);
            }

            if (
              !snap.metadata.fromCache &&
              navigator.onLine &&
              syncedDraftForQcmRef.current !== targetQcmId
            ) {
              syncedDraftForQcmRef.current = targetQcmId;
              void enqueueAttemptWrite(
                qcmSnapshotTarget,
                {
                  answers: mergedAnswers,
                  currentIndex: localDraft.currentIndex,
                  score: 0,
                  submitted: false,
                },
                () => !cancelled
              );
            }
            return;
          }
        }

        if (list.length > 0 || !snap.metadata.fromCache) {
          latestAnswersRef.current = serverMine?.answers || {};
          setAttempts(list);
          saveCachedQcmAttempts(roomId, targetQcmId, list);

          // Mirror cross-device in-progress attempt into local draft & resume pointer
          if (serverMine && !serverMine.submitted && serverAnswered > 0) {
            saveLocalQcmDraft({
              roomId,
              qcmId: targetQcmId,
              lessonId: qcmSnapshotTarget.lessonId,
              userId: user.uid,
              answers: serverMine.answers,
              currentIndex: serverMine.currentIndex ?? 0,
              totalQuestions: qcmSnapshotTarget.questions.length,
              updatedAt: Date.now(),
            });
            saveActiveQcmResume({
              roomId,
              userId: user.uid,
              lessonId: qcmSnapshotTarget.lessonId,
              qcmId: targetQcmId,
              title: qcmSnapshotTarget.title,
              lessonTitle: qcmSnapshotTarget.lessonTitle,
              answeredCount: serverAnswered,
              totalQuestions: qcmSnapshotTarget.questions.length,
              currentIndex: serverMine.currentIndex ?? 0,
              wasOnQcmTab: true,
              updatedAt: Date.now(),
            });
            onResumeChangeRef.current?.();
            if (userInteractedQcmRef.current !== targetQcmId) {
              setResumedBanner(true);
            }
          }
        }
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.GET, path);
        }
      }
    );
    return () => {
      cancelled = true;
      unsub();
    };
  }, [roomId, activeQcm?.id, user.uid]);

  const myAttempt = attempts.find((a) => a.userId === user.uid) || null;
  const partnerAttempts = attempts.filter((a) => a.userId !== user.uid);

  // Auto-expire delete confirmation after 3.5 seconds
  useEffect(() => {
    if (!confirmDeleteQcmId) return;
    const t = window.setTimeout(() => setConfirmDeleteQcmId(''), 3500);
    return () => window.clearTimeout(t);
  }, [confirmDeleteQcmId]);

  // Reset review filters, focused drill state, and Chrono timer when switching active QCM
  useEffect(() => {
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});
    setConfirmDeleteQcmId('');
    setTimerRunning(false);
    setTimerSecondsLeft(null);
    setTimerExpired(false);
  }, [activeQcm?.id]);

  // Stop Chrono timer once submitted
  useEffect(() => {
    if (myAttempt?.submitted) {
      setTimerRunning(false);
      setTimerSecondsLeft(null);
      setTimerExpired(false);
    }
  }, [myAttempt?.submitted]);

  // Live countdown tick for optional Chrono
  useEffect(() => {
    if (!timerRunning || myAttempt?.submitted) return;
    const id = window.setInterval(() => {
      setTimerSecondsLeft((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          setTimerRunning(false);
          setTimerExpired(true);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [timerRunning, myAttempt?.submitted]);

  // Smoothly scroll straight to the first unanswered question once when resuming an unfinished quiz
  useEffect(() => {
    if (!activeQcm || !myAttempt || myAttempt.submitted) return;
    if (autoScrolledQcmRef.current === activeQcm.id) return;
    if (userInteractedQcmRef.current === activeQcm.id) return;

    const answeredCount = countNonEmptyAnswers(myAttempt.answers);
    if (answeredCount <= 0) return;

    autoScrolledQcmRef.current = activeQcm.id;
    const firstUnanswered = activeQcm.questions.findIndex(
      (_, idx) => !(myAttempt.answers?.[String(idx)]?.length)
    );

    const timer = window.setTimeout(() => {
      if (firstUnanswered >= 0) {
        questionRefs.current[firstUnanswered]?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      } else {
        submitCardRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      }
    }, 120);

    return () => window.clearTimeout(timer);
  }, [activeQcm?.id, myAttempt?.submitted, countNonEmptyAnswers(myAttempt?.answers)]);

  const runGenerateQcm = async (overrideCount?: number) => {
    if (!activeLesson || generating) return;

    if (!navigator.onLine) {
      setGenError(
        'Connexion internet requise pour créer un nouveau QCM par IA. Tous vos QCM déjà créés restent disponibles et jouables hors ligne ! (خارج التغطية: التمارين المصايبة قبل باقية خدامة)'
      );
      return;
    }

    const isModuleScope = quizScope === 'module' && activeModuleLessons.length >= 2;
    const resolvedCount =
      typeof overrideCount === 'number' ? applyCount(overrideCount) : commitCountInput();

    setGenerating(true);
    setGenError(null);
    setGenNeedsReload(false);
    setGenStage(
      isModuleScope
        ? `Génération Examen Module (${activeModuleLessons.length} cours · ${resolvedCount} questions)...`
        : resolvedCount > 10
        ? `Génération en cours (${resolvedCount} questions par lots de 10 max)...`
        : `Création de ${resolvedCount} question${resolvedCount > 1 ? 's' : ''}...`
    );

    const payloadCahier = isModuleScope
      ? buildModuleCompositeCahier(activeModuleName, activeModuleLessons)
      : stripCahierForTextApi(activeLesson.cahierData);

    try {
      type QcmGenPayload = { title?: string; questions?: QcmQuestion[]; error?: string };
      let data: QcmGenPayload | null = null;
      let lastTransientErr: Error | null = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          setGenStage('ضغط مؤقت على الخادم، جاري إعادة المحاولة تلقائياً بعد 5 ثواني...');
          await new Promise((r) => setTimeout(r, 5000));
          setGenStage(
            resolvedCount > 10
              ? `إعادة المحاولة (${resolvedCount} أسئلة)...`
              : `إعادة محاولة إنشاء ${resolvedCount} أسئلة...`
          );
        }

        const resp = await fetchApiAuthenticated(
          '/api/qcm/generate?stream=1',
          () => ({
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream, application/json',
            },
            body: JSON.stringify({
              cahierData: payloadCahier,
              count: resolvedCount,
              format,
              difficulty,
            }),
          }),
          {
            onReconnect: () =>
              setGenStage('جاري إيقاظ الخادم وإعادة المحاولة تلقائياً...'),
          }
        );

        const contentType = (resp.headers.get('content-type') || '').toLowerCase();

        if (resp.ok && contentType.includes('text/event-stream') && resp.body) {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let sseErrorMsg = '';
          let sseResult: QcmGenPayload | null = null;

          const handleFrame = (frame: string) => {
            const lines = frame.split(/\r?\n/);
            let eventType = 'message';
            let dataStr = '';
            for (const line of lines) {
              if (line.startsWith('event: ')) eventType = line.slice(7).trim();
              else if (line.startsWith('data: ')) dataStr += line.slice(6);
            }
            if (!dataStr) return;
            try {
              const payload = JSON.parse(dataStr) as {
                detail?: string;
                message?: string;
                title?: string;
                questions?: QcmQuestion[];
              };
              if (eventType === 'progress' && payload.detail) {
                setGenStage(payload.detail);
              } else if (eventType === 'error') {
                sseErrorMsg = payload.message || 'Erreur lors de la génération QCM.';
              } else if (eventType === 'complete') {
                sseResult = payload;
              }
            } catch {
              // Ignore malformed keepalive/partial frames
            }
          };

          while (true) {
            const { value, done } = await reader.read();
            if (done) {
              buffer += decoder.decode();
              if (buffer.trim()) {
                for (const frame of buffer.split(/\r?\n\r?\n/)) {
                  if (frame.trim()) handleFrame(frame);
                }
              }
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() || '';
            for (const frame of frames) {
              if (frame.trim()) handleFrame(frame);
            }
          }

          if (sseResult && Array.isArray((sseResult as QcmGenPayload).questions)) {
            data = sseResult;
            break;
          }

          const errMsg =
            sseErrorMsg ||
            'انقطع الاتصال بالخادم أثناء إنشاء التمارين. عاود المحاولة بعد ثواني.';
          const isDailyQuotaOnly =
            /الحد اليومي/.test(errMsg) && !/503|ضغط مؤقت/.test(errMsg);
          const isTransient =
            !isDailyQuotaOnly &&
            /502|503|504|429|saturé|délai|timeout|ضغط مؤقت|تعطل|انقطع/i.test(errMsg);
          lastTransientErr = new Error(errMsg);
          if (!isTransient) {
            throw lastTransientErr;
          }
          continue;
        }

        const rawText = await resp.text();
        let parsed: QcmGenPayload = {};
        try {
          parsed = JSON.parse(rawText);
        } catch {
          const msg =
            resp.status === 502 || resp.status === 503 || resp.status === 504
              ? 'الطلب تعطل بزاف أو الخادم عليه ضغط مؤقت. عاود المحاولة بعد ثواني. (Délai dépassé ou serveur occupé.)'
              : resp.status === 401 || resp.status === 403
              ? 'انتهت صلاحية الجلسة مؤقتاً — دير تحديث للصفحة (Recharger) وعاود جرب.'
              : `تعذر الاتصال بالخادم (HTTP ${resp.status}). اضغط على "تحديث الصفحة" وعاود جرب.`;

          lastTransientErr = new ApiFetchError(msg, {
            needsReload: true,
            status: resp.status,
          });
          if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
            continue;
          }
          throw lastTransientErr;
        }

        if (resp.ok && Array.isArray(parsed.questions)) {
          data = parsed;
          break;
        }

        const errMsg = parsed.error || `Erreur de génération QCM (HTTP ${resp.status}).`;
        const isDailyQuotaOnly =
          /الحد اليومي/.test(errMsg) && !/503|ضغط مؤقت/.test(errMsg);
        const isTransient =
          !isDailyQuotaOnly &&
          /502|503|504|429|saturé|délai|timeout|ضغط مؤقت|تعطل/i.test(errMsg);
        lastTransientErr = new Error(errMsg);
        if (!isTransient) {
          throw lastTransientErr;
        }
      }

      if (!data || !Array.isArray(data.questions)) {
        throw lastTransientErr || new Error('Erreur de génération QCM.');
      }

      const generatedQuestions = data.questions;

      const qcmId = `qcm_${Date.now()}`;
      const qcmPath = `rooms/${roomId}/qcms/${qcmId}`;
      const targetLessonIdForSave = isModuleScope
        ? activeModuleLessons[0]?.id || activeLesson.id
        : activeLesson.id;
      const targetLessonTitleForSave =
        (isModuleScope
          ? `Module : ${activeModuleName || 'Cours'}`
          : activeLesson.title || 'Cours'
        )
          .trim()
          .slice(0, 200) || 'Cours';
      const targetQcmTitleForSave =
        (isModuleScope
          ? `Examen Module — ${activeModuleName || 'Cours'}`
          : data.title || `QCM — ${activeLesson.title || 'Cours'}`
        )
          .trim()
          .slice(0, 200) || 'QCM';

      try {
        await commitOfflineSafe(
          setDoc(doc(db, 'rooms', roomId, 'qcms', qcmId), {
            roomId,
            lessonId: targetLessonIdForSave,
            lessonTitle: targetLessonTitleForSave,
            createdBy: user.uid,
            creatorName: (user.displayName?.trim() || 'Étudiant').slice(0, 120),
            title: targetQcmTitleForSave,
            count: generatedQuestions.length,
            format,
            difficulty,
            questions: generatedQuestions,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }),
          12000
        );
        setSelectedQcmId(qcmId);
        setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, qcmId);
        setShowGenerator(false);
      } catch (fsErr) {
        handleFirestoreError(fsErr, OperationType.CREATE, qcmPath);
      }
    } catch (err) {
      setGenNeedsReload(errorNeedsReload(err));
      setGenError(err instanceof Error ? err.message : 'Erreur inattendue.');
    } finally {
      setGenerating(false);
      setGenStage('');
    }
  };

  const handleGenerateQcm = (e: React.FormEvent) => {
    e.preventDefault();
    void runGenerateQcm();
  };

  const handleToggleOption = (qIdx: number, optIdx: number, q: QcmQuestion) => {
    if (!activeQcm || (myAttempt && myAttempt.submitted)) return;

    userInteractedQcmRef.current = activeQcm.id;
    autoScrolledQcmRef.current = activeQcm.id;

    // Build from live ref so rapid consecutive taps never overwrite each other
    const currentMap: Record<string, number[]> = { ...latestAnswersRef.current };
    const prevSelected = currentMap[String(qIdx)] || [];
    let nextSelected: number[];

    if (q.type === 'multiple_choice') {
      nextSelected = prevSelected.includes(optIdx)
        ? prevSelected.filter((i) => i !== optIdx)
        : [...prevSelected, optIdx].sort((a, b) => a - b);
    } else {
      nextSelected = [optIdx];
    }

    currentMap[String(qIdx)] = nextSelected;
    latestAnswersRef.current = currentMap;

    const answeredCount = countNonEmptyAnswers(currentMap);
    const now = Date.now();

    // Immediately persist protected local draft + resume pointer (survives tab switch, refresh, offline, & quota pruning)
    if (answeredCount > 0) {
      saveLocalQcmDraft({
        roomId,
        qcmId: activeQcm.id,
        lessonId: activeQcm.lessonId,
        userId: user.uid,
        answers: currentMap,
        currentIndex: qIdx,
        totalQuestions: activeQcm.questions.length,
        updatedAt: now,
      });
      saveActiveQcmResume({
        roomId,
        userId: user.uid,
        lessonId: activeQcm.lessonId,
        qcmId: activeQcm.id,
        title: activeQcm.title,
        lessonTitle: activeQcm.lessonTitle,
        answeredCount,
        totalQuestions: activeQcm.questions.length,
        currentIndex: qIdx,
        wasOnQcmTab: true,
        updatedAt: now,
      });
      setSelectedQcmForLesson(roomId, user.uid, activeQcm.lessonId, activeQcm.id);
    } else {
      clearLocalQcmDraft(roomId, user.uid, activeQcm.id);
      clearActiveQcmResume(roomId, user.uid, activeQcm.id);
    }
    onResumeChangeRef.current?.();

    // Optimistic local state + offline cache update so answering has zero lag
    const optimisticAttempt: QcmAttemptDocument = {
      id: user.uid,
      roomId,
      qcmId: activeQcm.id,
      userId: user.uid,
      displayName: safeDisplayName,
      answers: currentMap,
      currentIndex: qIdx,
      score: myAttempt?.score ?? 0,
      totalQuestions: activeQcm.questions.length,
      submitted: false,
    };
    setAttempts((prev) => {
      const exists = prev.some((a) => a.userId === user.uid);
      const next = exists
        ? prev.map((a) => (a.userId === user.uid ? optimisticAttempt : a))
        : [...prev, optimisticAttempt];
      saveCachedQcmAttempts(roomId, activeQcm.id, next);
      return next;
    });

    const targetId = activeQcm.id;
    void enqueueAttemptWrite(
      activeQcm,
      {
        answers: currentMap,
        currentIndex: qIdx,
        score: 0,
        submitted: false,
      },
      () => activeQcmIdRef.current === targetId
    );
  };

  const handleSubmitAttempt = async () => {
    if (!activeQcm || !myAttempt || myAttempt.submitted) return;
    const finalAnswers =
      countNonEmptyAnswers(latestAnswersRef.current) > 0
        ? { ...latestAnswersRef.current }
        : { ...myAttempt.answers };

    let score = 0;
    activeQcm.questions.forEach((q, idx) => {
      const chosen = finalAnswers[String(idx)] || [];
      if (arraysEqual(chosen, q.correctIndices)) {
        score += 1;
      }
    });

    clearLocalQcmDraft(roomId, user.uid, activeQcm.id);
    clearActiveQcmResume(roomId, user.uid, activeQcm.id);
    setResumedBanner(false);
    onResumeChangeRef.current?.();

    setAttempts((prev) => {
      const next = prev.map((a) =>
        a.userId === user.uid ? { ...a, answers: finalAnswers, score, submitted: true } : a
      );
      saveCachedQcmAttempts(roomId, activeQcm.id, next);
      return next;
    });

    const targetId = activeQcm.id;
    await enqueueAttemptWrite(
      activeQcm,
      {
        answers: finalAnswers,
        currentIndex: myAttempt.currentIndex ?? 0,
        score,
        submitted: true,
      },
      () => activeQcmIdRef.current === targetId
    );
  };

  const handleRetake = async () => {
    if (!activeQcm || !myAttempt) return;

    const targetId = activeQcm.id;
    retakingRef.current = true;
    latestAnswersRef.current = {};
    serverDocExistsRef.current = false;
    setResumedBanner(false);
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});
    setTimerRunning(false);
    setTimerSecondsLeft(null);
    setTimerExpired(false);
    clearLocalQcmDraft(roomId, user.uid, targetId);
    clearActiveQcmResume(roomId, user.uid, targetId);
    onResumeChangeRef.current?.();

    setAttempts((prev) => {
      const next = prev.filter((a) => a.userId !== user.uid);
      saveCachedQcmAttempts(roomId, targetId, next);
      return next;
    });

    const attemptPath = `rooms/${roomId}/qcms/${targetId}/attempts/${user.uid}`;
    try {
      await writeChainRef.current.catch(() => {});
      await commitOfflineSafe(
        deleteDoc(doc(db, 'rooms', roomId, 'qcms', targetId, 'attempts', user.uid))
      );
    } catch (err) {
      retakingRef.current = false;
      handleFirestoreError(err, OperationType.DELETE, attemptPath);
    }
  };

  const handleDeleteQcm = async (targetQcm: QcmDocument) => {
    if (deletingQcmId) return;
    if (confirmDeleteQcmId !== targetQcm.id) {
      setConfirmDeleteQcmId(targetQcm.id);
      return;
    }

    setConfirmDeleteQcmId('');
    setDeletingQcmId(targetQcm.id);
    const qcmPath = `rooms/${roomId}/qcms/${targetQcm.id}`;
    try {
      purgeQcmFromLocalCache(roomId, targetQcm.id, user.uid);
      if (activeLesson) {
        const savedSel = getSelectedQcmForLesson(roomId, user.uid, activeLesson.id);
        if (savedSel === targetQcm.id) {
          setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, '');
        }
      }
      await deleteDoc(
        doc(db, 'rooms', roomId, 'qcms', targetQcm.id, 'attempts', user.uid)
      ).catch(() => {});
      await commitOfflineSafe(deleteDoc(doc(db, 'rooms', roomId, 'qcms', targetQcm.id)));
      onResumeChangeRef.current?.();
      if (selectedQcmId === targetQcm.id) {
        const fallback = lessonQcms.find((q) => q.id !== targetQcm.id);
        setSelectedQcmId(fallback?.id || '');
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, qcmPath);
    } finally {
      setDeletingQcmId('');
    }
  };

  const handleStartTimer = () => {
    if (!activeQcm || myAttempt?.submitted) return;
    const mins = timerChoice === 'auto' ? Math.max(1, activeQcm.questions.length) : timerChoice;
    setTimerSecondsLeft(mins * 60);
    setTimerExpired(false);
    setTimerRunning(true);
  };

  const handleToggleDrillOption = (qIdx: number, optIdx: number, q: QcmQuestion) => {
    if (drillChecked[qIdx]) return;
    setDrillAnswers((prev) => {
      const current = prev[qIdx] || [];
      let next: number[];
      if (q.type === 'multiple_choice') {
        next = current.includes(optIdx)
          ? current.filter((i) => i !== optIdx)
          : [...current, optIdx].sort((a, b) => a - b);
      } else {
        next = [optIdx];
      }
      return { ...prev, [qIdx]: next };
    });
  };

  const getQcmLocalStatus = (qcm: QcmDocument): {
    label: string;
    tone: 'done' | 'progress' | 'ready';
  } => {
    const cached = getCachedQcmAttempts(roomId, qcm.id);
    const cachedMine = cached.find((a) => a.userId === user.uid);
    if (cachedMine?.submitted) {
      const total = qcm.questions.length || qcm.count || 1;
      return {
        label: `Terminé · ${formatScoreOn20(cachedMine.score, total)}/20`,
        tone: 'done',
      };
    }
    const draft = getLocalQcmDraft(roomId, user.uid, qcm.id);
    const draftCount = countNonEmptyAnswers(draft?.answers);
    if (draftCount > 0) {
      return {
        label: `En cours · ${draftCount}/${qcm.count}`,
        tone: 'progress',
      };
    }
    return {
      label: 'Ouvrir',
      tone: 'ready',
    };
  };

  if (!activeLesson) {
    const orphanLessons = orderedLessons.filter(
      (l) => !modules.some((m) => lessonBelongsToModule(l, m))
    );
    const selectedBrowsingModule: ModuleItem | null =
      modules.find((m) => m.id === selectedModuleId) ||
      (selectedModuleId === '__other__'
        ? {
            id: '__other__',
            name: 'Autres cours',
            color: 'slate',
            order: 9999,
            createdBy: user.uid,
          }
        : null);

    // VIEW 2: Inside a selected Module -> clearly shows Module-wide QCMs + every Lesson & its QCMs
    if (selectedBrowsingModule) {
      const browsingLessons =
        selectedBrowsingModule.id === '__other__'
          ? orphanLessons
          : orderedLessons.filter((l) => lessonBelongsToModule(l, selectedBrowsingModule));

      const browsingAllQcms =
        selectedBrowsingModule.id === '__other__'
          ? freshAllQcms.filter((q) => orphanLessons.some((l) => l.id === q.lessonId))
          : freshAllQcms.filter((q) =>
              qcmBelongsToModule(q, selectedBrowsingModule, browsingLessons)
            );

      const moduleWideQcms = browsingAllQcms.filter((q) => q.lessonTitle.startsWith('Module : '));
      const browsingCover = getModuleCover(
        selectedBrowsingModule.name,
        selectedBrowsingModule.color,
        selectedBrowsingModule.id
      );
      const { kicker: modKicker, title: modTitle } = splitModuleTitle(selectedBrowsingModule.name);

      return (
        <div className="space-y-5 animate-settle">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <button
              type="button"
              onClick={() => onSelectModule?.('')}
              className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] active:scale-[0.97] rounded-xl transition-all cursor-pointer"
            >
              <ArrowLeft
                className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
                strokeWidth={1.9}
              />
              <span>Tous les modules</span>
            </button>

            {browsingLessons.length >= 2 && (
              <button
                type="button"
                onClick={() =>
                  openCreateQcmFromBrowser(selectedBrowsingModule.id, browsingLessons[0].id, 'module')
                }
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Examen tout le module</span>
              </button>
            )}
          </div>

          <section
            className={`relative rounded-2xl overflow-hidden ${browsingCover.gradient} px-5 py-5 sm:px-6 sm:py-6 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.3)]`}
          >
            <ModuleCoverBackdrop cover={browsingCover} alt={modTitle} />
            <div className="relative z-10 max-w-2xl space-y-1.5">
              {modKicker && (
                <div className="text-[11px] font-semibold tracking-wider uppercase text-white/70">
                  {modKicker} · QCM
                </div>
              )}
              <h1 className="text-xl sm:text-2xl font-bold text-white font-display tracking-tight [text-wrap:balance]">
                {modTitle}
              </h1>
              <p className="text-xs sm:text-sm text-white/80 tabular-nums">
                {browsingLessons.length} cours · {browsingAllQcms.length} QCM actifs · Choisissez un
                cours ou un quiz ci-dessous
              </p>
            </div>
          </section>

          {moduleWideQcms.length > 0 && browsingLessons.length > 0 && (
            <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display flex items-center gap-1.5">
                    <Layers className="w-4 h-4 text-rose-700 dark:text-rose-400" />
                    <span>Examens de tout le module</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    Questions mélangées sur {browsingLessons.length} cours
                  </p>
                </div>
              </div>

              <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                {moduleWideQcms.map((qcm) => {
                  const status = getQcmLocalStatus(qcm);
                  const isConfirming = confirmDeleteQcmId === qcm.id;
                  const hostLessonId =
                    browsingLessons.find((l) => l.id === qcm.lessonId)?.id || browsingLessons[0].id;
                  return (
                    <div
                      key={qcm.id}
                      className="py-2.5 first:pt-1 last:pb-0 flex items-center justify-between gap-3"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          openSpecificQcmFromBrowser(selectedBrowsingModule.id, hostLessonId, qcm.id)
                        }
                        className="group flex-1 min-w-0 text-left space-y-0.5 py-1 cursor-pointer"
                      >
                        <div className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-slate-100 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors truncate">
                          {qcm.title}
                        </div>
                        <div className="text-[11.5px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
                          {qcm.count} Q · {DIFFICULTY_LABELS[qcm.difficulty]} ·{' '}
                          {FORMAT_LABELS[qcm.format]} · {formatQcmRemainingTime(qcm, nowTick)}
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            openSpecificQcmFromBrowser(selectedBrowsingModule.id, hostLessonId, qcm.id)
                          }
                          className={`min-h-[34px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                            status.tone === 'done'
                              ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-950/60'
                              : status.tone === 'progress'
                              ? 'text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/60'
                              : 'text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-stone-100'
                          }`}
                        >
                          <span className="tabular-nums">{status.label}</span>
                          {status.tone === 'ready' && <ArrowRight className="w-3 h-3" />}
                        </button>

                        <button
                          type="button"
                          disabled={deletingQcmId === qcm.id}
                          onClick={() => void handleDeleteQcm(qcm)}
                          aria-label={
                            isConfirming ? 'Confirmer la suppression' : 'Supprimer ce QCM'
                          }
                          className={`min-h-[34px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-lg transition-all cursor-pointer disabled:opacity-50 ${
                            isConfirming
                              ? 'px-2.5 bg-red-600 text-white'
                              : 'w-8 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                          }`}
                        >
                          {deletingQcmId === qcm.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : isConfirming ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {browsingLessons.length === 0 ? (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-2">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Aucun cours dans ce module pour le moment
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Importez d&apos;abord un cours PDF ou PPTX depuis le bouton « Importer Cours » en
                haut pour générer des QCM.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {browsingLessons.map((lesson, idx) => {
                const ownQcms = freshAllQcms.filter(
                  (q) => q.lessonId === lesson.id && !q.lessonTitle.startsWith('Module : ')
                );
                return (
                  <section
                    key={lesson.id}
                    className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-4 py-3.5 sm:px-5 sm:py-4 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <span className="hidden sm:inline-flex items-center justify-center text-[11px] font-semibold text-slate-400 dark:text-slate-500 tabular-nums w-6 shrink-0">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <div className="min-w-0 space-y-0.5">
                          <h2 className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                            {lesson.title}
                          </h2>
                          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            {ownQcms.length > 0
                              ? `${ownQcms.length} QCM disponible${ownQcms.length > 1 ? 's' : ''}`
                              : 'Aucun QCM pour ce cours'}
                            {` · ${lesson.cahierData.sections.length} sections`}
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          openCreateQcmFromBrowser(selectedBrowsingModule.id, lesson.id, 'lesson')
                        }
                        className="min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Nouveau QCM</span>
                      </button>
                    </div>

                    {ownQcms.length > 0 && (
                      <div className="pt-2.5 border-t border-stone-100 dark:border-white/[0.06] divide-y divide-stone-100 dark:divide-white/[0.06]">
                        {ownQcms.map((qcm) => {
                          const status = getQcmLocalStatus(qcm);
                          const isConfirming = confirmDeleteQcmId === qcm.id;
                          return (
                            <div
                              key={qcm.id}
                              className="py-2 first:pt-0 last:pb-0 flex items-center justify-between gap-3"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  openSpecificQcmFromBrowser(
                                    selectedBrowsingModule.id,
                                    lesson.id,
                                    qcm.id
                                  )
                                }
                                className="group flex-1 min-w-0 text-left space-y-0.5 py-1 cursor-pointer"
                              >
                                <div className="text-xs sm:text-[13.5px] font-semibold text-slate-900 dark:text-slate-100 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors truncate">
                                  {qcm.title}
                                </div>
                                <div className="text-[11.5px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                  {qcm.count} Q · {DIFFICULTY_LABELS[qcm.difficulty]} ·{' '}
                                  {FORMAT_LABELS[qcm.format]} ·{' '}
                                  {formatQcmRemainingTime(qcm, nowTick)}
                                </div>
                              </button>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    openSpecificQcmFromBrowser(
                                      selectedBrowsingModule.id,
                                      lesson.id,
                                      qcm.id
                                    )
                                  }
                                  className={`min-h-[34px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                                    status.tone === 'done'
                                      ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-950/60'
                                      : status.tone === 'progress'
                                      ? 'text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/60'
                                      : 'text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14]'
                                  }`}
                                >
                                  <span className="tabular-nums">{status.label}</span>
                                  {status.tone === 'ready' && <ArrowRight className="w-3 h-3" />}
                                </button>

                                <button
                                  type="button"
                                  disabled={deletingQcmId === qcm.id}
                                  onClick={() => void handleDeleteQcm(qcm)}
                                  aria-label={
                                    isConfirming ? 'Confirmer la suppression' : 'Supprimer ce QCM'
                                  }
                                  className={`min-h-[34px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-lg transition-all cursor-pointer disabled:opacity-50 ${
                                    isConfirming
                                      ? 'px-2.5 bg-red-600 text-white'
                                      : 'w-8 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                  }`}
                                >
                                  {deletingQcmId === qcm.id ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : isConfirming ? (
                                    <Check className="w-3.5 h-3.5" />
                                  ) : (
                                    <Trash2 className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    // VIEW 1: Top-level QCM Modules Gallery
    const normSearch = normalizeQcmSearch(qcmSearch);
    const isSearchActive = normSearch.length >= 2;

    const matchedSearchQcms = isSearchActive
      ? freshAllQcms
          .filter(
            (q) =>
              normalizeQcmSearch(q.title).includes(normSearch) ||
              normalizeQcmSearch(q.lessonTitle).includes(normSearch)
          )
          .slice(0, 12)
      : [];

    const matchedSearchLessons = isSearchActive
      ? orderedLessons
          .filter((l) => {
            const mod = modules.find((m) => lessonBelongsToModule(l, m));
            return (
              normalizeQcmSearch(l.title).includes(normSearch) ||
              normalizeQcmSearch(mod?.name || l.subject || '').includes(normSearch)
            );
          })
          .slice(0, 15)
      : [];

    const orphanCover = getModuleCover('Autres cours', 'rose', '__other__');

    return (
      <div className="space-y-6 animate-settle">
        <header className="space-y-1.5 pt-1">
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight [text-wrap:balance]">
            QCM par Module
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 tabular-nums">
            {modules.length} modules · {freshAllQcms.length} QCM actifs · Choisissez un module pour
            trouver facilement le cours et le QCM souhaités
          </p>
        </header>

        {orderedLessons.length > 0 && (
          <div className="relative">
            <Search
              className="w-4 h-4 text-slate-400 dark:text-slate-500 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2"
              strokeWidth={1.85}
            />
            <input
              type="search"
              value={qcmSearch}
              onChange={(e) => setQcmSearch(e.target.value)}
              placeholder="Rechercher rapidement un module, un cours ou un QCM..."
              aria-label="Rechercher un cours ou un QCM"
              className="w-full min-h-[44px] pl-10 pr-10 py-2.5 text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-stone-200/90 dark:border-white/[0.1] rounded-2xl focus:outline-none focus:ring-2 focus:ring-rose-600/40"
            />
            {qcmSearch && (
              <button
                type="button"
                onClick={() => setQcmSearch('')}
                aria-label="Effacer la recherche"
                className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

        {!isSearchActive && inProgressQcm && onResumeInProgressQcm && (
          <section className="bg-amber-50/75 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-500/20 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="text-[11px] font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                QCM en cours · {inProgressQcm.answeredCount}/{inProgressQcm.totalQuestions}{' '}
                répondues
              </div>
              <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                {inProgressQcm.title}
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-400 truncate">
                {inProgressQcm.lessonTitle}
              </div>
            </div>

            <button
              type="button"
              onClick={() => onResumeInProgressQcm(inProgressQcm)}
              className="group min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Reprendre</span>
              <ArrowRight className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
            </button>
          </section>
        )}

        {isSearchActive ? (
          <div className="space-y-4">
            {matchedSearchQcms.length === 0 && matchedSearchLessons.length === 0 ? (
              <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                Aucun cours ni QCM ne correspond à « {qcmSearch.trim()} ».
              </div>
            ) : (
              <>
                {matchedSearchQcms.length > 0 && (
                  <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-2.5">
                    <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                      QCM trouvés ({matchedSearchQcms.length})
                    </h2>
                    <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                      {matchedSearchQcms.map((qcm) => {
                        const hostLesson = orderedLessons.find((l) => l.id === qcm.lessonId);
                        const hostMod = hostLesson
                          ? modules.find((m) => lessonBelongsToModule(hostLesson, m))
                          : undefined;
                        const targetModId = hostMod?.id || (hostLesson ? '__other__' : '');
                        const targetLessonId = hostLesson?.id || qcm.lessonId;
                        const status = getQcmLocalStatus(qcm);
                        return (
                          <button
                            key={qcm.id}
                            type="button"
                            onClick={() =>
                              openSpecificQcmFromBrowser(targetModId, targetLessonId, qcm.id)
                            }
                            className="w-full py-2.5 first:pt-1 last:pb-0 flex items-center justify-between gap-3 text-left group cursor-pointer"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-slate-100 group-hover:text-rose-700 dark:group-hover:text-rose-400 truncate">
                                {qcm.title}
                              </div>
                              <div className="text-[11.5px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                {qcm.lessonTitle} · {qcm.count} Q · {DIFFICULTY_LABELS[qcm.difficulty]}
                              </div>
                            </div>
                            <span className="text-xs font-semibold text-rose-700 dark:text-rose-400 shrink-0">
                              {status.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                {matchedSearchLessons.length > 0 && (
                  <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-2.5">
                    <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                      Cours correspondants ({matchedSearchLessons.length})
                    </h2>
                    <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                      {matchedSearchLessons.map((lesson) => {
                        const mod = modules.find((m) => lessonBelongsToModule(lesson, m));
                        const targetModId = mod?.id || '__other__';
                        const modTitle = splitModuleTitle(mod?.name || lesson.subject || 'Cours').title;
                        const ownQcms = freshAllQcms.filter(
                          (q) => q.lessonId === lesson.id && !q.lessonTitle.startsWith('Module : ')
                        );
                        return (
                          <div
                            key={lesson.id}
                            className="py-2.5 first:pt-1 last:pb-0 flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {modTitle}
                              </div>
                              <div className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {lesson.title}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {ownQcms.length > 0 ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openSpecificQcmFromBrowser(targetModId, lesson.id, ownQcms[0].id)
                                  }
                                  className="min-h-[34px] px-3 py-1 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 rounded-lg cursor-pointer"
                                >
                                  Ouvrir ({ownQcms.length})
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openCreateQcmFromBrowser(targetModId, lesson.id, 'lesson')
                                  }
                                  className="min-h-[34px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-lg cursor-pointer"
                                >
                                  <Plus className="w-3 h-3" />
                                  <span>Créer QCM</span>
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        ) : (
          <section aria-label="Modules QCM">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
              {modules.map((mod, idx) => {
                const modLessons = orderedLessons.filter((l) => lessonBelongsToModule(l, mod));
                const modQcms = freshAllQcms.filter((q) => qcmBelongsToModule(q, mod, modLessons));
                const hasDraft = modQcms.some(
                  (q) => countNonEmptyAnswers(getLocalQcmDraft(roomId, user.uid, q.id)?.answers) > 0
                );
                const cover = getModuleCover(mod.name, mod.color, mod.id);
                const { kicker, title } = splitModuleTitle(mod.name);
                const numLabel = String(idx + 1).padStart(2, '0');

                return (
                  <article
                    key={mod.id}
                    className={`group relative h-44 sm:h-48 rounded-2xl overflow-hidden ${cover.gradient} shadow-[0_6px_20px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.75)] hover:shadow-[0_18px_36px_-14px_rgba(15,23,42,0.38)] dark:hover:shadow-[0_22px_44px_-14px_rgba(0,0,0,0.9)] hover:-translate-y-0.5 active:scale-[0.99] transition-all duration-300`}
                  >
                    <ModuleCoverBackdrop cover={cover} alt={title} interactive />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/10 group-hover:ring-white/25 transition-all duration-300"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setQcmSearch('');
                        onSelectModule?.(mod.id);
                      }}
                      className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium tracking-wider uppercase text-white/65 tabular-nums">
                          {kicker ? `${numLabel} · ${kicker}` : numLabel}
                        </span>
                      </div>

                      <div className="space-y-2">
                        <h2 className="max-w-[85%] text-base sm:text-[17px] font-bold text-white font-display leading-snug line-clamp-2 [text-wrap:balance]">
                          {title}
                        </h2>

                        <div className="flex items-center justify-between gap-2 text-xs text-white/75 tabular-nums">
                          <span className="truncate">
                            {modLessons.length === 0
                              ? 'Aucun cours'
                              : `${modLessons.length} cours · ${modQcms.length} QCM${
                                  hasDraft ? ' · En cours' : ''
                                }`}
                          </span>
                          <ChevronRight
                            className="w-4 h-4 text-white/70 group-hover:text-white group-hover:translate-x-1 transition-all duration-200 shrink-0"
                            strokeWidth={1.9}
                          />
                        </div>
                      </div>
                    </button>
                  </article>
                );
              })}

              {orphanLessons.length > 0 && (
                <article
                  className={`group relative h-44 sm:h-48 rounded-2xl overflow-hidden ${orphanCover.gradient} shadow-[0_6px_20px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.75)] hover:shadow-[0_18px_36px_-14px_rgba(15,23,42,0.38)] dark:hover:shadow-[0_22px_44px_-14px_rgba(0,0,0,0.9)] hover:-translate-y-0.5 active:scale-[0.99] transition-all duration-300`}
                >
                  <ModuleCoverBackdrop cover={orphanCover} alt="Autres cours" interactive />
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/10 group-hover:ring-white/25 transition-all duration-300"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setQcmSearch('');
                      onSelectModule?.('__other__');
                    }}
                    className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl cursor-pointer"
                  >
                    <span className="text-[11px] font-medium tracking-wider uppercase text-white/65">
                      Divers
                    </span>
                    <div className="space-y-2">
                      <h2 className="max-w-[85%] text-base sm:text-[17px] font-bold text-white font-display leading-snug">
                        Autres cours
                      </h2>
                      <div className="flex items-center justify-between gap-2 text-xs text-white/75 tabular-nums">
                        <span className="truncate">{orphanLessons.length} cours</span>
                        <ChevronRight
                          className="w-4 h-4 text-white/70 group-hover:text-white group-hover:translate-x-1 transition-all duration-200 shrink-0"
                          strokeWidth={1.9}
                        />
                      </div>
                    </div>
                  </button>
                </article>
              )}
            </div>
          </section>
        )}
      </div>
    );
  }

  const totalQuestions = activeQcm?.questions.length || 0;
  const myAnsweredCount = countNonEmptyAnswers(myAttempt?.answers);
  const remainingCount = Math.max(0, totalQuestions - myAnsweredCount);
  const firstUnansweredIndex = activeQcm
    ? activeQcm.questions.findIndex((_, idx) => !(myAttempt?.answers?.[String(idx)]?.length))
    : -1;
  const progressRatio = totalQuestions > 0 ? Math.min(1, myAnsweredCount / totalQuestions) : 0;
  const myScorePct =
    myAttempt?.submitted && totalQuestions > 0
      ? Math.round((myAttempt.score / totalQuestions) * 100)
      : 0;
  const myNoteOn20 =
    myAttempt?.submitted && totalQuestions > 0
      ? formatScoreOn20(myAttempt.score, totalQuestions)
      : '0';
  const ringPct = myAttempt?.submitted ? myScorePct : Math.round(progressRatio * 100);
  const ringCircumference = 2 * Math.PI * 20;
  const ringOffset = ringCircumference - (ringPct / 100) * ringCircumference;

  const missedIndices = activeQcm && myAttempt?.submitted
    ? activeQcm.questions
        .map((q, idx) =>
          arraysEqual(myAttempt.answers?.[String(idx)] || [], q.correctIndices) ? -1 : idx
        )
        .filter((idx) => idx >= 0)
    : [];
  const correctIndicesList = activeQcm && myAttempt?.submitted
    ? activeQcm.questions
        .map((q, idx) =>
          arraysEqual(myAttempt.answers?.[String(idx)] || [], q.correctIndices) ? idx : -1
        )
        .filter((idx) => idx >= 0)
    : [];
  const drillMasteredCount = missedIndices.filter(
    (idx) =>
      drillChecked[idx] &&
      activeQcm &&
      arraysEqual(drillAnswers[idx] || [], activeQcm.questions[idx].correctIndices)
  ).length;

  const visibleQuestionIndices = activeQcm
    ? drillMode && myAttempt?.submitted
      ? missedIndices
      : myAttempt?.submitted
      ? reviewFilter === 'missed'
        ? missedIndices
        : reviewFilter === 'correct'
        ? correctIndicesList
        : activeQcm.questions.map((_, i) => i)
      : activeQcm.questions.map((_, i) => i)
    : [];

  const isGeneratorOpen = showGenerator || lessonQcms.length === 0 || generating || Boolean(genError);
  const currentModuleShortTitle = splitModuleTitle(activeModuleName || activeLesson.subject || 'Module').title;
  const currentModuleIdForBack =
    selectedModuleId ||
    modules.find((m) => lessonBelongsToModule(activeLesson, m))?.id ||
    '__other__';

  return (
    <div className="space-y-5 animate-settle">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() =>
              onSelectModule ? onSelectModule(currentModuleIdForBack) : onSelectLesson('')
            }
            className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] active:scale-[0.97] rounded-xl transition-all cursor-pointer"
          >
            <ArrowLeft
              className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
              strokeWidth={1.9}
            />
            <span className="max-w-[180px] sm:max-w-[260px] truncate">
              {currentModuleShortTitle}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectModule?.('')}
            className="min-h-[38px] inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Modules</span>
          </button>
        </div>
      </div>

      <form
        onSubmit={handleGenerateQcm}
        className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-5"
      >
        <div
          className={`flex flex-wrap items-center justify-between gap-3 ${
            isGeneratorOpen ? 'pb-4 border-b border-stone-100 dark:border-white/[0.06]' : ''
          }`}
        >
          <div className="space-y-0.5 min-w-0">
            <h1 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight truncate">
              {activeLesson.title}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {lessonQcms.length > 0 && !isGeneratorOpen
                ? `${lessonQcms.length} QCM disponibles · chacun répond sans spoiler · suppression auto après 24h`
                : '4 choix précis (A, B, C, D) par question. Suppression automatique après 24h.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0 max-w-full">
            {activeModuleLessons.length > 1 && (
              <select
                value={activeLesson.id}
                onChange={(e) => onSelectLesson(e.target.value)}
                aria-label="Changer de cours dans ce module"
                className="min-h-[38px] max-w-[220px] sm:max-w-xs px-3 py-1.5 text-xs font-medium bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              >
                {activeModuleLessons.map((l, i) => (
                  <option key={l.id} value={l.id}>
                    {String(i + 1).padStart(2, '0')}. {l.title}
                  </option>
                ))}
              </select>
            )}

            {lessonQcms.length > 0 && !generating && (
              <button
                type="button"
                onClick={() => {
                  setGenError('');
                  setGenNeedsReload(false);
                  setShowGenerator((v) => {
                    const next = !v;
                    userOpenedGeneratorRef.current = next;
                    return next;
                  });
                }}
                aria-expanded={isGeneratorOpen}
                className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-xl border transition-colors whitespace-nowrap ${
                  isGeneratorOpen
                    ? 'bg-stone-100 dark:bg-white/[0.08] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.12]'
                    : 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white hover:bg-slate-800 dark:hover:bg-stone-100'
                }`}
              >
                <Plus
                  className={`w-3.5 h-3.5 transition-transform duration-200 ${
                    isGeneratorOpen ? 'rotate-45' : ''
                  }`}
                />
                <span>{isGeneratorOpen ? 'Fermer' : 'Nouveau QCM'}</span>
              </button>
            )}
          </div>
        </div>

        {isGeneratorOpen && (
        <div className="space-y-4">
          {activeModuleLessons.length >= 2 && (
            <div>
              <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Portée du quiz <span className="font-arabic">(نطاق الأسئلة)</span>
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08]">
                <button
                  type="button"
                  disabled={generating}
                  onClick={() => setQuizScope('lesson')}
                  className={`min-h-[38px] px-3 py-1.5 text-xs rounded-lg transition-colors text-left flex items-center gap-2 truncate disabled:opacity-50 ${
                    quizScope === 'lesson'
                      ? 'bg-white dark:bg-[#192030] text-slate-900 dark:text-slate-100 shadow-xs font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 font-medium'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0" />
                  <span className="truncate">Ce cours : {activeLesson.title}</span>
                </button>
                <button
                  type="button"
                  disabled={generating}
                  onClick={() => setQuizScope('module')}
                  className={`min-h-[38px] px-3 py-1.5 text-xs rounded-lg transition-colors text-left flex items-center gap-2 truncate disabled:opacity-50 ${
                    quizScope === 'module'
                      ? 'bg-white dark:bg-[#192030] text-rose-700 dark:text-rose-400 shadow-xs font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 font-medium'
                  }`}
                >
                  <Layers className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate tabular-nums">
                    Tout le module ({activeModuleLessons.length} cours)
                  </span>
                </button>
              </div>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label
                htmlFor="qcm-question-count"
                className="text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Nombre de questions <span className="font-arabic">(عدد الأسئلة)</span>
              </label>
              <span
                className={`text-[11px] tabular-nums transition-colors ${
                  countInput !== '' &&
                  (Number.parseInt(countInput, 10) < MIN_QCM_COUNT ||
                    Number.parseInt(countInput, 10) > MAX_QCM_COUNT)
                    ? 'text-rose-700 dark:text-rose-400 font-medium'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {MIN_QCM_COUNT}–{MAX_QCM_COUNT} max
              </span>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div
                role="group"
                aria-label="Choix rapides du nombre de questions"
                className="grid grid-cols-5 gap-1 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08] flex-1"
              >
                {QCM_COUNT_PRESETS.map((preset) => {
                  const isActive = count === preset && countInput === String(preset);
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={generating}
                      onClick={() => applyCount(preset)}
                      aria-pressed={isActive}
                      className={`min-h-[38px] px-2 py-1 text-xs tabular-nums rounded-lg transition-colors whitespace-nowrap disabled:opacity-50 ${
                        isActive
                          ? 'bg-white dark:bg-[#192030] text-rose-700 dark:text-rose-400 shadow-xs font-semibold'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 font-medium'
                      }`}
                    >
                      {preset} Q
                    </button>
                  );
                })}
              </div>

              <div className="inline-flex items-center justify-between sm:justify-start gap-1 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08] shrink-0">
                <button
                  type="button"
                  disabled={generating || (countInput !== '' && Number.parseInt(countInput, 10) <= MIN_QCM_COUNT)}
                  onClick={() => stepCount(-1)}
                  aria-label="Diminuer le nombre de questions"
                  className="w-10 h-[38px] inline-flex items-center justify-center rounded-lg text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-[#192030] active:scale-95 disabled:opacity-35 disabled:pointer-events-none transition-all"
                >
                  <Minus className="w-4 h-4" />
                </button>
                <input
                  id="qcm-question-count"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="off"
                  disabled={generating}
                  value={countInput}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={handleCountInputChange}
                  onBlur={commitCountInput}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      stepCount(1);
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      stepCount(-1);
                    }
                  }}
                  aria-label="Nombre exact de questions entre 1 et 30"
                  className="flex-1 sm:flex-none sm:w-14 h-[38px] px-2 text-center text-sm font-semibold tabular-nums bg-white dark:bg-[#192030] text-slate-900 dark:text-slate-100 border border-stone-200/80 dark:border-white/[0.1] rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-600 disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={generating || (countInput !== '' && Number.parseInt(countInput, 10) >= MAX_QCM_COUNT)}
                  onClick={() => stepCount(1)}
                  aria-label="Augmenter le nombre de questions"
                  className="w-10 h-[38px] inline-flex items-center justify-center rounded-lg text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-[#192030] active:scale-95 disabled:opacity-35 disabled:pointer-events-none transition-all"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
            <div className="md:col-span-5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Format <span className="font-arabic">(الصيغة)</span>
              </label>
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as QcmFormat)}
                className="w-full min-h-[46px] px-3.5 py-2.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              >
                {Object.entries(FORMAT_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-5">
              <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Difficulté <span className="font-arabic">(الصعوبة)</span>
              </span>
              <div className="grid grid-cols-3 gap-1 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08]">
                {DIFFICULTY_OPTIONS.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setDifficulty(opt.key)}
                    className={`min-h-[38px] px-2 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                      difficulty === opt.key
                        ? 'bg-white dark:bg-[#192030] text-slate-900 dark:text-slate-100 shadow-xs font-semibold'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="md:col-span-2">
              <button
                type="submit"
                disabled={generating}
                className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap"
              >
                {generating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                {generating ? 'Création...' : 'Créer'}
              </button>
            </div>
          </div>
        </div>
        )}

        {generating && genStage && (
          <div className="bg-stone-50 dark:bg-white/[0.04] border border-stone-200 dark:border-white/[0.08] text-slate-700 dark:text-slate-300 text-xs rounded-xl px-3.5 py-2.5 flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 animate-spin shrink-0" />
            <span dir="auto" className="font-arabic">{genStage}</span>
          </div>
        )}

        {genError && (
          <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 text-xs rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
            <span dir="rtl" className="flex-1 min-w-[200px] font-arabic leading-relaxed text-right">
              {genError}
            </span>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {genNeedsReload && (
                <button
                  type="button"
                  onClick={() => void reloadAppFresh()}
                  className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-arabic font-semibold text-white bg-red-700 hover:bg-red-800 rounded-lg transition-colors"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>تحديث الصفحة</span>
                </button>
              )}
              {count > 10 && /503|504|ضغط مؤقت|تعطل/i.test(genError) && (
                <button
                  type="button"
                  onClick={() => void runGenerateQcm(10)}
                  className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-arabic font-semibold text-rose-800 dark:text-rose-200 bg-white dark:bg-[#192030] border border-rose-200 dark:border-rose-700/60 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg transition-colors"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>جرب بـ 10 أسئلة</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void runGenerateQcm()}
                className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-lg transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Réessayer
              </button>
            </div>
          </div>
        )}
      </form>

      {lessonQcms.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {lessonQcms.map((qcm) => {
            const isSelected = activeQcm?.id === qcm.id;
            const isModuleQuiz = qcm.lessonTitle.startsWith('Module : ');
            const draft = getLocalQcmDraft(roomId, user.uid, qcm.id);
            const draftCount = countNonEmptyAnswers(draft?.answers);
            const inProgressLabel =
              isSelected && myAttempt && !myAttempt.submitted && myAnsweredCount > 0
                ? `${myAnsweredCount}/${totalQuestions}`
                : !isSelected && draftCount > 0
                ? `${draftCount}/${qcm.count}`
                : '';
            return (
              <button
                key={qcm.id}
                type="button"
                onClick={() => handleSelectQcm(qcm.id)}
                className={`min-h-[38px] px-3.5 py-2 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-2 cursor-pointer ${
                  isSelected
                    ? 'bg-rose-700 text-white border-rose-700'
                    : 'bg-white dark:bg-[#121722] text-slate-700 dark:text-slate-300 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-slate-800'
                }`}
              >
                <span className="max-w-[240px] truncate">
                  {isModuleQuiz ? 'Module · ' : ''}
                  {qcm.title} · {qcm.count} Q ({DIFFICULTY_LABELS[qcm.difficulty]})
                </span>
                {inProgressLabel && (
                  <span
                    className={`text-[10px] font-semibold tabular-nums px-1.5 py-0.5 rounded-md ${
                      isSelected
                        ? 'bg-white/20 text-white'
                        : 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300'
                    }`}
                  >
                    {inProgressLabel}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {activeQcm ? (
        <div ref={qcmTopRef} className="space-y-4">
          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3.5 min-w-0">
                {/* Circular progress / score ring */}
                <div className="relative w-13 h-13 shrink-0 flex items-center justify-center">
                  <svg className="w-13 h-13 -rotate-90" viewBox="0 0 48 48" aria-hidden="true">
                    <circle
                      cx="24"
                      cy="24"
                      r="20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="4"
                      className="text-stone-100 dark:text-white/[0.08]"
                    />
                    <circle
                      cx="24"
                      cy="24"
                      r="20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringOffset}
                      className={`transition-all duration-300 ${
                        myAttempt?.submitted
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    />
                  </svg>
                  <span className="absolute text-[10px] font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {myAttempt?.submitted ? `${myNoteOn20}/20` : `${ringPct}%`}
                  </span>
                </div>

                <div className="space-y-0.5 min-w-0">
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                    {activeQcm.title}
                  </h2>
                  <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {totalQuestions} questions · Note /20 · {FORMAT_LABELS[activeQcm.format]} ·{' '}
                    {DIFFICULTY_LABELS[activeQcm.difficulty]}
                    {activeQcm.lessonTitle.startsWith('Module : ')
                      ? ` · ${activeQcm.lessonTitle}`
                      : ''}
                    {` · ${formatQcmRemainingTime(activeQcm, nowTick)}`}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 text-xs">
                <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                  <Users className="w-4 h-4 text-rose-700 dark:text-rose-400" />
                  <span>
                    Vous :{' '}
                    <strong className="tabular-nums text-slate-900 dark:text-slate-100">
                      {myAttempt?.submitted
                        ? `${myNoteOn20}/20 (${myAttempt.score}/${totalQuestions})`
                        : `${myAnsweredCount}/${totalQuestions}`}
                    </strong>
                  </span>
                </div>

                {partnerAttempts.map((pa) => {
                  const answeredCount = Object.keys(pa.answers || {}).length;
                  const partnerNoteOn20 = formatScoreOn20(pa.score, totalQuestions);
                  return (
                    <div key={pa.userId} className="text-slate-700 dark:text-slate-300 tabular-nums">
                      {pa.displayName} :{' '}
                      <strong className="text-slate-900 dark:text-slate-100">
                        {pa.submitted
                          ? `${partnerNoteOn20}/20 (${pa.score}/${totalQuestions})`
                          : `En cours (${answeredCount}/${totalQuestions})`}
                      </strong>
                    </div>
                  );
                })}

                {myAttempt?.submitted && (
                  <button
                    type="button"
                    onClick={handleRetake}
                    className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Refaire
                  </button>
                )}

                <button
                  type="button"
                  disabled={deletingQcmId === activeQcm.id}
                  onClick={() => void handleDeleteQcm(activeQcm)}
                  title={
                    confirmDeleteQcmId === activeQcm.id
                      ? 'Appuyez encore pour supprimer ce QCM'
                      : 'Supprimer ce QCM'
                  }
                  aria-label={
                    confirmDeleteQcmId === activeQcm.id
                      ? 'Confirmer la suppression du QCM'
                      : 'Supprimer ce QCM'
                  }
                  className={`min-h-[38px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl transition-all cursor-pointer disabled:opacity-50 ${
                    confirmDeleteQcmId === activeQcm.id
                      ? 'px-3 bg-red-600 text-white shadow-xs'
                      : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                  }`}
                >
                  {deletingQcmId === activeQcm.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : confirmDeleteQcmId === activeQcm.id ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Confirmer</span>
                    </>
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Optional Exam Countdown Chrono Bar (only before submission) */}
            {!myAttempt?.submitted && (
              <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 font-medium">
                    <Timer className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                    <span>Chrono examen</span>
                  </span>

                  {timerSecondsLeft === null ? (
                    <div className="inline-flex flex-wrap items-center gap-1.5">
                      <select
                        value={String(timerChoice)}
                        onChange={(e) => {
                          const v = e.target.value;
                          setTimerChoice(v === 'auto' ? 'auto' : (Number(v) as 10 | 15 | 20 | 30));
                        }}
                        aria-label="Durée du chrono"
                        className="min-h-[32px] px-2.5 py-1 text-xs bg-stone-50 dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-600 tabular-nums"
                      >
                        <option value="auto">Auto ({Math.max(1, totalQuestions)} min · 1m/Q)</option>
                        <option value="10">10 min</option>
                        <option value="15">15 min</option>
                        <option value="20">20 min</option>
                        <option value="30">30 min</option>
                      </select>
                      <button
                        type="button"
                        onClick={handleStartTimer}
                        className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-lg transition-colors"
                      >
                        <Play className="w-3 h-3" />
                        <span>Démarrer</span>
                      </button>
                    </div>
                  ) : (
                    <div className="inline-flex items-center gap-2">
                      <span
                        className={`px-2.5 py-1 rounded-lg font-mono font-bold tabular-nums border ${
                          timerExpired || timerSecondsLeft === 0
                            ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-700/60'
                            : timerSecondsLeft <= 120
                            ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-700/50'
                            : 'bg-stone-100 dark:bg-white/[0.06] text-slate-900 dark:text-slate-100 border-stone-200/80 dark:border-white/[0.08]'
                        }`}
                      >
                        {formatTimerClock(timerSecondsLeft)}
                      </span>

                      {!timerExpired && (
                        <button
                          type="button"
                          onClick={() => setTimerRunning((r) => !r)}
                          className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-lg transition-colors"
                        >
                          {timerRunning ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                          <span>{timerRunning ? 'Pause' : 'Reprendre'}</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setTimerRunning(false);
                          setTimerSecondsLeft(null);
                          setTimerExpired(false);
                        }}
                        className="min-h-[32px] px-2.5 py-1 text-xs text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 rounded-lg transition-colors"
                      >
                        Arrêter
                      </button>
                    </div>
                  )}
                </div>

                {myAnsweredCount > 0 && (
                  <div className="flex items-center gap-2 ml-auto">
                    <span className="text-slate-600 dark:text-slate-300 tabular-nums">
                      {resumedBanner ? 'Reprise auto' : 'En cours'} ·{' '}
                      <strong className="text-slate-900 dark:text-slate-100">
                        {myAnsweredCount}/{totalQuestions}
                      </strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (firstUnansweredIndex >= 0) {
                          questionRefs.current[firstUnansweredIndex]?.scrollIntoView({
                            behavior: 'smooth',
                            block: 'center',
                          });
                        } else {
                          submitCardRef.current?.scrollIntoView({
                            behavior: 'smooth',
                            block: 'center',
                          });
                        }
                      }}
                      className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 border border-rose-200/70 dark:border-rose-500/25 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <ArrowDown className="w-3 h-3" />
                      {firstUnansweredIndex >= 0
                        ? `Q${firstUnansweredIndex + 1}`
                        : 'Valider'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {!myAttempt?.submitted && timerExpired && (
              <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-red-800 dark:text-red-200">
                <span className="font-semibold">
                  Temps écoulé ! Vous pouvez valider vos réponses maintenant ou continuer la relecture.
                </span>
                {myAnsweredCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleSubmitAttempt()}
                    className="min-h-[32px] inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors"
                  >
                    <Send className="w-3 h-3" />
                    Valider maintenant
                  </button>
                )}
              </div>
            )}

            {myAttempt?.submitted && (
              <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-4 h-4" />
                    {myScorePct >= 80 ? 'Excellent !' : myScorePct >= 50 ? 'Bravo !' : 'On continue !'}{' '}
                    <span className="tabular-nums">
                      {myNoteOn20}/20 ({myAttempt.score}/{totalQuestions} bonnes réponses)
                    </span>
                  </span>
                  <span className="text-slate-500 dark:text-slate-400">
                    {missedIndices.length === 0
                      ? 'Sans faute ! Toutes les réponses sont justes.'
                      : `${missedIndices.length} question${missedIndices.length > 1 ? 's' : ''} à revoir ci-dessous.`}
                  </span>
                </div>

                {/* Error Review Filter + Focused Drill Toggle */}
                <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
                  <div
                    role="group"
                    aria-label="Filtrer les questions corrigées"
                    className="inline-flex items-center p-1 rounded-xl bg-stone-100 dark:bg-white/[0.06] border border-stone-200/80 dark:border-white/[0.08] gap-0.5"
                  >
                    {(
                      [
                        { id: 'all', label: `Toutes (${totalQuestions})` },
                        { id: 'missed', label: `À revoir (${missedIndices.length})` },
                        { id: 'correct', label: `Justes (${correctIndicesList.length})` },
                      ] as const
                    ).map((tab) => {
                      const active = !drillMode && reviewFilter === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => {
                            setDrillMode(false);
                            setReviewFilter(tab.id);
                          }}
                          className={`min-h-[32px] px-3 py-1 rounded-lg text-xs tabular-nums transition-colors ${
                            active
                              ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-white font-semibold shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 font-medium'
                          }`}
                        >
                          {tab.label}
                        </button>
                      );
                    })}
                  </div>

                  {missedIndices.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        if (drillMode) {
                          setDrillMode(false);
                        } else {
                          setDrillAnswers({});
                          setDrillChecked({});
                          setDrillMode(true);
                        }
                      }}
                      className={`min-h-[34px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-xl transition-colors ${
                        drillMode
                          ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                          : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-500/30 hover:bg-rose-100 dark:hover:bg-rose-950/60'
                      }`}
                    >
                      <Target className="w-3.5 h-3.5" />
                      <span>
                        {drillMode
                          ? 'Quitter la révision'
                          : `Réviser mes erreurs (${missedIndices.length})`}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {drillMode && myAttempt?.submitted && (
            <div className="bg-amber-50/85 dark:bg-amber-950/25 border border-amber-200/80 dark:border-amber-500/25 rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="space-y-0.5">
                <div className="font-semibold text-amber-900 dark:text-amber-200">
                  Mode révision ciblée · {missedIndices.length} question
                  {missedIndices.length > 1 ? 's' : ''} manquée
                  {missedIndices.length > 1 ? 's' : ''}
                </div>
                <p className="text-amber-800/85 dark:text-amber-300/80 tabular-nums">
                  Entraînez-vous sans affecter votre score enregistré ({drillMasteredCount}/
                  {missedIndices.length} réussies ici).
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDrillAnswers({});
                  setDrillChecked({});
                }}
                className="min-h-[32px] px-3 py-1 text-xs font-semibold text-amber-900 dark:text-amber-200 bg-white/80 dark:bg-white/[0.08] hover:bg-white dark:hover:bg-white/[0.15] rounded-lg border border-amber-200/70 dark:border-amber-500/30 transition-colors"
              >
                Recommencer les erreurs
              </button>
            </div>
          )}

          {visibleQuestionIndices.length === 0 ? (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              {reviewFilter === 'missed'
                ? 'Bravo ! Aucune erreur dans ce QCM.'
                : 'Aucune question dans ce filtre.'}
            </div>
          ) : (
            <div className="space-y-4">
              {visibleQuestionIndices.map((qIdx) => {
                const q = activeQcm.questions[qIdx];
                if (!q) return null;

                const isDrill = drillMode && Boolean(myAttempt?.submitted);
                const isDrillChecked = isDrill && Boolean(drillChecked[qIdx]);
                const myChoice = isDrill
                  ? drillAnswers[qIdx] || []
                  : myAttempt?.answers?.[String(qIdx)] || [];
                const showCorrection = isDrill ? isDrillChecked : Boolean(myAttempt?.submitted);
                const isCorrect = showCorrection && arraysEqual(myChoice, q.correctIndices);

                return (
                  <div
                    key={q.id || qIdx}
                    ref={(el) => {
                      questionRefs.current[qIdx] = el;
                    }}
                    className="scroll-mt-20 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-3.5"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="space-y-1">
                        <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          Question {qIdx + 1} · {q.sectionRef}
                          {q.type === 'multiple_choice' && ' · Plusieurs réponses possibles'}
                        </div>
                        <p className="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100 leading-relaxed">
                          {q.prompt}
                        </p>
                      </div>
                      {showCorrection && (
                        <div
                          className={`inline-flex items-center gap-1 text-xs font-semibold shrink-0 ${
                            isCorrect
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {isCorrect ? (
                            <>
                              <CheckCircle2 className="w-4 h-4" /> Juste
                            </>
                          ) : (
                            <>
                              <XCircle className="w-4 h-4" /> À revoir
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      {q.options.map((opt, optIdx) => {
                        const chosenByMe = myChoice.includes(optIdx);
                        const isRightOption = q.correctIndices.includes(optIdx);
                        const partnersWhoChose =
                          !isDrill && showCorrection
                            ? partnerAttempts.filter(
                                (pa) =>
                                  pa.submitted && (pa.answers?.[String(qIdx)] || []).includes(optIdx)
                              )
                            : [];

                        let optClass =
                          'border-stone-200 dark:border-white/[0.08] bg-stone-50/70 dark:bg-[#0b0e14] hover:bg-stone-100/80 dark:hover:bg-white/[0.05] text-slate-800 dark:text-slate-200';
                        let badgeClass =
                          'bg-white dark:bg-[#121722] border-stone-200 dark:border-white/[0.1] text-slate-700 dark:text-slate-300';

                        if (!showCorrection && chosenByMe) {
                          optClass =
                            'border-rose-600 dark:border-rose-500 bg-rose-50/80 dark:bg-rose-950/35 text-rose-950 dark:text-rose-100 font-medium ring-1 ring-rose-600/20';
                          badgeClass = 'bg-rose-700 border-rose-700 text-white';
                        } else if (showCorrection) {
                          if (isRightOption) {
                            optClass =
                              'border-emerald-500 dark:border-emerald-600 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-950 dark:text-emerald-100 font-medium';
                            badgeClass = 'bg-emerald-600 border-emerald-600 text-white';
                          } else if (chosenByMe && !isRightOption) {
                            optClass =
                              'border-red-400 dark:border-red-700 bg-red-50 dark:bg-red-950/45 text-red-900 dark:text-red-200';
                            badgeClass = 'bg-red-600 border-red-600 text-white';
                          }
                        }

                        return (
                          <button
                            key={optIdx}
                            type="button"
                            disabled={showCorrection}
                            onClick={() =>
                              isDrill
                                ? handleToggleDrillOption(qIdx, optIdx, q)
                                : handleToggleOption(qIdx, optIdx, q)
                            }
                            className={`w-full min-h-[48px] text-left px-4 py-2.5 text-sm border rounded-xl transition-all duration-150 flex items-center justify-between gap-3 ${optClass}`}
                          >
                            <span className="flex items-start gap-3">
                              <span
                                className={`inline-flex items-center justify-center w-6 h-6 rounded-md border text-xs font-semibold tabular-nums shrink-0 mt-0.5 transition-colors ${badgeClass}`}
                              >
                                {String.fromCharCode(65 + optIdx)}
                              </span>
                              <span className="leading-snug">{opt}</span>
                            </span>
                            {partnersWhoChose.length > 0 && (
                              <span className="inline-flex items-center gap-1 text-xs text-slate-600 dark:text-slate-400 shrink-0">
                                <Users className="w-3 h-3" />
                                {partnersWhoChose.map((p) => p.displayName).join(', ')}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {isDrill && !isDrillChecked && (
                      <div className="pt-1 flex justify-end">
                        <button
                          type="button"
                          disabled={myChoice.length === 0}
                          onClick={() =>
                            setDrillChecked((prev) => ({
                              ...prev,
                              [qIdx]: true,
                            }))
                          }
                          className="min-h-[36px] inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-45 rounded-xl transition-colors"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Vérifier</span>
                        </button>
                      </div>
                    )}

                    {showCorrection && (
                      <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-2 text-xs">
                        <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                          <strong className="text-slate-900 dark:text-slate-100">Correction : </strong>
                          {q.explanationFrench}
                        </p>
                        <p
                          dir="rtl"
                          className="font-arabic text-slate-700 dark:text-slate-300 leading-relaxed text-right"
                        >
                          <strong className="text-slate-900 dark:text-slate-100">بالدارجة : </strong>
                          {q.explanationDarija}
                        </p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div
            ref={submitCardRef}
            className="scroll-mt-20 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            {myAttempt?.submitted ? (
              <>
                <div className="space-y-0.5">
                  <div className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>
                      {myScorePct >= 80
                        ? 'Excellent !'
                        : myScorePct >= 50
                        ? 'Bravo !'
                        : 'On continue !'}{' '}
                      <span className="tabular-nums">
                        {myNoteOn20}/20 ({myAttempt.score}/{totalQuestions})
                      </span>
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {drillMode
                      ? `Mode révision : ${drillMasteredCount}/${missedIndices.length} erreurs maîtrisées.`
                      : 'Les corrections bilingues sont affichées sous chaque question.'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  {drillMode && (
                    <button
                      type="button"
                      onClick={() => setDrillMode(false)}
                      className="flex-1 sm:flex-initial min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors"
                    >
                      Quitter la révision
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => qcmTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                    className="flex-1 sm:flex-initial min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                    Revoir depuis la Q1
                  </button>
                  <button
                    type="button"
                    onClick={handleRetake}
                    className="flex-1 sm:flex-initial min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Refaire
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="space-y-0.5">
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                    {myAnsweredCount}/{totalQuestions} questions répondues
                  </div>
                  <p
                    className={`text-xs ${
                      remainingCount === 0 && totalQuestions > 0
                        ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {remainingCount === 0 && totalQuestions > 0
                      ? 'Tout est prêt — vous pouvez valider votre quiz.'
                      : myAnsweredCount === 0
                      ? 'Répondez aux questions ci-dessus puis validez ici.'
                      : `Il reste ${remainingCount} question${remainingCount > 1 ? 's' : ''} sans réponse.`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleSubmitAttempt}
                  disabled={!myAttempt || myAnsweredCount === 0}
                  className="w-full sm:w-auto min-h-[48px] inline-flex items-center justify-center gap-2 px-6 py-2.5 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-xl transition-colors shadow-xs"
                >
                  <Send className="w-4 h-4" />
                  Valider mes réponses
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center text-sm text-slate-600 dark:text-slate-400">
          Aucun QCM généré pour ce cours pour l&apos;instant. Choisissez vos paramètres ci-dessus pour
          lancer votre premier quiz à deux.
        </div>
      )}
    </div>
  );
};
