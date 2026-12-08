import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownAZ,
  ArrowLeft,
  BookCopy,
  BookOpen,
  Check,
  Clock,
  FileText,
  GitBranch,
  Headphones,
  LayoutGrid,
  ListChecks,
  Lock,
  LogOut,
  Megaphone,
  Pencil,
  Plus,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { onAuthStateChanged, signOut, type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  where,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, commitOfflineSafe, db, handleFirestoreError, OperationType } from './lib/firebase';
import { getUtf8ByteLength, MAX_FIRESTORE_CAHIER_BYTES, wakeUpApiServer } from './lib/apiClient';
import { deletePodcastAudio } from './lib/podcastAudioStore';
import {
  getActiveQcmResume,
  getCachedActiveRoomId,
  getCachedRoomData,
  getCachedRooms,
  isQcmExpired,
  pruneStaleQcmCacheKeys,
  purgeQcmFromLocalCache,
  saveCachedRoomData,
  saveCachedRooms,
  setActiveQcmTabState,
  setCachedActiveRoomId,
  type ActiveQcmResumeInfo,
} from './lib/offlineCache';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthAndRoomGate } from './components/AuthAndRoomGate';
import { ModulesDashboard } from './components/ModulesDashboard';
import { ModuleCoverBanner } from './components/ModuleCoverBanner';
import { LessonUploader } from './components/LessonUploader';
import { CahierNotebook } from './components/CahierNotebook';
import { MindMapView } from './components/MindMapView';
import { PodcastView } from './components/PodcastView';
import { PolycopView } from './components/PolycopView';
import { QcmWorkspace } from './components/QcmWorkspace';
import { RulesEditor } from './components/RulesEditor';
import { RoomPanel } from './components/RoomPanel';
import { AdminPanel } from './components/AdminPanel';
import { OfflineIndicator } from './components/OfflineIndicator';
import { ThemeToggle } from './components/ThemeToggle';
import {
  applyThemeToDocument,
  getStoredThemeMode,
  getSystemPrefersDark,
  resolveIsDark,
  saveThemeMode,
  subscribeSystemTheme,
  type ThemeMode,
} from './lib/theme';
import {
  getStoredLessonSortMode,
  saveLessonSortMode,
  sortLessonsByMode,
  type LessonSortMode,
} from './lib/lessonSort';
import { DEFAULT_APP_SETTINGS, isSuperAdminUser } from './constants/admin';
import { DEFAULT_CAHIER_RULES } from './constants/defaultRules';
import { DEFAULT_IPS1_MODULES } from './constants/defaultModules';
import { splitModuleTitle } from './constants/moduleCovers';
import appLogo from './assets/images/app_logo_cahier_1796723859847.jpg';
import type {
  AppSettings,
  CahierData,
  LessonDocument,
  MindMapData,
  ModuleItem,
  PodcastData,
  QcmDocument,
  RoomMember,
  StudyRoom,
} from './types/cahier';

type ActiveTab = 'modules' | 'polycop' | 'qcm' | 'rules' | 'room' | 'admin';
type LessonViewMode = 'cahier' | 'mindmap' | 'podcast';

function getInitialRoomCodeFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  return (params.get('room') || '').trim().toUpperCase();
}

function MonCahierApp() {
  const [themeMode, setThemeMode] = useState<ThemeMode>(getStoredThemeMode);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);
  const isDark = resolveIsDark(themeMode, systemDark);
  const hasThemeMountedRef = useRef(false);
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [existingRooms, setExistingRooms] = useState<StudyRoom[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>('');
  const [room, setRoom] = useState<StudyRoom | null>(null);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [lessons, setLessons] = useState<LessonDocument[]>([]);
  const [qcms, setQcms] = useState<QcmDocument[]>([]);
  const [selectedModuleId, setSelectedModuleId] = useState<string>('');
  const [selectedLessonId, setSelectedLessonId] = useState<string>('');
  const [lessonViewMode, setLessonViewMode] = useState<LessonViewMode>('cahier');
  const [activeTab, setActiveTab] = useState<ActiveTab>('modules');
  const [polycopModuleId, setPolycopModuleId] = useState<string>('all');
  const [showUploader, setShowUploader] = useState(false);
  const [showExitHint, setShowExitHint] = useState(false);
  const [confirmDeleteLessonId, setConfirmDeleteLessonId] = useState<string>('');
  const [editingLessonId, setEditingLessonId] = useState<string>('');
  const [editingLessonTitle, setEditingLessonTitle] = useState<string>('');
  const [preferredQcmId, setPreferredQcmId] = useState<string>('');
  const [resumeTick, setResumeTick] = useState<number>(0);
  const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [dismissedAnnouncement, setDismissedAnnouncement] = useState<string>('');
  const [standaloneAdmin, setStandaloneAdmin] = useState<boolean>(false);
  const [lessonSortMode, setLessonSortMode] = useState<LessonSortMode>(getStoredLessonSortMode);

  const handleSetLessonSortMode = (next: LessonSortMode) => {
    setLessonSortMode(next);
    saveLessonSortMode(next);
  };

  const isAdmin = isSuperAdminUser(user);

  const seededRoomsRef = useRef<Set<string>>(new Set());
  const purgedExpiredQcmIdsRef = useRef<Set<string>>(new Set());
  const historyInitRoomRef = useRef<string>('');
  const restoredQcmRoomRef = useRef<string>('');
  const exitTimerRef = useRef<number | null>(null);
  const navStateRef = useRef({
    activeTab,
    selectedModuleId,
    selectedLessonId,
    lessonViewMode,
    showUploader,
  });
  navStateRef.current = {
    activeTab,
    selectedModuleId,
    selectedLessonId,
    lessonViewMode,
    showUploader,
  };

  const initialUrlRoom = getInitialRoomCodeFromUrl();

  // Subscribe live to OS dark/light mode changes so 'auto' switches automatically
  useEffect(() => {
    return subscribeSystemTheme((prefersDark) => {
      setSystemDark(prefersDark);
    });
  }, []);

  useEffect(() => {
    applyThemeToDocument(isDark, hasThemeMountedRef.current);
    hasThemeMountedRef.current = true;
  }, [isDark]);

  // Gently wake sleeping preview server when returning to the app after >2 min idle
  useEffect(() => {
    let lastPingAt = Date.now();
    const maybeWake = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      const now = Date.now();
      if (now - lastPingAt < 120_000) return;
      lastPingAt = now;
      void wakeUpApiServer();
    };
    document.addEventListener('visibilitychange', maybeWake);
    window.addEventListener('online', maybeWake);
    return () => {
      document.removeEventListener('visibilitychange', maybeWake);
      window.removeEventListener('online', maybeWake);
    };
  }, []);

  const handleSetThemeMode = (next: ThemeMode) => {
    setThemeMode(next);
    saveThemeMode(next);
  };

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      setAuthLoading(false);
      if (u) {
        const cachedRooms = getCachedRooms(u.uid);
        if (cachedRooms.length > 0) {
          setExistingRooms(cachedRooms);
        }
        const cachedRoomId = getCachedActiveRoomId(u.uid);
        if (cachedRoomId && !initialUrlRoom) {
          setActiveRoomId(cachedRoomId);
        }

        try {
          const userRef = doc(db, 'users', u.uid);
          const userSnap = await getDoc(userRef);
          if (userSnap.exists()) {
            const data = userSnap.data() as { activeRoomId?: string };
            if (data.activeRoomId && !initialUrlRoom) {
              setActiveRoomId(data.activeRoomId);
              setCachedActiveRoomId(u.uid, data.activeRoomId);
            }
          } else if (navigator.onLine && u.emailVerified) {
            await setDoc(userRef, {
              uid: u.uid,
              displayName: (u.displayName || 'Étudiant').slice(0, 120),
              email: (u.email || 'user@example.com').slice(0, 200),
              activeRoomId: cachedRoomId || '',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        } catch {
          // Offline or initial lookup before profile exists — cachedRoomId already restored
        }
      } else {
        setActiveRoomId('');
        setRoom(null);
        setModules([]);
        setLessons([]);
        setQcms([]);
        setStandaloneAdmin(false);
        setAppSettings(DEFAULT_APP_SETTINGS);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!user) return;
    const roomsQuery = query(
      collection(db, 'rooms'),
      where('memberUids', 'array-contains', user.uid),
      limit(20)
    );
    const unsub = onSnapshot(
      roomsQuery,
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StudyRoom, 'id'>),
        }));
        if (list.length > 0 || navigator.onLine) {
          setExistingRooms(list);
          saveCachedRooms(user.uid, list);
        }
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.LIST, 'rooms');
        }
      }
    );
    return () => unsub();
  }, [user]);

  // Subscribe once to global admin settings (announcement, maintenance, locks)
  useEffect(() => {
    if (!user || !user.emailVerified) {
      setAppSettings(DEFAULT_APP_SETTINGS);
      return;
    }
    const unsub = onSnapshot(
      doc(db, 'appSettings', 'global'),
      (snap) => {
        if (!snap.exists()) {
          setAppSettings(DEFAULT_APP_SETTINGS);
          return;
        }
        const data = snap.data() as Partial<AppSettings>;
        setAppSettings({
          announcement: typeof data.announcement === 'string' ? data.announcement : '',
          maintenanceMode: Boolean(data.maintenanceMode),
          maintenanceMessage:
            typeof data.maintenanceMessage === 'string' && data.maintenanceMessage.trim()
              ? data.maintenanceMessage
              : DEFAULT_APP_SETTINGS.maintenanceMessage,
          allowNewRooms: data.allowNewRooms !== false,
          allowUploads: data.allowUploads !== false,
          updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
          updatedAt: data.updatedAt,
        });
      },
      () => {
        // Non-fatal fallback to defaults if offline or doc unreadable
      }
    );
    return () => unsub();
  }, [user]);

  // Defensive guard: never allow non-admin state to sit on 'admin' tab
  useEffect(() => {
    if (!isAdmin) {
      if (activeTab === 'admin') setActiveTab('modules');
      if (standaloneAdmin) setStandaloneAdmin(false);
    }
  }, [isAdmin, activeTab, standaloneAdmin]);

  useEffect(() => {
    if (!user || !activeRoomId) {
      setRoom(null);
      setMembers([]);
      setModules([]);
      setLessons([]);
      setQcms([]);
      return;
    }

    setCachedActiveRoomId(user.uid, activeRoomId);

    const purgeExpiredQcms = (expiredList: QcmDocument[]) => {
      if (expiredList.length === 0) return;
      for (const q of expiredList) {
        purgeQcmFromLocalCache(activeRoomId, q.id, user.uid);
        if (!navigator.onLine || purgedExpiredQcmIdsRef.current.has(q.id)) continue;
        purgedExpiredQcmIdsRef.current.add(q.id);
        void (async () => {
          try {
            await deleteDoc(
              doc(db, 'rooms', activeRoomId, 'qcms', q.id, 'attempts', user.uid)
            ).catch(() => {});
            await deleteDoc(doc(db, 'rooms', activeRoomId, 'qcms', q.id));
          } catch {
            // Allow retry on future cycle if delete failed transiently
            purgedExpiredQcmIdsRef.current.delete(q.id);
          }
        })();
      }
      setResumeTick((t) => t + 1);
    };

    // Instant offline/cold-boot hydration before Firestore snapshots emit
    const cached = getCachedRoomData(activeRoomId);
    if (cached) {
      if (cached.room) setRoom(cached.room);
      if (cached.members.length > 0) setMembers(cached.members);
      if (cached.modules.length > 0) setModules(cached.modules);
      if (cached.lessons.length > 0) setLessons(cached.lessons);
      if (cached.qcms.length > 0) {
        const now = Date.now();
        const activeCachedQcms = cached.qcms.filter((q) => !isQcmExpired(q, now));
        setQcms(activeCachedQcms);
      }
    }

    const unsubRoom = onSnapshot(
      doc(db, 'rooms', activeRoomId),
      (snap) => {
        if (!snap.exists()) {
          if (!navigator.onLine && getCachedRoomData(activeRoomId)?.room) {
            return;
          }
          setRoom(null);
          setActiveRoomId('');
          return;
        }
        const data = { id: snap.id, ...(snap.data() as Omit<StudyRoom, 'id'>) };
        setRoom(data);
        saveCachedRoomData(activeRoomId, { room: data });
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.GET, `rooms/${activeRoomId}`);
        }
      }
    );

    const unsubMembers = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'members'), limit(10)),
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<RoomMember, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          setMembers(list);
          saveCachedRoomData(activeRoomId, { members: list });
        }
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.LIST, `rooms/${activeRoomId}/members`);
        }
      }
    );

    const unsubModules = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'modules'), orderBy('order', 'asc'), limit(100)),
      async (snap) => {
        if (
          snap.empty &&
          !snap.metadata.fromCache &&
          navigator.onLine &&
          !seededRoomsRef.current.has(activeRoomId)
        ) {
          seededRoomsRef.current.add(activeRoomId);
          try {
            for (const mod of DEFAULT_IPS1_MODULES) {
              await setDoc(doc(db, 'rooms', activeRoomId, 'modules', mod.id), {
                name: mod.name,
                color: mod.color,
                order: mod.order,
                createdBy: user.uid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
          } catch (seedErr) {
            handleFirestoreError(seedErr, OperationType.CREATE, `rooms/${activeRoomId}/modules`);
          }
          return;
        }
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<ModuleItem, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          setModules(list);
          saveCachedRoomData(activeRoomId, { modules: list });
        }
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.LIST, `rooms/${activeRoomId}/modules`);
        }
      }
    );

    const unsubLessons = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'lessons'), orderBy('createdAt', 'desc'), limit(150)),
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<LessonDocument, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          setLessons(list);
          saveCachedRoomData(activeRoomId, { lessons: list });
        }
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.LIST, `rooms/${activeRoomId}/lessons`);
        }
      }
    );

    const unsubQcms = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'qcms'), orderBy('createdAt', 'desc'), limit(200)),
      (snap) => {
        const now = Date.now();
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<QcmDocument, 'id'>),
        }));
        const activeList: QcmDocument[] = [];
        const expiredList: QcmDocument[] = [];
        for (const q of list) {
          if (isQcmExpired(q, now)) {
            expiredList.push(q);
          } else {
            activeList.push(q);
          }
        }
        if (expiredList.length > 0) {
          purgeExpiredQcms(expiredList);
        }
        if (list.length > 0 || !snap.metadata.fromCache) {
          setQcms(activeList);
          saveCachedRoomData(activeRoomId, { qcms: activeList });
        }
        if (!snap.metadata.fromCache) {
          pruneStaleQcmCacheKeys(
            activeRoomId,
            new Set(activeList.map((q) => q.id)),
            user.uid
          );
        }
      },
      (err) => {
        if (navigator.onLine) {
          handleFirestoreError(err, OperationType.LIST, `rooms/${activeRoomId}/qcms`);
        }
      }
    );

    const runExpirySweep = () => {
      const now = Date.now();
      setQcms((prev) => {
        const expired = prev.filter((q) => isQcmExpired(q, now));
        if (expired.length === 0) return prev;
        const active = prev.filter((q) => !isQcmExpired(q, now));
        saveCachedRoomData(activeRoomId, { qcms: active });
        purgeExpiredQcms(expired);
        return active;
      });
    };

    const expireInterval = window.setInterval(runExpirySweep, 60_000);
    const handleVisibilitySweep = () => {
      if (document.visibilityState === 'visible') {
        runExpirySweep();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilitySweep);

    return () => {
      window.clearInterval(expireInterval);
      document.removeEventListener('visibilitychange', handleVisibilitySweep);
      unsubRoom();
      unsubMembers();
      unsubModules();
      unsubLessons();
      unsubQcms();
    };
  }, [user, activeRoomId]);

  useEffect(() => {
    if (!confirmDeleteLessonId) return;
    const t = window.setTimeout(() => setConfirmDeleteLessonId(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmDeleteLessonId]);

  // Sync Android/mobile Back button cleanly: Lesson -> Module list -> Home -> Exit
  useEffect(() => {
    if (!user || !activeRoomId || !room) {
      historyInitRoomRef.current = '';
      return;
    }

    if (historyInitRoomRef.current !== room.id) {
      historyInitRoomRef.current = room.id;
      window.history.replaceState({ mcRoot: true }, '');
      window.history.pushState({ mcGuard: true }, '');
    }

    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as { mcRoot?: boolean; mcGuard?: boolean } | null;

      if (exitTimerRef.current) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      setShowExitHint(false);

      if (state?.mcRoot) {
        const cur = navStateRef.current;

        if (cur.showUploader) {
          setShowUploader(false);
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab === 'modules' && cur.selectedModuleId && cur.selectedLessonId) {
          setSelectedLessonId('');
          setLessonViewMode('cahier');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab === 'qcm' && cur.selectedLessonId) {
          setSelectedLessonId('');
          setPreferredQcmId('');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab === 'qcm' && cur.selectedModuleId) {
          setSelectedModuleId('');
          setSelectedLessonId('');
          setPreferredQcmId('');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab !== 'modules' || cur.selectedModuleId) {
          setActiveTab('modules');
          setSelectedModuleId('');
          setSelectedLessonId('');
          setLessonViewMode('cahier');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        // At normal home screen: warn once, exit if Back is pressed again within 2.5s
        setShowExitHint(true);
        exitTimerRef.current = window.setTimeout(() => {
          setShowExitHint(false);
          window.history.pushState({ mcGuard: true }, '');
        }, 2500);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (exitTimerRef.current) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [user, activeRoomId, room?.id]);

  // Restore unfinished QCM directly if the user closed/reloaded while answering it
  useEffect(() => {
    if (!user || !activeRoomId || !room) return;
    if (restoredQcmRoomRef.current === activeRoomId) return;
    if (lessons.length === 0 && qcms.length === 0) return;

    const saved = getActiveQcmResume(activeRoomId, user.uid);
    if (!saved) {
      restoredQcmRoomRef.current = activeRoomId;
      return;
    }

    const targetQcm = qcms.find((q) => q.id === saved.qcmId);
    const targetLesson = lessons.find((l) => l.id === saved.lessonId);
    if (targetQcm && targetLesson) {
      restoredQcmRoomRef.current = activeRoomId;
      if (saved.wasOnQcmTab && saved.answeredCount > 0) {
        const matchedMod = modules.find(
          (m) =>
            (targetLesson.moduleId && m.id === targetLesson.moduleId) ||
            (!targetLesson.moduleId &&
              m.name.trim().toLowerCase() === (targetLesson.subject || '').trim().toLowerCase())
        );
        setSelectedModuleId(matchedMod?.id || '__other__');
        setSelectedLessonId(targetLesson.id);
        setPreferredQcmId(targetQcm.id);
        setActiveTab('qcm');
        setShowUploader(false);
      }
    }
  }, [user, activeRoomId, room?.id, lessons, qcms]);

  // Persist whether the user is currently on the QCM tab (only after initial room check)
  useEffect(() => {
    if (!user || !activeRoomId) return;
    if (restoredQcmRoomRef.current !== activeRoomId) return;
    setActiveQcmTabState(activeRoomId, user.uid, activeTab === 'qcm');
  }, [user, activeRoomId, activeTab, resumeTick]);

  const handleAdminJumpToRoom = (
    targetRoomId: string,
    targetModuleId?: string,
    targetLessonId?: string
  ) => {
    restoredQcmRoomRef.current = '';
    setStandaloneAdmin(false);
    setActiveRoomId(targetRoomId);
    setSelectedModuleId(targetModuleId || '');
    setSelectedLessonId(targetLessonId || '');
    setPreferredQcmId('');
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('modules');
  };

  // Maintenance gate for non-admin accounts (super admin always retains full access)
  if (user && appSettings.maintenanceMode && !isAdmin) {
    return (
      <div className="min-h-screen bg-[#f8f6f2] dark:bg-[#090c12] flex flex-col items-center justify-center px-4 py-12 text-slate-900 dark:text-slate-100">
        <div className="max-w-md w-full bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-5">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 flex items-center justify-center text-amber-600 dark:text-amber-400">
            <Wrench className="w-5 h-5" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-bold font-display">Maintenance en cours</h1>
            <p dir="auto" className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {appSettings.maintenanceMessage || DEFAULT_APP_SETTINGS.maintenanceMessage}
            </p>
          </div>
          <div className="pt-2 flex items-center justify-center gap-2">
            <ThemeToggle
              mode={themeMode}
              isDark={isDark}
              onChangeMode={handleSetThemeMode}
              variant="compact"
            />
            <button
              type="button"
              onClick={() => void signOut(auth)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" strokeWidth={1.85} />
              <span>Se déconnecter</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Standalone Admin shell when super admin opens Admin from room picker screen
  if (user && isAdmin && standaloneAdmin && (!activeRoomId || !room)) {
    return (
      <div className="min-h-screen bg-[#f8f6f2] dark:bg-[#090c12] text-slate-900 dark:text-slate-100 pb-12">
        <header className="bg-[#f8f6f2]/92 dark:bg-[#090c12]/92 backdrop-blur-md border-b border-stone-200/80 dark:border-white/[0.08] sticky top-0 z-20">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-2.5 text-lg font-bold tracking-tight font-display whitespace-nowrap shrink-0">
              <img
                src={appLogo}
                alt="Mon Cahier"
                referrerPolicy="no-referrer"
                className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shrink-0"
              />
              <span>Mon Cahier</span>
            </span>
            <div className="flex items-center gap-2">
              <ThemeToggle
                mode={themeMode}
                isDark={isDark}
                onChangeMode={handleSetThemeMode}
                variant="compact"
              />
              <button
                type="button"
                onClick={() => setStandaloneAdmin(false)}
                className="group min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.06] active:scale-[0.97] rounded-xl transition-all cursor-pointer"
              >
                <ArrowLeft
                  className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
                  strokeWidth={1.85}
                />
                <span>Salons</span>
              </button>
            </div>
          </div>
        </header>
        <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
          <AdminPanel
            user={user}
            currentRoomId=""
            appSettings={appSettings}
            onJumpToRoom={handleAdminJumpToRoom}
          />
        </main>
      </div>
    );
  }

  if (!user || !activeRoomId || !room) {
    return (
      <AuthAndRoomGate
        user={user}
        authLoading={authLoading}
        existingRooms={existingRooms}
        initialRoomCode={initialUrlRoom}
        themeMode={themeMode}
        isDark={isDark}
        onChangeThemeMode={handleSetThemeMode}
        allowNewRooms={isAdmin || appSettings.allowNewRooms}
        onOpenAdmin={isAdmin ? () => setStandaloneAdmin(true) : undefined}
        onSelectRoom={(id) => {
          restoredQcmRoomRef.current = '';
          setStandaloneAdmin(false);
          setActiveRoomId(id);
          setSelectedModuleId('');
          setSelectedLessonId('');
          setPreferredQcmId('');
          setLessonViewMode('cahier');
          setActiveTab('modules');
        }}
      />
    );
  }

  const activeModule: ModuleItem | null =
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

  const rawModuleLessons = activeModule
    ? activeModule.id === '__other__'
      ? lessons.filter(
          (l) =>
            !(l.moduleId && modules.some((m) => m.id === l.moduleId)) &&
            !modules.some(
              (m) => m.name.trim().toLowerCase() === (l.subject || '').trim().toLowerCase()
            )
        )
      : lessons.filter(
          (l) =>
            l.moduleId === activeModule.id ||
            (!l.moduleId &&
              mNameMatches(l.subject, activeModule.name))
        )
    : lessons;

  const sortedModuleResult = activeModule
    ? sortLessonsByMode(rawModuleLessons, lessonSortMode)
    : { lessons: rawModuleLessons, detectedSequenceCount: 0, detectedPedagogicalCount: 0 };
  const moduleLessons = sortedModuleResult.lessons;

  function mNameMatches(subject: string | undefined, modName: string): boolean {
    return (subject || '').trim().toLowerCase() === modName.trim().toLowerCase();
  }

  const openedLesson =
    activeModule && selectedLessonId
      ? moduleLessons.find((l) => l.id === selectedLessonId) ||
        lessons.find((l) => l.id === selectedLessonId) ||
        null
      : null;

  const activeLesson = selectedLessonId
    ? moduleLessons.find((l) => l.id === selectedLessonId) ||
      lessons.find((l) => l.id === selectedLessonId) ||
      null
    : null;

  const ensureHistoryGuard = () => {
    if (exitTimerRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    setShowExitHint(false);
    if (!window.history.state?.mcGuard) {
      window.history.pushState({ mcGuard: true }, '');
    }
  };

  const handleSelectModule = (moduleId: string) => {
    setSelectedModuleId(moduleId);
    setSelectedLessonId('');
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const handleResumeLesson = (moduleId: string, lessonId: string) => {
    setSelectedModuleId(moduleId);
    setSelectedLessonId(lessonId);
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const activeQcmResume: ActiveQcmResumeInfo | null = (() => {
    void resumeTick;
    const saved = getActiveQcmResume(room.id, user.uid);
    if (!saved || saved.answeredCount <= 0) return null;
    const qcmExists = qcms.some((q) => q.id === saved.qcmId);
    const lessonExists = lessons.some((l) => l.id === saved.lessonId);
    return qcmExists && lessonExists ? saved : null;
  })();

  const handleOpenQcmForLesson = (moduleId: string, lessonId: string) => {
    setSelectedModuleId(moduleId);
    setSelectedLessonId(lessonId);
    setPreferredQcmId('');
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('qcm');
    restoredQcmRoomRef.current = room.id;
    setActiveQcmTabState(room.id, user.uid, true);
    ensureHistoryGuard();
  };

  const handleResumeInProgressQcm = (info: ActiveQcmResumeInfo) => {
    const lesson = lessons.find((l) => l.id === info.lessonId);
    const matchedMod = lesson
      ? modules.find(
          (m) =>
            (lesson.moduleId && m.id === lesson.moduleId) ||
            m.name.trim().toLowerCase() === (lesson.subject || '').trim().toLowerCase()
        )
      : null;
    setSelectedModuleId(matchedMod?.id || (lesson ? '__other__' : ''));
    setSelectedLessonId(info.lessonId);
    setPreferredQcmId(info.qcmId);
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('qcm');
    restoredQcmRoomRef.current = room.id;
    setActiveQcmTabState(room.id, user.uid, true);
    ensureHistoryGuard();
  };

  const handleSelectLesson = async (lessonId: string, viewMode: LessonViewMode = 'cahier') => {
    setSelectedLessonId(lessonId);
    setLessonViewMode(viewMode);
    setShowUploader(false);
    ensureHistoryGuard();
    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id), {
          activeLessonId: lessonId,
          updatedAt: serverTimestamp(),
        })
      );
    } catch {
      // Non-fatal sync
    }
  };

  const handleSwitchLessonViewMode = (mode: LessonViewMode) => {
    if (mode === lessonViewMode) return;
    setLessonViewMode(mode);
  };

  const handleSaveMindMap = async (lesson: LessonDocument, mindMap: MindMapData) => {
    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    const updatedCahierData = {
      ...lesson.cahierData,
      mindMap,
    };

    if (getUtf8ByteLength(updatedCahierData) > MAX_FIRESTORE_CAHIER_BYTES) {
      throw new Error(
        'حجم هاد الدرس كبير بزاف (قريب من 1 MB). مسح 1 أو 2 صور من الدفتر أولاً عاد احفظ الخريطة الذهنية.'
      );
    }

    // Optimistic local state + offline cache immediately
    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
      throw err;
    }
  };

  const handleSavePodcast = async (lesson: LessonDocument, podcast: PodcastData) => {
    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    const updatedCahierData = {
      ...lesson.cahierData,
      podcast,
    };

    if (getUtf8ByteLength(updatedCahierData) > MAX_FIRESTORE_CAHIER_BYTES) {
      throw new Error(
        'حجم هاد الدرس كبير بزاف (قريب من 1 MB). مسح 1 أو 2 صور من الدفتر أولاً عاد احفظ البودكاست.'
      );
    }

    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
      throw err;
    }
  };

  const handleUpdateCahierData = async (lesson: LessonDocument, updatedCahierData: CahierData) => {
    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    if (getUtf8ByteLength(updatedCahierData) > MAX_FIRESTORE_CAHIER_BYTES) {
      throw new Error(
        'الدرس عامر بزاف بالصور دابا (حد 1 MB). مسح شي صورة غير مهمة قبل ما تزيد أخرى.'
      );
    }

    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
      throw err;
    }
  };

  const handleDeleteLesson = async (lessonId: string) => {
    if (confirmDeleteLessonId !== lessonId) {
      setConfirmDeleteLessonId(lessonId);
      return;
    }
    setConfirmDeleteLessonId('');
    const path = `rooms/${room.id}/lessons/${lessonId}`;
    const targetLesson = lessons.find((l) => l.id === lessonId);
    const remainingModuleLessons = targetLesson
      ? lessons.filter(
          (l) =>
            l.id !== lessonId &&
            ((targetLesson.moduleId && l.moduleId === targetLesson.moduleId) ||
              (!targetLesson.moduleId &&
                (l.subject || '').trim().toLowerCase() ===
                  (targetLesson.subject || '').trim().toLowerCase()))
        )
      : [];
    const linkedQcms = qcms.filter(
      (q) =>
        q.lessonId === lessonId &&
        (!q.lessonTitle.startsWith('Module : ') || remainingModuleLessons.length === 0)
    );

    setLessons((prev) => {
      const next = prev.filter((l) => l.id !== lessonId);
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });
    if (linkedQcms.length > 0) {
      setQcms((prev) => {
        const deletedIds = new Set(linkedQcms.map((q) => q.id));
        const next = prev.filter((q) => !deletedIds.has(q.id));
        saveCachedRoomData(room.id, { qcms: next });
        return next;
      });
    }

    try {
      await commitOfflineSafe(deleteDoc(doc(db, 'rooms', room.id, 'lessons', lessonId)));
      if (selectedLessonId === lessonId) {
        setSelectedLessonId('');
      }
      // Clean up orphaned QCMs, local quiz drafts, and cached local podcast WAV audio for this lesson
      await Promise.allSettled([
        deletePodcastAudio(room.id, lessonId),
        ...linkedQcms.map(async (q) => {
          purgeQcmFromLocalCache(room.id, q.id, user.uid);
          await deleteDoc(
            doc(db, 'rooms', room.id, 'qcms', q.id, 'attempts', user.uid)
          ).catch(() => {});
          await commitOfflineSafe(deleteDoc(doc(db, 'rooms', room.id, 'qcms', q.id)));
        }),
      ]);
      if (linkedQcms.length > 0) {
        setResumeTick((t) => t + 1);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  };

  const handleRenameLesson = async (lesson: LessonDocument) => {
    const trimmed = editingLessonTitle.trim().slice(0, 200);
    if (!trimmed) return;
    setEditingLessonId('');
    if (trimmed === lesson.title) return;

    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    const updatedCahierData = {
      ...lesson.cahierData,
      lessonTitle: trimmed,
    };

    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, title: trimmed, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          title: trimmed,
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  };

  const handleOpenPolycop = (moduleId: string = 'all') => {
    setPolycopModuleId(moduleId);
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('polycop');
    ensureHistoryGuard();
  };

  const handleSwitchTab = (tabId: ActiveTab) => {
    if (tabId === 'admin' && !isAdmin) return;
    restoredQcmRoomRef.current = room.id;
    if (tabId === 'modules') {
      setSelectedModuleId('');
      setSelectedLessonId('');
    }
    if (tabId === 'polycop') {
      setPolycopModuleId('all');
    }
    if (tabId === 'qcm') {
      setSelectedModuleId('');
      setSelectedLessonId('');
      setPreferredQcmId('');
    }
    setActiveQcmTabState(room.id, user.uid, tabId === 'qcm');
    setLessonViewMode('cahier');
    setActiveTab(tabId);
    setShowUploader(false);
    ensureHistoryGuard();
  };

  const handleOpenUploader = () => {
    setShowUploader(true);
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const handleBackToModules = () => {
    setSelectedModuleId('');
    setSelectedLessonId('');
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const handleBackToModuleLessons = () => {
    setSelectedLessonId('');
    setLessonViewMode('cahier');
    setShowUploader(false);
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const navItems: { id: ActiveTab; label: string; icon: typeof LayoutGrid }[] = [
    { id: 'modules', label: 'Modules', icon: LayoutGrid },
    { id: 'qcm', label: 'QCM', icon: ListChecks },
    { id: 'polycop', label: 'Polycop', icon: BookCopy },
    { id: 'room', label: 'Salon', icon: Users },
    { id: 'rules', label: 'Règles', icon: SlidersHorizontal },
    ...(isAdmin ? [{ id: 'admin' as ActiveTab, label: 'Admin', icon: Shield }] : []),
  ];

  const activeAnnouncement = appSettings.announcement.trim();
  const showAnnouncement = Boolean(
    activeAnnouncement && dismissedAnnouncement !== activeAnnouncement
  );
  const canUpload = isAdmin || appSettings.allowUploads;

  return (
    <div className="min-h-screen text-slate-900 dark:text-slate-100 pb-24 md:pb-12">
      {/* Three-Zone Top Bar Contract */}
      <header className="no-print bg-[#f7f6f3]/88 dark:bg-[#090c12]/88 backdrop-blur-xl border-b border-stone-200/80 dark:border-white/[0.07] sticky top-0 z-20">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-3 md:gap-6">
          {/* Zone 1: Brand mark & wordmark */}
          <button
            type="button"
            onClick={handleBackToModules}
            className="group inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display whitespace-nowrap shrink-0 cursor-pointer"
          >
            <img
              src={appLogo}
              alt=""
              aria-hidden="true"
              referrerPolicy="no-referrer"
              className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shadow-xs transition-transform duration-200 ease-out group-hover:scale-105 shrink-0"
            />
            <span>Mon Cahier</span>
          </button>

          {/* Zone 2: Clean single-line navigation links ordered by daily study priority */}
          <nav
            aria-label="Navigation principale"
            className="hidden md:flex items-center gap-5 lg:gap-6 h-full text-[13.5px] font-medium text-slate-600 dark:text-slate-400"
          >
            {navItems.map(({ id, label, icon: Icon }) => {
              const active = activeTab === id && !showUploader;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSwitchTab(id)}
                  aria-current={active ? 'page' : undefined}
                  className={`group relative h-full inline-flex items-center gap-1.5 px-0.5 transition-colors duration-200 whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'text-slate-950 dark:text-white font-semibold'
                      : 'hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 transition-all duration-200 ease-out ${
                      active
                        ? 'text-rose-700 dark:text-rose-400 scale-105'
                        : 'text-slate-400 dark:text-slate-500 group-hover:text-slate-700 dark:group-hover:text-slate-300 group-hover:-translate-y-px'
                    }`}
                    strokeWidth={active ? 2.15 : 1.7}
                  />
                  <span>{label}</span>
                  <span
                    aria-hidden="true"
                    className={`absolute bottom-0 left-0 right-0 h-[2px] rounded-t-full transition-all duration-200 ease-out ${
                      active
                        ? 'bg-rose-700 dark:bg-rose-400 opacity-100 scale-x-100'
                        : 'bg-slate-300 dark:bg-white/25 opacity-0 scale-x-50 group-hover:opacity-60 group-hover:scale-x-75'
                    }`}
                  />
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 Primary CTA */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={handleOpenUploader}
              className="group min-h-[38px] inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-[0.97] rounded-xl shadow-[0_1px_2px_rgba(159,18,57,0.28)] hover:shadow-[0_4px_12px_-2px_rgba(159,18,57,0.38)] transition-all duration-200 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus
                className="w-3.5 h-3.5 transition-transform duration-200 group-hover:rotate-90"
                strokeWidth={2.25}
              />
              <span>Importer Cours</span>
            </button>
          </div>
        </div>
      </header>

      {/* Subtle Global Announcement or Admin Maintenance Reminder */}
      {isAdmin && appSettings.maintenanceMode && (
        <div className="no-print bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200/80 dark:border-amber-800/50">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 py-2 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-300">
            <div className="flex items-center gap-2 min-w-0">
              <Wrench className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                Mode maintenance actif — les autres comptes sont en pause.
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleSwitchTab('admin')}
              className="font-semibold underline underline-offset-2 shrink-0"
            >
              Gérer
            </button>
          </div>
        </div>
      )}

      {showAnnouncement && (
        <div className="no-print bg-rose-50/90 dark:bg-rose-950/30 border-b border-rose-200/70 dark:border-rose-900/50">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 py-2 flex items-center justify-between gap-3 text-xs text-rose-900 dark:text-rose-200">
            <div className="flex items-center gap-2 min-w-0">
              <Megaphone className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0" />
              <span dir="auto" className="truncate">
                {activeAnnouncement}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setDismissedAnnouncement(activeAnnouncement)}
              aria-label="Fermer l'annonce"
              className="p-1 text-rose-700/70 dark:text-rose-300/70 hover:text-rose-900 dark:hover:text-rose-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Single Focused Workspace Column */}
      <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-5">
        {showUploader ? (
          <div className="max-w-2xl mx-auto">
            {canUpload ? (
              <LessonUploader
                roomId={room.id}
                user={user}
                customRules={room.customRules || DEFAULT_CAHIER_RULES}
                modules={modules}
                activeModule={activeModule?.id === '__other__' ? null : activeModule}
                onCreated={(newLessonId, moduleId) => {
                  if (moduleId) setSelectedModuleId(moduleId);
                  setSelectedLessonId(newLessonId);
                  setLessonViewMode('cahier');
                  setShowUploader(false);
                  setActiveTab('modules');
                  ensureHistoryGuard();
                }}
                onClose={() => setShowUploader(false)}
              />
            ) : (
              <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-4">
                <div className="w-11 h-11 mx-auto rounded-2xl bg-stone-100 dark:bg-white/[0.06] flex items-center justify-center text-slate-600 dark:text-slate-300">
                  <Lock className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                    Import temporairement désactivé
                  </h2>
                  <p dir="auto" className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                    إضافة الدروس الجديدة موقفة مؤقتا من عند المسؤول. تقدر تراجع الدروس و QCM الموجودة عادي.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowUploader(false)}
                  className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 rounded-xl"
                >
                  Retour aux modules
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {activeTab === 'modules' && (
              <>
                {!activeModule ? (
                  <ModulesDashboard
                    roomId={room.id}
                    user={user}
                    room={room}
                    members={members}
                    modules={modules}
                    lessons={lessons}
                    qcms={qcms}
                    themeMode={themeMode}
                    isDark={isDark}
                    onChangeThemeMode={handleSetThemeMode}
                    onOpenRoom={() => handleSwitchTab('room')}
                    onSelectModule={handleSelectModule}
                    onResumeLesson={handleResumeLesson}
                    onOpenQcmForLesson={handleOpenQcmForLesson}
                    inProgressQcm={activeQcmResume}
                    onResumeInProgressQcm={handleResumeInProgressQcm}
                  />
                ) : (
                  <div className="space-y-5">
                    {openedLesson ? (
                      <div className="space-y-4 animate-settle">
                        {/* Clean 1-line Lesson Header */}
                        <div className="no-print flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <button
                              type="button"
                              onClick={handleBackToModuleLessons}
                              className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] active:scale-[0.97] rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all shrink-0 cursor-pointer"
                            >
                              <ArrowLeft
                                className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
                                strokeWidth={1.85}
                              />
                              <span className="max-w-[140px] sm:max-w-[200px] truncate">
                                {splitModuleTitle(activeModule.name).title}
                              </span>
                            </button>
                            <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                              {openedLesson.title}
                            </h1>
                          </div>

                          <ThemeToggle
                            mode={themeMode}
                            isDark={isDark}
                            onChangeMode={handleSetThemeMode}
                            variant="icon"
                          />
                        </div>

                        {/* Unified 4-Mode Lesson Switcher: Cahier | Schéma | Podcast | QCM */}
                        <div className="no-print overflow-x-auto no-scrollbar pb-0.5">
                          <div
                            role="tablist"
                            aria-label="Modes d'étude du cours"
                            className="inline-flex items-center gap-1 p-1 bg-stone-200/70 dark:bg-white/[0.06] border border-stone-200/85 dark:border-white/[0.08] rounded-xl"
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={lessonViewMode === 'cahier'}
                              onClick={() => handleSwitchLessonViewMode('cahier')}
                              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
                                lessonViewMode === 'cahier'
                                  ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              <BookOpen
                                className={`w-3.5 h-3.5 ${
                                  lessonViewMode === 'cahier'
                                    ? 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                                    : ''
                                }`}
                                strokeWidth={lessonViewMode === 'cahier' ? 2.1 : 1.75}
                              />
                              <span>Cahier</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={lessonViewMode === 'mindmap'}
                              onClick={() => handleSwitchLessonViewMode('mindmap')}
                              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
                                lessonViewMode === 'mindmap'
                                  ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              <GitBranch
                                className={`w-3.5 h-3.5 ${
                                  lessonViewMode === 'mindmap'
                                    ? 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                                    : ''
                                }`}
                                strokeWidth={lessonViewMode === 'mindmap' ? 2.1 : 1.75}
                              />
                              <span>Schéma</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={lessonViewMode === 'podcast'}
                              onClick={() => handleSwitchLessonViewMode('podcast')}
                              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
                                lessonViewMode === 'podcast'
                                  ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              <Headphones
                                className={`w-3.5 h-3.5 ${
                                  lessonViewMode === 'podcast'
                                    ? 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                                    : ''
                                }`}
                                strokeWidth={lessonViewMode === 'podcast' ? 2.1 : 1.75}
                              />
                              <span>Podcast</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={false}
                              onClick={() => handleOpenQcmForLesson(activeModule.id, openedLesson.id)}
                              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 active:scale-[0.97] transition-all duration-200 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <ListChecks className="w-3.5 h-3.5" strokeWidth={1.75} />
                              <span>QCM</span>
                            </button>
                          </div>
                        </div>

                        {lessonViewMode === 'cahier' ? (
                          <CahierNotebook
                            cahierData={openedLesson.cahierData}
                            sourceStats={openedLesson.sourceStats}
                            fileName={openedLesson.fileName}
                            onUpdateCahierData={(updated) => handleUpdateCahierData(openedLesson, updated)}
                            onOpenMindMap={() => handleSwitchLessonViewMode('mindmap')}
                            onOpenPodcast={() => handleSwitchLessonViewMode('podcast')}
                            onOpenQcm={() => handleOpenQcmForLesson(activeModule.id, openedLesson.id)}
                          />
                        ) : lessonViewMode === 'mindmap' ? (
                          <MindMapView
                            lesson={openedLesson}
                            onSaveMindMap={(mm) => handleSaveMindMap(openedLesson, mm)}
                            onBackToCahier={() => handleSwitchLessonViewMode('cahier')}
                            onOpenQcm={() => handleOpenQcmForLesson(activeModule.id, openedLesson.id)}
                          />
                        ) : (
                          <PodcastView
                            roomId={room.id}
                            lesson={openedLesson}
                            onSavePodcast={(pod) => handleSavePodcast(openedLesson, pod)}
                            onBackToCahier={() => handleSwitchLessonViewMode('cahier')}
                            onOpenQcm={() => handleOpenQcmForLesson(activeModule.id, openedLesson.id)}
                          />
                        )}
                      </div>
                    ) : (
                      <>
                        {/* Atmospheric Cover Banner Matching Home Card */}
                        <ModuleCoverBanner
                          moduleId={activeModule.id}
                          moduleName={activeModule.name}
                          moduleColor={activeModule.color}
                          lessonCount={moduleLessons.length}
                          qcmCount={qcms.filter(
                            (q) =>
                              moduleLessons.some((l) => l.id === q.lessonId) ||
                              q.lessonTitle.toLowerCase() ===
                                `module : ${activeModule.name.trim().toLowerCase()}`
                          ).length}
                          themeMode={themeMode}
                          isDark={isDark}
                          onChangeThemeMode={handleSetThemeMode}
                          onBack={handleBackToModules}
                          onOpenPolycop={() => handleOpenPolycop(activeModule.id)}
                          onAddLesson={handleOpenUploader}
                        />

                        {moduleLessons.length > 0 ? (
                          <div className="space-y-3 animate-settle">
                            {moduleLessons.length >= 2 && (
                              <div className="no-print flex flex-wrap items-center justify-between gap-2 px-0.5">
                                <div className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                                  {lessonSortMode === 'auto' ? (
                                    <Sparkles
                                      className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0"
                                      strokeWidth={1.85}
                                    />
                                  ) : lessonSortMode === 'recent' ? (
                                    <Clock className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                                  ) : (
                                    <ArrowDownAZ className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                                  )}
                                  <span className="tabular-nums">
                                    {lessonSortMode === 'auto'
                                      ? sortedModuleResult.detectedSequenceCount > 0
                                        ? `Tri auto · ${sortedModuleResult.detectedSequenceCount}/${moduleLessons.length} séances ordonnées`
                                        : 'Tri auto · ordre logique'
                                      : lessonSortMode === 'recent'
                                        ? 'Plus récents en premier'
                                        : 'Ordre alphabétique A–Z'}
                                  </span>
                                </div>

                                <div
                                  role="radiogroup"
                                  aria-label="Ordre d'affichage des cours"
                                  className="inline-flex items-center p-0.5 rounded-xl bg-stone-200/70 dark:bg-white/[0.06] border border-stone-200/85 dark:border-white/[0.08] gap-0.5"
                                >
                                  {(
                                    [
                                      { id: 'auto', label: 'Auto' },
                                      { id: 'recent', label: 'Récents' },
                                      { id: 'alpha', label: 'A–Z' },
                                    ] as { id: LessonSortMode; label: string }[]
                                  ).map((opt) => {
                                    const active = lessonSortMode === opt.id;
                                    return (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        onClick={() => handleSetLessonSortMode(opt.id)}
                                        className={`px-2.5 py-1 rounded-lg text-[11.5px] min-h-[30px] transition-all duration-200 active:scale-[0.97] cursor-pointer ${
                                          active
                                            ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-slate-100 font-semibold shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                            : 'text-slate-500 dark:text-slate-400 font-medium hover:text-slate-900 dark:hover:text-slate-200'
                                        }`}
                                      >
                                        {opt.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                            <div className="space-y-2.5">
                            {moduleLessons.map((lesson, idx) => {
                              const isConfirming = confirmDeleteLessonId === lesson.id;
                              const isEditing = editingLessonId === lesson.id;
                              const lessonQcmCount = qcms.filter((q) => q.lessonId === lesson.id).length;
                              const metaItems = [
                                `${lesson.cahierData.sections.length} sections`,
                                `${lesson.sourceStats.pagesOrSlides} pages`,
                                lessonQcmCount > 0 ? `${lessonQcmCount} QCM` : null,
                                lesson.cahierData.mindMap ? 'Schéma' : null,
                                lesson.cahierData.podcast ? 'Podcast' : null,
                              ].filter(Boolean);

                              return (
                                <div
                                  key={lesson.id}
                                  className="min-h-[68px] bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-4 py-3.5 sm:px-5 sm:py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:shadow-[0_6px_20px_-10px_rgba(15,23,42,0.12)] dark:hover:shadow-[0_10px_28px_-14px_rgba(0,0,0,0.65)] hover:border-stone-300/90 dark:hover:border-white/[0.16] transition-all duration-200"
                                >
                                  {isEditing ? (
                                    <form
                                      onSubmit={(e) => {
                                        e.preventDefault();
                                        handleRenameLesson(lesson);
                                      }}
                                      className="flex-1 flex items-center gap-2 min-w-0"
                                    >
                                      <input
                                        type="text"
                                        value={editingLessonTitle}
                                        onChange={(e) => setEditingLessonTitle(e.target.value)}
                                        maxLength={200}
                                        autoFocus
                                        className="flex-1 min-w-0 min-h-[40px] px-3 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-rose-400 dark:border-rose-600 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                                      />
                                      <button
                                        type="submit"
                                        aria-label="Enregistrer le nom"
                                        className="min-h-[40px] px-3 inline-flex items-center gap-1 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-95 rounded-xl transition-all cursor-pointer"
                                      >
                                        <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingLessonId('')}
                                        aria-label="Annuler"
                                        className="min-h-[40px] px-2.5 inline-flex items-center text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 border border-stone-200 dark:border-white/[0.1] active:scale-95 rounded-xl transition-all cursor-pointer"
                                      >
                                        <X className="w-3.5 h-3.5" strokeWidth={1.9} />
                                      </button>
                                    </form>
                                  ) : (
                                    <div className="flex items-center gap-3 min-w-0 flex-1">
                                      <span className="hidden sm:inline-flex items-center justify-center text-[11px] font-semibold text-slate-400 dark:text-slate-500 tabular-nums w-6 shrink-0">
                                        {String(idx + 1).padStart(2, '0')}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => handleSelectLesson(lesson.id, 'cahier')}
                                        className="text-left min-w-0 flex-1 space-y-0.5 group cursor-pointer"
                                      >
                                        <div className="flex items-center gap-2 min-w-0">
                                          <FileText
                                            className="w-4 h-4 text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors shrink-0 sm:hidden"
                                            strokeWidth={1.75}
                                          />
                                          <h2 className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors truncate">
                                            {lesson.title}
                                          </h2>
                                        </div>
                                        <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                          {metaItems.join(' · ')}
                                        </p>
                                      </button>
                                    </div>
                                  )}

                                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => handleSelectLesson(lesson.id, 'cahier')}
                                      className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                    >
                                      <BookOpen className="w-3.5 h-3.5" strokeWidth={2} />
                                      <span>Cahier</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => handleSelectLesson(lesson.id, 'mindmap')}
                                      className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50/90 dark:bg-white/[0.045] border border-stone-200/80 dark:border-white/[0.08] hover:bg-stone-100 dark:hover:bg-white/[0.1] hover:border-stone-300/80 dark:hover:border-white/[0.16] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                    >
                                      <GitBranch
                                        className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
                                        strokeWidth={1.75}
                                      />
                                      <span>Schéma</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => handleSelectLesson(lesson.id, 'podcast')}
                                      className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50/90 dark:bg-white/[0.045] border border-stone-200/80 dark:border-white/[0.08] hover:bg-stone-100 dark:hover:bg-white/[0.1] hover:border-stone-300/80 dark:hover:border-white/[0.16] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                    >
                                      <Headphones
                                        className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
                                        strokeWidth={1.75}
                                      />
                                      <span>Podcast</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => handleOpenQcmForLesson(activeModule.id, lesson.id)}
                                      className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50/90 dark:bg-white/[0.045] border border-stone-200/80 dark:border-white/[0.08] hover:bg-stone-100 dark:hover:bg-white/[0.1] hover:border-stone-300/80 dark:hover:border-white/[0.16] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                    >
                                      <ListChecks
                                        className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
                                        strokeWidth={1.75}
                                      />
                                      <span>QCM</span>
                                    </button>

                                    <span
                                      aria-hidden="true"
                                      className="hidden sm:inline-block w-px h-5 bg-stone-200/80 dark:bg-white/[0.08] mx-0.5"
                                    />

                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingLessonId(lesson.id);
                                        setEditingLessonTitle(lesson.title);
                                      }}
                                      title="Renommer ce cours"
                                      aria-label="Renommer ce cours"
                                      className="w-9 min-h-[38px] inline-flex items-center justify-center text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.07] active:scale-95 rounded-xl transition-all shrink-0 cursor-pointer"
                                    >
                                      <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} />
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => handleDeleteLesson(lesson.id)}
                                      title={
                                        isConfirming
                                          ? 'Appuyez encore pour supprimer'
                                          : 'Supprimer ce cours'
                                      }
                                      aria-label={
                                        isConfirming
                                          ? 'Confirmer la suppression'
                                          : 'Supprimer ce cours'
                                      }
                                      className={`min-h-[38px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl active:scale-95 transition-all cursor-pointer ${
                                        isConfirming
                                          ? 'px-3 bg-red-600 text-white shadow-xs'
                                          : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                      }`}
                                    >
                                      {isConfirming ? (
                                        <>
                                          <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                                          <span>Confirmer</span>
                                        </>
                                      ) : (
                                        <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                                      )}
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                            </div>
                          </div>
                        ) : (
                          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-6 py-12 text-center space-y-3 animate-settle">
                            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                              Aucun cours dans ce module pour le moment
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                              Importez un PDF ou PPTX pour générer votre cahier bilingue, schéma, podcast et QCM.
                            </p>
                            <div className="pt-2">
                              <button
                                type="button"
                                onClick={handleOpenUploader}
                                className="min-h-[42px] inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors"
                              >
                                <Plus className="w-4 h-4" />
                                <span>Déposer un premier cours</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </>
            )}

            {activeTab === 'polycop' && (
              <PolycopView
                room={room}
                modules={modules}
                lessons={lessons}
                initialModuleId={polycopModuleId}
                onOpenLesson={handleResumeLesson}
              />
            )}

            {activeTab === 'qcm' && (
              <QcmWorkspace
                roomId={room.id}
                user={user}
                modules={modules}
                lessons={lessons}
                selectedModuleId={selectedModuleId}
                onSelectModule={(modId) => {
                  setSelectedModuleId(modId);
                  setSelectedLessonId('');
                  setPreferredQcmId('');
                  ensureHistoryGuard();
                }}
                activeLesson={activeLesson}
                onSelectLesson={(lessonId) => {
                  setSelectedLessonId(lessonId);
                  setPreferredQcmId('');
                }}
                qcms={qcms}
                preferredQcmId={preferredQcmId}
                onResumeStateChange={() => setResumeTick((t) => t + 1)}
                inProgressQcm={activeQcmResume}
                onResumeInProgressQcm={handleResumeInProgressQcm}
              />
            )}

            {activeTab === 'rules' && (
              <RulesEditor
                roomId={room.id}
                currentRules={room.customRules || DEFAULT_CAHIER_RULES}
              />
            )}

            {activeTab === 'room' && (
              <RoomPanel
                room={room}
                members={members}
                user={user}
                themeMode={themeMode}
                isDark={isDark}
                onChangeThemeMode={handleSetThemeMode}
                onSwitchRoom={() => setActiveRoomId('')}
              />
            )}

            {activeTab === 'admin' && isAdmin && (
              <AdminPanel
                user={user}
                currentRoomId={room.id}
                appSettings={appSettings}
                onJumpToRoom={handleAdminJumpToRoom}
                onRoomDeleted={() => {
                  setActiveRoomId('');
                  setRoom(null);
                  setStandaloneAdmin(true);
                }}
              />
            )}
          </>
        )}
      </main>

      {showExitHint && (
        <div
          dir="auto"
          className="no-print fixed bottom-20 left-1/2 -translate-x-1/2 z-40 px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white text-xs font-medium shadow-lg whitespace-nowrap"
        >
          ضغط مرة أخرى للخروج · Appuyez encore pour quitter
        </div>
      )}

      {/* Refined Frosted-Glass Mobile Bottom Dock */}
      <nav
        aria-label="Navigation mobile"
        className={`no-print md:hidden fixed bottom-0 left-0 right-0 z-30 pb-[env(safe-area-inset-bottom)] bg-[#f7f6f3]/92 dark:bg-[#0b0f17]/92 backdrop-blur-xl border-t border-stone-200/85 dark:border-white/[0.08] shadow-[0_-6px_24px_-12px_rgba(15,23,42,0.12)] dark:shadow-[0_-8px_28px_-12px_rgba(0,0,0,0.7)] grid ${
          isAdmin ? 'grid-cols-6 px-1' : 'grid-cols-5 px-2'
        } items-center`}
      >
        {navItems.map(({ id, label, icon: Icon }) => {
          const active = activeTab === id && !showUploader;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleSwitchTab(id)}
              aria-current={active ? 'page' : undefined}
              className={`group h-[60px] flex flex-col items-center justify-center gap-0.5 text-[10.5px] tracking-tight transition-all duration-200 active:scale-95 cursor-pointer ${
                active
                  ? 'text-rose-700 dark:text-rose-400 font-semibold'
                  : 'text-slate-500 dark:text-slate-400 font-medium hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <span
                className={`inline-flex items-center justify-center rounded-full transition-all duration-200 ease-out ${
                  isAdmin ? 'w-10 h-7' : 'w-11 h-7'
                } ${
                  active
                    ? 'bg-rose-700/12 dark:bg-rose-400/18'
                    : 'bg-transparent group-hover:bg-stone-200/60 dark:group-hover:bg-white/[0.06]'
                }`}
              >
                <Icon
                  className={`w-[18px] h-[18px] transition-transform duration-200 ${
                    active ? 'animate-icon-pop' : ''
                  }`}
                  strokeWidth={active ? 2.15 : 1.7}
                />
              </span>
              <span className="leading-none truncate max-w-full px-0.5">{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MonCahierApp />
      <OfflineIndicator />
    </ErrorBoundary>
  );
}
