import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  ListChecks,
  Plus,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { doc, setDoc, deleteDoc, serverTimestamp } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { ActiveQcmResumeInfo } from '../lib/offlineCache';
import type { ThemeMode } from '../lib/theme';
import type { ModuleColorKey } from '../constants/defaultModules';
import {
  getModuleCover,
  MODULE_COLOR_OPTIONS,
  splitModuleTitle,
} from '../constants/moduleCovers';
import { ModuleCoverBackdrop } from './ModuleCoverBackdrop';
import { ThemeToggle } from './ThemeToggle';
import type {
  LessonDocument,
  ModuleItem,
  QcmDocument,
  RoomMember,
  StudyRoom,
} from '../types/cahier';

interface ModulesDashboardProps {
  roomId: string;
  user: User;
  room: StudyRoom;
  members: RoomMember[];
  modules: ModuleItem[];
  lessons: LessonDocument[];
  qcms: QcmDocument[];
  themeMode: ThemeMode;
  isDark: boolean;
  onChangeThemeMode: (next: ThemeMode) => void;
  onOpenRoom: () => void;
  onSelectModule: (moduleId: string) => void;
  onResumeLesson: (moduleId: string, lessonId: string) => void;
  onOpenQcmForLesson: (moduleId: string, lessonId: string) => void;
  inProgressQcm?: ActiveQcmResumeInfo | null;
  onResumeInProgressQcm?: (info: ActiveQcmResumeInfo) => void;
}

function normalizeSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .toLowerCase()
    .trim();
}

function buildSearchSnippet(text: string, normQuery: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const normClean = normalizeSearchText(clean);
  const idx = normClean.indexOf(normQuery);
  if (idx < 0) return clean.slice(0, 120) + (clean.length > 120 ? '…' : '');
  const start = Math.max(0, idx - 38);
  const end = Math.min(clean.length, idx + normQuery.length + 72);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export const ModulesDashboard: React.FC<ModulesDashboardProps> = ({
  roomId,
  user,
  room,
  members,
  modules,
  lessons,
  qcms,
  themeMode,
  isDark,
  onChangeThemeMode,
  onOpenRoom,
  onSelectModule,
  onResumeLesson,
  onOpenQcmForLesson,
  inProgressQcm,
  onResumeInProgressQcm,
}) => {
  const [showAdd, setShowAdd] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<ModuleColorKey>('rose');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteModId, setConfirmDeleteModId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!confirmDeleteModId) return;
    const t = window.setTimeout(() => setConfirmDeleteModId(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmDeleteModId]);

  const handleAddModule = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim().slice(0, 160);
    if (!trimmed || saving) return;

    setSaving(true);
    const modId = `mod_${Date.now()}`;
    const path = `rooms/${roomId}/modules/${modId}`;

    try {
      await commitOfflineSafe(
        setDoc(doc(db, 'rooms', roomId, 'modules', modId), {
          name: trimmed,
          color: newColor,
          order: Math.min(100, modules.length + 1),
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      setNewName('');
      setShowAdd(false);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteModule = async (modId: string) => {
    if (confirmDeleteModId !== modId) {
      setConfirmDeleteModId(modId);
      return;
    }
    setConfirmDeleteModId('');
    const path = `rooms/${roomId}/modules/${modId}`;
    try {
      await commitOfflineSafe(deleteDoc(doc(db, 'rooms', roomId, 'modules', modId)));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  };

  const matchesModule = (lesson: LessonDocument, mod: ModuleItem) =>
    lesson.moduleId === mod.id ||
    (!lesson.moduleId &&
      (lesson.subject || '').trim().toLowerCase() === mod.name.trim().toLowerCase());

  const orphanLessons = lessons.filter((l) => !modules.some((m) => matchesModule(l, m)));

  const latestLesson = lessons[0] || null;
  const latestLessonModule = latestLesson
    ? modules.find((m) => matchesModule(latestLesson, m)) || null
    : null;
  const latestLessonTargetModuleId = latestLessonModule?.id || '__other__';
  const latestLessonCover = latestLesson
    ? getModuleCover(
        latestLessonModule?.name || latestLesson.subject,
        latestLessonModule?.color || 'slate',
        latestLessonModule?.id || '__other__'
      )
    : null;

  const qcmLesson = inProgressQcm
    ? lessons.find((l) => l.id === inProgressQcm.lessonId) || null
    : null;
  const qcmModule = qcmLesson
    ? modules.find((m) => matchesModule(qcmLesson, m)) || null
    : null;
  const qcmCover = inProgressQcm
    ? getModuleCover(
        qcmModule?.name || qcmLesson?.subject || inProgressQcm.lessonTitle,
        qcmModule?.color || 'amber',
        qcmModule?.id
      )
    : null;

  const previewCover = getModuleCover(newName, newColor);
  const previewTitleParts = splitModuleTitle(newName || 'Nouveau module');
  const firstName = (user.displayName || 'Étudiant').split(' ')[0];
  const orphanCover = getModuleCover('Autres cours', 'rose', '__other__');

  const trimmedSearch = searchQuery.trim();
  const normSearch = useMemo(() => normalizeSearchText(trimmedSearch), [trimmedSearch]);
  const isSearchActive = normSearch.length >= 2;

  const searchResults = useMemo(() => {
    if (!isSearchActive) {
      return {
        matchedModules: [] as Array<{ mod: ModuleItem; lessonCount: number }>,
        matchedLessons: [] as Array<{
          lesson: LessonDocument;
          moduleId: string;
          moduleLabel: string;
          snippet: string;
          sectionHint: string;
          score: number;
        }>,
      };
    }

    const matchedModules = modules
      .filter((m) => normalizeSearchText(m.name).includes(normSearch))
      .map((mod) => ({
        mod,
        lessonCount: lessons.filter((l) => matchesModule(l, mod)).length,
      }));

    const matchedLessons: Array<{
      lesson: LessonDocument;
      moduleId: string;
      moduleLabel: string;
      snippet: string;
      sectionHint: string;
      score: number;
    }> = [];

    for (const lesson of lessons) {
      const mod = modules.find((m) => matchesModule(lesson, m)) || null;
      const targetModuleId = mod?.id || '__other__';
      const moduleLabel = splitModuleTitle(mod?.name || lesson.subject || 'Autres cours').title;

      const titleMatch = normalizeSearchText(lesson.title).includes(normSearch);
      const subjectMatch = normalizeSearchText(mod?.name || lesson.subject || '').includes(
        normSearch
      );

      let sectionHint = '';
      let snippet = '';
      let bodyMatchScore = 0;

      for (const sec of lesson.cahierData.sections) {
        const frTitleNorm = normalizeSearchText(sec.frenchTitle || '');
        const drTitleNorm = normalizeSearchText(sec.darijaTitle || '');
        if (frTitleNorm.includes(normSearch) || drTitleNorm.includes(normSearch)) {
          sectionHint = sec.frenchTitle || sec.darijaTitle;
          snippet = sec.darijaTitle && drTitleNorm.includes(normSearch) ? sec.darijaTitle : sec.frenchTitle;
          bodyMatchScore = Math.max(bodyMatchScore, 3);
          break;
        }

        const frText = sec.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' ');
        if (normalizeSearchText(frText).includes(normSearch)) {
          sectionHint = sec.frenchTitle || sec.darijaTitle;
          snippet = buildSearchSnippet(frText, normSearch);
          bodyMatchScore = Math.max(bodyMatchScore, 2);
          break;
        }

        const drText = (sec.darijaLines?.map((l) => l.text) || sec.darijaParagraphs).join(' ');
        if (normalizeSearchText(drText).includes(normSearch)) {
          sectionHint = sec.darijaTitle || sec.frenchTitle;
          snippet = buildSearchSnippet(drText, normSearch);
          bodyMatchScore = Math.max(bodyMatchScore, 2);
          break;
        }
      }

      if (titleMatch || subjectMatch || bodyMatchScore > 0) {
        const score = (titleMatch ? 10 : 0) + (subjectMatch ? 4 : 0) + bodyMatchScore;
        matchedLessons.push({
          lesson,
          moduleId: targetModuleId,
          moduleLabel,
          snippet:
            snippet ||
            `${lesson.cahierData.sections.length} sections · ${lesson.sourceStats.pagesOrSlides} pages`,
          sectionHint,
          score,
        });
      }
    }

    matchedLessons.sort((a, b) => b.score - a.score);

    return {
      matchedModules,
      matchedLessons: matchedLessons.slice(0, 24),
    };
  }, [isSearchActive, normSearch, modules, lessons]);

  return (
    <div className="space-y-7 animate-settle">
      {/* Unboxed Editorial Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pt-1">
        <div className="space-y-1.5 min-w-0">
          <p className="text-xs font-medium text-rose-700 dark:text-rose-400 truncate">
            Bonjour {firstName} · {room.name}
          </p>
          <h1 className="text-3xl sm:text-4xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight leading-none [text-wrap:balance]">
            Mes Cahiers
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 tabular-nums pt-0.5">
            {modules.length} {modules.length > 1 ? 'modules' : 'module'} · {lessons.length} cours ·{' '}
            {qcms.length} QCM · {members.length}/5 membres
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <ThemeToggle
            mode={themeMode}
            isDark={isDark}
            onChangeMode={onChangeThemeMode}
            variant="compact"
            className="min-h-[40px]"
          />

          <button
            type="button"
            onClick={onOpenRoom}
            className="group min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] shadow-[0_1px_2px_rgba(15,23,42,0.04)] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
          >
            <Users
              className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
              strokeWidth={1.75}
            />
            <span className="tabular-nums">{members.length < 2 ? 'Inviter' : `${members.length}/5`}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAdd((v) => !v)}
            aria-expanded={showAdd}
            className={`min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl border shadow-[0_1px_2px_rgba(15,23,42,0.04)] active:scale-[0.97] transition-all whitespace-nowrap cursor-pointer ${
              showAdd
                ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                : 'bg-white dark:bg-[#121722] text-slate-800 dark:text-slate-100 border-stone-200/90 dark:border-white/[0.1] hover:border-stone-300 dark:hover:border-white/[0.2] hover:bg-stone-50 dark:hover:bg-white/[0.08]'
            }`}
          >
            <Plus
              className={`w-3.5 h-3.5 transition-transform duration-200 ${
                showAdd ? 'rotate-45' : ''
              }`}
              strokeWidth={2.1}
            />
            <span>Module</span>
          </button>
        </div>
      </header>

      {/* Streamlined Create Module Drawer */}
      {showAdd && (
        <form
          onSubmit={handleAddModule}
          className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.09] rounded-2xl p-4 sm:p-5 space-y-4 shadow-xs animate-settle"
        >
          <div className="flex flex-col sm:flex-row gap-4 sm:items-center">
            {/* Live cover preview */}
            <div className="relative w-full sm:w-36 h-22 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-white/12">
              <ModuleCoverBackdrop cover={previewCover} alt={previewTitleParts.title} />
              <div className="relative z-10 h-full p-2.5 flex items-end">
                <span className="text-[11px] font-display font-bold text-white truncate max-w-[85%]">
                  {previewTitleParts.title}
                </span>
              </div>
            </div>

            <div className="flex-1 min-w-0 space-y-3">
              <div>
                <label
                  htmlFor="new-module-name"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Nom du module
                </label>
                <input
                  id="new-module-name"
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ex: IPS2 - Pharmacologie générale"
                  maxLength={160}
                  autoFocus
                  required
                  className="w-full min-h-[42px] px-3.5 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  className="flex items-center gap-2"
                  role="group"
                  aria-label="Thème visuel du cahier"
                >
                  <span className="text-xs text-slate-500 dark:text-slate-400 mr-0.5">Fond</span>
                  {MODULE_COLOR_OPTIONS.map((c) => {
                    const active = newColor === c.key;
                    return (
                      <button
                        key={c.key}
                        type="button"
                        onClick={() => setNewColor(c.key)}
                        aria-label={c.label}
                        aria-pressed={active}
                        title={c.label}
                        className={`w-6 h-6 rounded-full ${c.swatchClass} transition-transform flex items-center justify-center ${
                          active
                            ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-white ring-offset-white dark:ring-offset-[#121722] scale-110'
                            : 'opacity-75 hover:opacity-100 hover:scale-105'
                        }`}
                      >
                        {active && <Check className="w-3 h-3 text-white stroke-[3]" />}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2 ml-auto">
                  <button
                    type="button"
                    onClick={() => setShowAdd(false)}
                    className="min-h-[38px] px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors"
                  >
                    Annuler
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="min-h-[38px] px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-xl transition-colors"
                  >
                    {saving ? 'Ajout...' : 'Créer'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </form>
      )}

      {/* Global Instant Search Across Modules & Lessons */}
      {!showAdd && (lessons.length > 0 || modules.length > 0) && (
        <div className="relative">
          <Search
            className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            strokeWidth={1.85}
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && searchQuery) {
                setSearchQuery('');
              }
            }}
            placeholder="Rechercher un cours, un module, un terme FR ou بالدارجة..."
            aria-label="Rechercher dans tous les modules et cours"
            className="w-full min-h-[44px] pl-10 pr-10 py-2.5 text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-stone-200/90 dark:border-white/[0.09] rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] focus:outline-none focus:ring-2 focus:ring-rose-600/80 transition-shadow"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Effacer la recherche"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.08] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {isSearchActive && !showAdd && (
        <section
          aria-label="Résultats de recherche"
          className="space-y-4 animate-settle"
        >
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            <span>
              {searchResults.matchedModules.length + searchResults.matchedLessons.length} résultat
              {searchResults.matchedModules.length + searchResults.matchedLessons.length > 1
                ? 's'
                : ''}{' '}
              pour « {trimmedSearch} »
            </span>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="font-medium text-rose-700 dark:text-rose-400 hover:underline"
            >
              Tout afficher
            </button>
          </div>

          {searchResults.matchedModules.length === 0 &&
          searchResults.matchedLessons.length === 0 ? (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-6 py-10 text-center space-y-1.5">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Aucun cours ni module ne correspond à « {trimmedSearch} »
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Essayez un autre mot-clé en français ou en دارجة.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {searchResults.matchedModules.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {searchResults.matchedModules.map(({ mod, lessonCount }) => {
                    const { title } = splitModuleTitle(mod.name);
                    return (
                      <button
                        key={mod.id}
                        type="button"
                        onClick={() => onSelectModule(mod.id)}
                        className="group text-left bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] hover:border-rose-300 dark:hover:border-rose-500/40 rounded-xl px-4 py-3 flex items-center justify-between gap-3 transition-all cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-[11px] font-medium text-rose-700 dark:text-rose-400 uppercase tracking-wider">
                            Module
                          </div>
                          <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                            {title}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            {lessonCount} cours
                          </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 group-hover:translate-x-0.5 transition-all shrink-0" />
                      </button>
                    );
                  })}
                </div>
              )}

              {searchResults.matchedLessons.length > 0 && (
                <div className="space-y-2.5">
                  {searchResults.matchedLessons.map(
                    ({ lesson, moduleId, moduleLabel, snippet, sectionHint }) => (
                      <div
                        key={lesson.id}
                        className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] hover:border-stone-300 dark:hover:border-white/[0.16] rounded-2xl px-4 py-3.5 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-all"
                      >
                        <button
                          type="button"
                          onClick={() => onResumeLesson(moduleId, lesson.id)}
                          className="text-left min-w-0 flex-1 space-y-1 group cursor-pointer"
                        >
                          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                            {moduleLabel}
                            {sectionHint ? ` · ${sectionHint}` : ''}
                          </div>
                          <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors truncate">
                            {lesson.title}
                          </div>
                          <p
                            dir="auto"
                            className="text-xs text-slate-600 dark:text-slate-400 line-clamp-2 leading-relaxed"
                          >
                            {snippet}
                          </p>
                        </button>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => onOpenQcmForLesson(moduleId, lesson.id)}
                            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.05] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.1] rounded-xl transition-colors whitespace-nowrap cursor-pointer"
                          >
                            <ListChecks className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                            <span>QCM</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onResumeLesson(moduleId, lesson.id)}
                            className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 rounded-xl transition-colors whitespace-nowrap cursor-pointer"
                          >
                            <BookOpen className="w-3.5 h-3.5" />
                            <span>Ouvrir</span>
                          </button>
                        </div>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Single Unified "Continuer" Strip */}
      {!showAdd && !isSearchActive && inProgressQcm && onResumeInProgressQcm ? (
        <section className="bg-amber-50/75 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-500/20 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
          <div className="flex items-center gap-3.5 min-w-0">
            {qcmCover && (
              <div className="relative hidden sm:block w-14 h-12 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
                <ModuleCoverBackdrop
                  cover={qcmCover}
                  alt={inProgressQcm.lessonTitle}
                  compact
                  scrim={false}
                />
              </div>
            )}
            <div className="min-w-0 space-y-0.5">
              <div className="text-[11px] font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                QCM en cours · {inProgressQcm.answeredCount}/{inProgressQcm.totalQuestions}{' '}
                répondues
              </div>
              <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                {inProgressQcm.title}
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-400 truncate">
                {inProgressQcm.lessonTitle}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {latestLesson && latestLesson.id !== inProgressQcm.lessonId && (
              <button
                type="button"
                onClick={() => onResumeLesson(latestLessonTargetModuleId, latestLesson.id)}
                className="min-h-[40px] px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/[0.06] rounded-xl transition-colors whitespace-nowrap"
              >
                Dernier cours
              </button>
            )}
            <button
              type="button"
              onClick={() => onResumeInProgressQcm(inProgressQcm)}
              className="group flex-1 sm:flex-none min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
            >
              <span>Reprendre</span>
              <ArrowRight
                className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                strokeWidth={2}
              />
            </button>
          </div>
        </section>
      ) : !showAdd && !isSearchActive && latestLesson && latestLessonCover ? (
        <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 shadow-[0_2px_8px_-4px_rgba(15,23,42,0.08)] dark:shadow-[0_12px_32px_-16px_rgba(0,0,0,0.65)]">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="relative hidden sm:block w-14 h-12 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
              <ModuleCoverBackdrop
                cover={latestLessonCover}
                alt={latestLesson.title}
                compact
                scrim={false}
              />
            </div>
            <div className="min-w-0 space-y-0.5">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate tabular-nums">
                Dernière séance ·{' '}
                {splitModuleTitle(latestLessonModule?.name || latestLesson.subject).title}
              </div>
              <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                {latestLesson.title}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenQcmForLesson(latestLessonTargetModuleId, latestLesson.id)}
              className="group min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.05] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.11] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
            >
              <ListChecks
                className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
                strokeWidth={1.75}
              />
              <span>QCM</span>
            </button>
            <button
              type="button"
              onClick={() => onResumeLesson(latestLessonTargetModuleId, latestLesson.id)}
              className="group flex-1 sm:flex-none min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
            >
              <span>Ouvrir</span>
              <ArrowRight
                className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                strokeWidth={2}
              />
            </button>
          </div>
        </section>
      ) : null}

      {/* Unified Dark-Studio Frosted-Glass Module Gallery */}
      {!isSearchActive && (
      <section aria-label="Modules">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
          {modules.map((mod, idx) => {
            const moduleLessons = lessons.filter((l) => matchesModule(l, mod));
            const count = moduleLessons.length;
            const modNameLower = mod.name.trim().toLowerCase();
            const moduleQcmCount = qcms.filter(
              (q) =>
                moduleLessons.some((l) => l.id === q.lessonId) ||
                q.lessonTitle.toLowerCase() === `module : ${modNameLower}`
            ).length;
            const cover = getModuleCover(mod.name, mod.color, mod.id);
            const { kicker, title } = splitModuleTitle(mod.name);
            const numLabel = String(idx + 1).padStart(2, '0');
            const isConfirmingDelete = confirmDeleteModId === mod.id;

            return (
              <article
                key={mod.id}
                className={`group relative h-44 sm:h-48 rounded-2xl overflow-hidden ${cover.gradient} shadow-[0_6px_20px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.75)] hover:shadow-[0_18px_36px_-14px_rgba(15,23,42,0.38)] dark:hover:shadow-[0_22px_44px_-14px_rgba(0,0,0,0.9)] hover:-translate-y-0.5 active:scale-[0.99] transition-all duration-300`}
              >
                <ModuleCoverBackdrop cover={cover} alt={title} interactive />

                {/* Subtle glass hairline frame */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/10 group-hover:ring-white/25 transition-all duration-300"
                />

                <button
                  type="button"
                  onClick={() => onSelectModule(mod.id)}
                  className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl"
                >
                  {/* Top quiet index & optional program kicker */}
                  <div className="flex items-center justify-between gap-2 pr-10">
                    <span className="text-[11px] font-medium tracking-wider uppercase text-white/65 tabular-nums">
                      {kicker ? `${numLabel} · ${kicker}` : numLabel}
                    </span>
                  </div>

                  {/* Bottom anchored title positioned comfortably in the clear left zone */}
                  <div className="space-y-2">
                    <h2 className="max-w-[82%] text-base sm:text-[17px] font-bold text-white font-display leading-snug line-clamp-2 [text-wrap:balance]">
                      {title}
                    </h2>

                    <div className="flex items-center justify-between gap-2 text-xs text-white/75 tabular-nums">
                      <span className="truncate">
                        {count === 0
                          ? 'Prêt à remplir'
                          : moduleQcmCount > 0
                          ? `${count} cours · ${moduleQcmCount} QCM`
                          : `${count} cours`}
                      </span>
                      <ChevronRight
                        className="w-4 h-4 text-white/70 group-hover:text-white group-hover:translate-x-1 transition-all duration-200 shrink-0"
                        strokeWidth={1.9}
                      />
                    </div>
                  </div>
                </button>

                {count === 0 && (
                  <button
                    type="button"
                    onClick={() => handleDeleteModule(mod.id)}
                    title={
                      isConfirmingDelete
                        ? 'Appuyez encore pour supprimer ce module'
                        : 'Supprimer ce module'
                    }
                    aria-label={
                      isConfirmingDelete
                        ? 'Confirmer la suppression du module'
                        : 'Supprimer ce module'
                    }
                    className={`absolute top-3 right-3 z-20 min-h-[34px] rounded-xl text-white flex items-center justify-center gap-1 text-[11px] font-semibold backdrop-blur-xs transition-all ${
                      isConfirmingDelete
                        ? 'px-2.5 bg-red-600 opacity-100 shadow-sm'
                        : 'w-[34px] bg-black/35 hover:bg-red-600/90 opacity-85 lg:opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                    }`}
                  >
                    {isConfirmingDelete ? (
                      <>
                        <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                        <span>Confirmer</span>
                      </>
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                    )}
                  </button>
                )}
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
                onClick={() => onSelectModule('__other__')}
                className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl cursor-pointer"
              >
                <span className="text-[11px] font-medium tracking-wider uppercase text-white/65">
                  Divers
                </span>
                <div className="space-y-2">
                  <h2 className="max-w-[82%] text-base sm:text-[17px] font-bold text-white font-display leading-snug">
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
};
