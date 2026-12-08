import type {
  LessonDocument,
  ModuleItem,
  QcmAttemptDocument,
  QcmDocument,
  RoomMember,
  StudyRoom,
} from '../types/cahier';

export interface CachedRoomBundle {
  room: StudyRoom | null;
  members: RoomMember[];
  modules: ModuleItem[];
  lessons: LessonDocument[];
  qcms: QcmDocument[];
  savedAt: number;
}

const PREFIX = 'mc_offline_v1';
const DRAFT_PREFIX = 'mc_qcm_draft_v1';
export const QCM_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function extractTimestampMs(ts: unknown): number | null {
  if (!ts) return null;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof ts === 'object') {
    const obj = ts as {
      toMillis?: () => number;
      seconds?: number;
      _seconds?: number;
    };
    if (typeof obj.toMillis === 'function') {
      try {
        const ms = obj.toMillis();
        return Number.isFinite(ms) ? ms : null;
      } catch {
        // ignore
      }
    }
    const secs = typeof obj.seconds === 'number' ? obj.seconds : obj._seconds;
    if (typeof secs === 'number' && Number.isFinite(secs) && secs > 0) {
      return secs * 1000;
    }
  }
  return null;
}

export function getQcmCreatedAtMs(
  qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>
): number | null {
  const fromCreated = extractTimestampMs(qcm.createdAt);
  if (fromCreated !== null) return fromCreated;
  const fromUpdated = extractTimestampMs(qcm.updatedAt);
  if (fromUpdated !== null) return fromUpdated;
  const idMatch = /^qcm_(\d{10,15})$/.exec(qcm.id);
  if (idMatch) {
    const parsed = Number(idMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function isQcmExpired(
  qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>,
  nowMs = Date.now()
): boolean {
  const createdMs = getQcmCreatedAtMs(qcm);
  if (createdMs === null) return false;
  return nowMs - createdMs >= QCM_TTL_MS;
}

export function formatQcmRemainingTime(
  qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>,
  nowMs = Date.now()
): string {
  const createdMs = getQcmCreatedAtMs(qcm);
  if (createdMs === null) return 'Expire dans 24h';
  const remainingMs = Math.max(0, createdMs + QCM_TTL_MS - nowMs);
  if (remainingMs <= 0) return 'Expiré';
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 2) return 'Expire bientôt';
  if (totalMinutes < 60) return `Expire dans ${totalMinutes} min`;
  const hours = Math.floor(remainingMs / 3_600_000);
  const mins = Math.floor((remainingMs % 3_600_000) / 60_000);
  if (hours >= 2 || mins === 0) return `Expire dans ${hours}h`;
  return `Expire dans ${hours}h ${mins}m`;
}

function safeReadJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function stripHeavyFigures(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const bundle = value as Partial<CachedRoomBundle>;
  if (!Array.isArray(bundle.lessons)) return value;
  return {
    ...bundle,
    lessons: bundle.lessons.map((lesson) => {
      const sections = lesson?.cahierData?.sections;
      if (!Array.isArray(sections)) return lesson;
      return {
        ...lesson,
        cahierData: {
          ...lesson.cahierData,
          sections: sections.map((sec) => {
            if (!sec.figures || sec.figures.length === 0) return sec;
            const { figures: _omitted, ...rest } = sec;
            return rest;
          }),
        },
      };
    }),
  };
}

function safeWriteJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Prune older attempt caches if storage quota is tight, then retry once
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(`${PREFIX}_attempts_`)) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Final fallback: keep full text offline even when base64 figures exceed ~5 MB localStorage
      // (Firestore IndexedDB persistentLocalCache still holds full figure images offline)
      try {
        localStorage.setItem(key, JSON.stringify(stripHeavyFigures(value)));
      } catch {
        // Ignore storage quota errors gracefully
      }
    }
  }
}

export function getCachedActiveRoomId(uid: string): string {
  try {
    return localStorage.getItem(`${PREFIX}_active_room_${uid}`) || '';
  } catch {
    return '';
  }
}

export function setCachedActiveRoomId(uid: string, roomId: string): void {
  try {
    if (roomId) {
      localStorage.setItem(`${PREFIX}_active_room_${uid}`, roomId);
    } else {
      localStorage.removeItem(`${PREFIX}_active_room_${uid}`);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getCachedRooms(uid: string): StudyRoom[] {
  return safeReadJson<StudyRoom[]>(`${PREFIX}_rooms_${uid}`) || [];
}

export function saveCachedRooms(uid: string, rooms: StudyRoom[]): void {
  safeWriteJson(`${PREFIX}_rooms_${uid}`, rooms);
}

export function getCachedRoomData(roomId: string): CachedRoomBundle | null {
  if (!roomId) return null;
  const bundle = safeReadJson<CachedRoomBundle>(`${PREFIX}_room_${roomId}`);
  if (!bundle) return null;
  const now = Date.now();
  const rawQcms = Array.isArray(bundle.qcms) ? bundle.qcms : [];
  const activeQcms = rawQcms.filter((q) => !isQcmExpired(q, now));
  if (activeQcms.length !== rawQcms.length) {
    const cleaned = { ...bundle, qcms: activeQcms };
    safeWriteJson(`${PREFIX}_room_${roomId}`, cleaned);
    return cleaned;
  }
  return bundle;
}

export function saveCachedRoomData(
  roomId: string,
  patch: Partial<Omit<CachedRoomBundle, 'savedAt'>>
): void {
  if (!roomId) return;
  const now = Date.now();
  const existing = getCachedRoomData(roomId) || {
    room: null,
    members: [],
    modules: [],
    lessons: [],
    qcms: [],
    savedAt: now,
  };
  const nextQcms = (patch.qcms !== undefined ? patch.qcms : existing.qcms).filter(
    (q) => !isQcmExpired(q, now)
  );
  safeWriteJson(`${PREFIX}_room_${roomId}`, {
    ...existing,
    ...patch,
    qcms: nextQcms,
    savedAt: now,
  });
}

export function getCachedQcmAttempts(roomId: string, qcmId: string): QcmAttemptDocument[] {
  if (!roomId || !qcmId) return [];
  return safeReadJson<QcmAttemptDocument[]>(`${PREFIX}_attempts_${roomId}_${qcmId}`) || [];
}

export function saveCachedQcmAttempts(
  roomId: string,
  qcmId: string,
  attempts: QcmAttemptDocument[]
): void {
  if (!roomId || !qcmId) return;
  safeWriteJson(`${PREFIX}_attempts_${roomId}_${qcmId}`, attempts);
}

export function purgeQcmFromLocalCache(
  roomId: string,
  qcmId: string,
  userId?: string
): void {
  if (!roomId || !qcmId) return;
  try {
    localStorage.removeItem(`${PREFIX}_attempts_${roomId}_${qcmId}`);
    if (userId) {
      localStorage.removeItem(`${DRAFT_PREFIX}_${roomId}_${userId}_${qcmId}`);
      clearActiveQcmResume(roomId, userId, qcmId);
    }
    const selPrefix = `${DRAFT_PREFIX}_sel_${roomId}_`;
    const draftRoomPrefix = `${DRAFT_PREFIX}_${roomId}_`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith(selPrefix) && localStorage.getItem(k) === qcmId) {
        localStorage.removeItem(k);
      } else if (k.startsWith(draftRoomPrefix) && k.endsWith(`_${qcmId}`)) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

export function pruneStaleQcmCacheKeys(
  roomId: string,
  activeQcmIds: Set<string>,
  userId?: string
): void {
  if (!roomId) return;
  try {
    const attemptPrefix = `${PREFIX}_attempts_${roomId}_`;
    const draftPrefix = userId ? `${DRAFT_PREFIX}_${roomId}_${userId}_` : '';
    const selPrefix = userId ? `${DRAFT_PREFIX}_sel_${roomId}_${userId}_` : '';
    const resumeKey = userId ? `${DRAFT_PREFIX}_resume_${roomId}_${userId}` : '';

    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;

      if (k.startsWith(attemptPrefix)) {
        const qcmId = k.slice(attemptPrefix.length);
        if (qcmId && !activeQcmIds.has(qcmId)) {
          localStorage.removeItem(k);
        }
      } else if (draftPrefix && k.startsWith(draftPrefix)) {
        const qcmId = k.slice(draftPrefix.length);
        if (qcmId && !activeQcmIds.has(qcmId)) {
          localStorage.removeItem(k);
        }
      } else if (selPrefix && k.startsWith(selPrefix)) {
        const val = localStorage.getItem(k) || '';
        if (val && !activeQcmIds.has(val)) {
          localStorage.removeItem(k);
        }
      }
    }

    if (resumeKey && userId) {
      const resume = getActiveQcmResume(roomId, userId);
      if (resume && !activeQcmIds.has(resume.qcmId)) {
        localStorage.removeItem(resumeKey);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

// --- Protected QCM draft & resume helpers (separate prefix so room cache pruning never deletes them) ---

export interface LocalQcmDraft {
  roomId: string;
  qcmId: string;
  lessonId: string;
  userId: string;
  answers: Record<string, number[]>;
  currentIndex: number;
  totalQuestions: number;
  updatedAt: number;
}

export interface ActiveQcmResumeInfo {
  roomId: string;
  userId: string;
  lessonId: string;
  qcmId: string;
  title: string;
  lessonTitle: string;
  answeredCount: number;
  totalQuestions: number;
  currentIndex: number;
  wasOnQcmTab: boolean;
  updatedAt: number;
}

export function countNonEmptyAnswers(answers?: Record<string, number[]> | null): number {
  if (!answers || typeof answers !== 'object') return 0;
  return Object.values(answers).filter((chosen) => Array.isArray(chosen) && chosen.length > 0)
    .length;
}

function writeSmallJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // If localStorage is full because of big cached bundles, strip only non-draft attempt caches once
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(`${PREFIX}_attempts_`)) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors gracefully
    }
  }
}

export function getLocalQcmDraft(
  roomId: string,
  userId: string,
  qcmId: string
): LocalQcmDraft | null {
  if (!roomId || !userId || !qcmId) return null;
  const key = `${DRAFT_PREFIX}_${roomId}_${userId}_${qcmId}`;
  const draft = safeReadJson<LocalQcmDraft>(key);
  if (!draft || typeof draft.answers !== 'object') return null;
  if (typeof draft.updatedAt === 'number' && Date.now() - draft.updatedAt >= QCM_TTL_MS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
    return null;
  }
  return draft;
}

export function saveLocalQcmDraft(draft: LocalQcmDraft): void {
  if (!draft.roomId || !draft.userId || !draft.qcmId) return;
  writeSmallJson(`${DRAFT_PREFIX}_${draft.roomId}_${draft.userId}_${draft.qcmId}`, draft);
}

export function clearLocalQcmDraft(roomId: string, userId: string, qcmId: string): void {
  if (!roomId || !userId || !qcmId) return;
  try {
    localStorage.removeItem(`${DRAFT_PREFIX}_${roomId}_${userId}_${qcmId}`);
  } catch {
    // Ignore storage errors
  }
}

export function getSelectedQcmForLesson(
  roomId: string,
  userId: string,
  lessonId: string
): string {
  if (!roomId || !userId || !lessonId) return '';
  try {
    return localStorage.getItem(`${DRAFT_PREFIX}_sel_${roomId}_${userId}_${lessonId}`) || '';
  } catch {
    return '';
  }
}

export function setSelectedQcmForLesson(
  roomId: string,
  userId: string,
  lessonId: string,
  qcmId: string
): void {
  if (!roomId || !userId || !lessonId) return;
  try {
    const key = `${DRAFT_PREFIX}_sel_${roomId}_${userId}_${lessonId}`;
    if (qcmId) {
      localStorage.setItem(key, qcmId);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getActiveQcmResume(
  roomId: string,
  userId: string
): ActiveQcmResumeInfo | null {
  if (!roomId || !userId) return null;
  const key = `${DRAFT_PREFIX}_resume_${roomId}_${userId}`;
  const info = safeReadJson<ActiveQcmResumeInfo>(key);
  if (!info || !info.qcmId || !info.lessonId) return null;
  if (typeof info.updatedAt === 'number' && Date.now() - info.updatedAt >= QCM_TTL_MS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
    return null;
  }
  return info;
}

export function saveActiveQcmResume(info: ActiveQcmResumeInfo): void {
  if (!info.roomId || !info.userId || !info.qcmId || !info.lessonId) return;
  writeSmallJson(`${DRAFT_PREFIX}_resume_${info.roomId}_${info.userId}`, info);
}

export function setActiveQcmTabState(
  roomId: string,
  userId: string,
  wasOnQcmTab: boolean
): void {
  const existing = getActiveQcmResume(roomId, userId);
  if (!existing || existing.wasOnQcmTab === wasOnQcmTab) return;
  saveActiveQcmResume({ ...existing, wasOnQcmTab });
}

export function clearActiveQcmResume(
  roomId: string,
  userId: string,
  onlyIfQcmId?: string
): void {
  if (!roomId || !userId) return;
  try {
    const key = `${DRAFT_PREFIX}_resume_${roomId}_${userId}`;
    if (onlyIfQcmId) {
      const existing = getActiveQcmResume(roomId, userId);
      if (existing && existing.qcmId !== onlyIfQcmId) return;
    }
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

