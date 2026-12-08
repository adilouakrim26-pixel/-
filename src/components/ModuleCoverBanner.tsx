import React from 'react';
import { ArrowLeft, BookCopy, Plus } from 'lucide-react';
import type { ModuleColorKey } from '../constants/defaultModules';
import { getModuleCover, splitModuleTitle } from '../constants/moduleCovers';
import type { ThemeMode } from '../lib/theme';
import { ModuleCoverBackdrop } from './ModuleCoverBackdrop';
import { ThemeToggle } from './ThemeToggle';

interface ModuleCoverBannerProps {
  moduleId: string;
  moduleName: string;
  moduleColor: ModuleColorKey;
  lessonCount: number;
  qcmCount: number;
  themeMode: ThemeMode;
  isDark: boolean;
  onChangeThemeMode: (next: ThemeMode) => void;
  onBack: () => void;
  onOpenPolycop: () => void;
  onAddLesson: () => void;
}

export const ModuleCoverBanner: React.FC<ModuleCoverBannerProps> = ({
  moduleId,
  moduleName,
  moduleColor,
  lessonCount,
  qcmCount,
  themeMode,
  isDark,
  onChangeThemeMode,
  onBack,
  onOpenPolycop,
  onAddLesson,
}) => {
  const cover = getModuleCover(moduleName, moduleColor, moduleId);
  const { kicker, title } = splitModuleTitle(moduleName);

  const metaParts = [
    kicker,
    `${lessonCount} cours`,
    qcmCount > 0 ? `${qcmCount} QCM` : null,
  ].filter(Boolean);

  return (
    <section
      className={`no-print relative min-h-[156px] sm:min-h-[178px] rounded-2xl overflow-hidden ${cover.gradient} shadow-[0_12px_32px_-16px_rgba(15,23,42,0.38)] dark:shadow-[0_18px_44px_-16px_rgba(0,0,0,0.8)] flex flex-col justify-between p-4 sm:p-6 animate-settle`}
    >
      <ModuleCoverBackdrop cover={cover} alt={title} />

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/14"
      />

      {/* Top controls row */}
      <div className="relative z-10 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-black/30 hover:bg-black/50 backdrop-blur-md border border-white/15 active:scale-95 rounded-xl transition-all whitespace-nowrap cursor-pointer"
        >
          <ArrowLeft
            className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
            strokeWidth={1.9}
          />
          <span>Modules</span>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          {lessonCount > 0 && (
            <button
              type="button"
              onClick={onOpenPolycop}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-black/35 hover:bg-black/55 backdrop-blur-md border border-white/15 active:scale-95 rounded-xl transition-all whitespace-nowrap cursor-pointer"
            >
              <BookCopy className="w-3.5 h-3.5 text-white/90" strokeWidth={1.8} />
              <span>Polycopié</span>
            </button>
          )}
          <ThemeToggle
            mode={themeMode}
            isDark={isDark}
            onChangeMode={onChangeThemeMode}
            variant="overlay"
          />
        </div>
      </div>

      {/* Bottom title & primary module action */}
      <div className="relative z-10 flex flex-col sm:flex-row sm:items-end justify-between gap-3 pt-7">
        <div className="min-w-0 max-w-xl space-y-1">
          <p className="text-[11px] font-medium tracking-wider uppercase text-white/75 tabular-nums">
            {metaParts.join(' · ')}
          </p>
          <h1 className="text-xl sm:text-2xl font-bold text-white font-display leading-snug [text-wrap:balance]">
            {title}
          </h1>
        </div>

        <button
          type="button"
          onClick={onAddLesson}
          className="group self-start sm:self-end min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-900 bg-white hover:bg-stone-100 active:scale-[0.97] rounded-xl shadow-sm transition-all whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus
            className="w-3.5 h-3.5 transition-transform duration-200 group-hover:rotate-90"
            strokeWidth={2.2}
          />
          <span>Ajouter cours</span>
        </button>
      </div>
    </section>
  );
};
