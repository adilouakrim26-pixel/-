import React, { useEffect, useState } from 'react';
import { Upload, FileText, Loader2, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { doc, setDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  errorNeedsReload,
  fetchApiAuthenticated,
  reloadAppFresh,
  trimCahierFiguresToFit,
} from '../lib/apiClient';
import { getModuleCover, splitModuleTitle } from '../constants/moduleCovers';
import { ModuleCoverBackdrop } from './ModuleCoverBackdrop';
import type { CahierData, ModuleItem, SourceStats } from '../types/cahier';

interface LessonUploaderProps {
  roomId: string;
  user: User;
  customRules: string;
  modules: ModuleItem[];
  activeModule: ModuleItem | null;
  onCreated: (lessonId: string, moduleId: string) => void;
  onClose?: () => void;
}

export const LessonUploader: React.FC<LessonUploaderProps> = ({
  roomId,
  user,
  customRules,
  modules,
  activeModule,
  onCreated,
  onClose,
}) => {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [lessonTitle, setLessonTitle] = useState<string>('');
  const [detailLevel, setDetailLevel] = useState<'complet' | 'equilibre' | 'court'>('equilibre');
  const [selectedModuleId, setSelectedModuleId] = useState<string>(
    activeModule?.id || modules[0]?.id || ''
  );
  const [isDragging, setIsDragging] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [progressSteps, setProgressSteps] = useState<{ step: string; detail: string }[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showReloadAction, setShowReloadAction] = useState(false);

  useEffect(() => {
    if (activeModule?.id) {
      setSelectedModuleId(activeModule.id);
    } else if (!selectedModuleId && modules[0]?.id) {
      setSelectedModuleId(modules[0].id);
    }
  }, [activeModule?.id, modules]);

  const targetModule = modules.find((m) => m.id === selectedModuleId) || activeModule || null;

  const stripFileExtension = (fileName: string) =>
    fileName.replace(/\.(pdf|pptx)$/i, '').trim();

  const validateAndAssignFile = (f: File | null) => {
    setErrorMsg(null);
    if (!f) {
      setSelectedFile(null);
      setLessonTitle('');
      return;
    }
    const lower = f.name.toLowerCase();
    if (!lower.endsWith('.pdf') && !lower.endsWith('.pptx')) {
      if (lower.endsWith('.ppt')) {
        setErrorMsg(
          'هاد الملف بصيغة PowerPoint قديمة (.ppt). حفظو كـ .pptx أو .pdf من PowerPoint أو Google Slides وعاود رفعو.'
        );
      } else {
        setErrorMsg('Veuillez choisir un fichier .pdf ou .pptx uniquement.');
      }
      setSelectedFile(null);
      setLessonTitle('');
      return;
    }
    if (f.size > 40 * 1000 * 1000) {
      setErrorMsg('Fichier trop volumineux (max 40 MB).');
      setSelectedFile(null);
      setLessonTitle('');
      return;
    }
    setSelectedFile(f);
    setLessonTitle(stripFileExtension(f.name).slice(0, 200));
  };

  const formatFileSize = (bytes: number) =>
    bytes >= 1_000_000
      ? `${(bytes / 1_000_000).toFixed(2)} MB`
      : `${Math.max(1, Math.round(bytes / 1_000))} KB`;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    validateAndAssignFile(e.target.files?.[0] || null);
  };

  const handleDrop = (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (processing) return;
    validateAndAssignFile(e.dataTransfer.files?.[0] || null);
  };

  const handleProcess = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || processing) return;

    if (!navigator.onLine) {
      setErrorMsg(
        'Connexion internet requise pour analyser un nouveau fichier PDF/PPTX. Tous vos cours déjà créés restent disponibles hors ligne ! (خارج التغطية: الدروس المحفوظة قبل باقية خدامة)'
      );
      return;
    }

    setProcessing(true);
    setErrorMsg(null);
    setShowReloadAction(false);
    setProgressSteps([]);

    try {
      // Snapshot file bytes in memory first to avoid Chrome Android ERR_UPLOAD_FILE_CHANGED
      // when picking a PDF/PPTX from Google Drive or temporary content:// URIs.
      let fileBlob: Blob;
      try {
        const bytes = await selectedFile.arrayBuffer();
        fileBlob = new Blob([bytes], {
          type: selectedFile.type || 'application/octet-stream',
        });
      } catch {
        throw new Error(
          'ما قدرش المتصفح يقرا هاد الملف (تغيّر المسار أو انتهت صلاحيته). عاود اختار الملف من جديد وجرب.'
        );
      }

      const buildFormData = () => {
        const fd = new FormData();
        fd.append('file', fileBlob, selectedFile.name);
        fd.append('customRules', customRules);
        fd.append('subjectHint', targetModule?.name || '');
        fd.append('detailLevel', detailLevel);
        return fd;
      };

      const response = await fetchApiAuthenticated(
        '/api/cahier/process',
        () => ({
          method: 'POST',
          body: buildFormData(),
        }),
        {
          onReconnect: () => {
            setProgressSteps([
              {
                step: 'reconnect',
                detail: 'جاري إيقاظ الخادم وإعادة المحاولة تلقائياً...',
              },
            ]);
          },
        }
      );

      if (!response.ok || !response.body) {
        if (response.status === 413) {
          throw new Error('حجم الملف كبير بزاف على الخادم (413). حاول تصغرو أو تقسمو لأجزاء أصغر.');
        }
        if (response.status === 429) {
          throw new Error('درتي بزاف ديال الطلبات فـ وقت قصير. تسنى شوية وعاود جرب.');
        }
        throw new Error(`Erreur serveur (${response.status}) — عاود جرب بعد ثواني.`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      type ProcessResult = { cahierData: CahierData; sourceStats: SourceStats };
      let finalPayload: ProcessResult | null = null;

      const processFrame = (frame: string): ProcessResult | null => {
        const lines = frame.split(/\r?\n/);
        let eventType = 'message';
        let dataStr = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) eventType = line.slice(7).trim();
          else if (line.startsWith('data: ')) dataStr += line.slice(6);
        }
        if (!dataStr) return null;
        const payload = JSON.parse(dataStr);

        if (eventType === 'progress') {
          setProgressSteps((prev) => [...prev, payload]);
        } else if (eventType === 'error') {
          throw new Error(payload.message || 'Erreur lors de la génération.');
        } else if (eventType === 'complete') {
          return payload as ProcessResult;
        }
        return null;
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            for (const frame of buffer.split(/\r?\n\r?\n/)) {
              if (frame.trim()) {
                const res = processFrame(frame);
                if (res) finalPayload = res;
              }
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || '';

        for (const frame of frames) {
          if (frame.trim()) {
            const res = processFrame(frame);
            if (res) finalPayload = res;
          }
        }
      }

      if (!finalPayload) {
        throw new Error(
          'انقطع الاتصال قبل اكتمال الملخص. عاود جرب أو اختر "Équilibré" إلا كان الملف كبير بزاف. (Réponse incomplète du serveur.)'
        );
      }

      const lessonId = `lesson_${Date.now()}`;
      const lowerName = selectedFile.name.toLowerCase();
      const fileType = lowerName.endsWith('.pptx') ? 'pptx' : 'pdf';
      const lessonPath = `rooms/${roomId}/lessons/${lessonId}`;
      const resolvedModuleId = targetModule?.id || '';
      const resolvedSubject = (targetModule?.name || finalPayload.cahierData.subject).slice(0, 120);
      const exactTitle = (
        lessonTitle.trim() ||
        stripFileExtension(selectedFile.name) ||
        finalPayload.cahierData.lessonTitle
      ).slice(0, 200);

      const rawCahierToSave: CahierData = {
        ...finalPayload.cahierData,
        lessonTitle: exactTitle,
        subject: resolvedSubject,
      };
      const fitted = trimCahierFiguresToFit(rawCahierToSave);
      if (!fitted.fits) {
        throw new Error(
          'هاد الدرس طويل بزاف على الحد الأقصى للحفظ (1 MB). جرّب تختار مستوى "Équilibré" أو "Express" أو قسم الملف لجوج أجزاء.'
        );
      }
      if (fitted.trimmedCount > 0) {
        setProgressSteps((prev) => [
          ...prev,
          {
            step: 'trim',
            detail: `تم ضغط الدرس بحذف ${fitted.trimmedCount} صورة كبيرة باش يتحفظ النص كامل بأمان.`,
          },
        ]);
      }

      try {
        await commitOfflineSafe(
          setDoc(doc(db, 'rooms', roomId, 'lessons', lessonId), {
            roomId,
            moduleId: resolvedModuleId,
            createdBy: user.uid,
            creatorName: (user.displayName || 'Étudiant').slice(0, 120),
            title: exactTitle,
            subject: resolvedSubject,
            fileName: selectedFile.name.slice(0, 255),
            fileType,
            sourceStats: finalPayload.sourceStats,
            cahierData: fitted.cahierData,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }),
          5000
        );

        await commitOfflineSafe(
          updateDoc(doc(db, 'rooms', roomId), {
            activeLessonId: lessonId,
            updatedAt: serverTimestamp(),
          })
        );
      } catch (fsErr) {
        handleFirestoreError(fsErr, OperationType.CREATE, lessonPath);
      }

      onCreated(lessonId, resolvedModuleId);
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'Erreur inattendue.';
      setShowReloadAction(errorNeedsReload(err));
      if (/^failed to fetch$/i.test(raw.trim()) || /^load failed$/i.test(raw.trim())) {
        setErrorMsg(
          'تقطع الاتصال بالخادم وسط الإرسال. اضغط على "تحديث الصفحة" وعاود جرب.'
        );
      } else {
        setErrorMsg(raw);
      }
    } finally {
      setProcessing(false);
    }
  };

  const previewMod = modules.find((m) => m.id === selectedModuleId) || modules[0] || null;
  const previewModCover = previewMod
    ? getModuleCover(previewMod.name, previewMod.color, previewMod.id)
    : null;

  return (
    <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-5 shadow-xs animate-settle">
      <div className="flex items-start justify-between gap-4 pb-4 border-b border-stone-100 dark:border-white/[0.06]">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight">
            Importer un cours
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            PDF ou PowerPoint (.pptx) · lecture complète des tableaux et schémas, vérification en 3 passes.
          </p>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors"
            aria-label="Fermer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <form onSubmit={handleProcess} className="space-y-5">
        <div>
          <label
            htmlFor="uploader-module-select"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
          >
            Module de destination
          </label>
          <div className="flex items-center gap-3">
            {previewModCover && previewMod && (
              <div className="relative hidden sm:block w-14 h-[44px] rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
                <ModuleCoverBackdrop
                  cover={previewModCover}
                  alt={splitModuleTitle(previewMod.name).title}
                  compact
                  scrim={false}
                />
              </div>
            )}
            <select
              id="uploader-module-select"
              value={selectedModuleId}
              onChange={(e) => setSelectedModuleId(e.target.value)}
              disabled={processing}
              className="flex-1 min-w-0 min-h-[44px] px-3.5 py-2.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
            >
              {modules.map((m) => (
                <option key={m.id} value={m.id}>
                  {splitModuleTitle(m.name).title}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
            Niveau de détail · <span className="font-arabic">مستوى التفاصيل</span>
          </span>
          <div className="grid grid-cols-3 gap-1.5 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08]">
            {(
              [
                { key: 'complet', label: 'Complet', hint: 'شامل بلا نقصان' },
                { key: 'equilibre', label: 'Équilibré', hint: 'متوازن (موصى به)' },
                { key: 'court', label: 'Express', hint: 'مختصر سريع' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.key}
                type="button"
                disabled={processing}
                onClick={() => setDetailLevel(opt.key)}
                className={`min-h-[42px] px-2 py-1.5 rounded-lg transition-colors text-center ${
                  detailLevel === opt.key
                    ? 'bg-white dark:bg-[#192030] text-rose-700 dark:text-rose-400 shadow-xs font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <div className="text-xs leading-tight">{opt.label}</div>
                <div className="text-[10px] font-arabic opacity-80 leading-tight mt-0.5">
                  {opt.hint}
                </div>
              </button>
            ))}
          </div>
        </div>

        <label
          onDragOver={(e) => {
            e.preventDefault();
            if (!processing) setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`block border-2 border-dashed rounded-2xl p-7 text-center cursor-pointer transition-colors ${
            isDragging
              ? 'border-rose-600 bg-rose-50/70 dark:bg-rose-950/30'
              : selectedFile
              ? 'border-rose-300 dark:border-rose-700/60 bg-rose-50/35 dark:bg-rose-950/15'
              : 'border-stone-300 dark:border-white/[0.14] hover:border-rose-400 dark:hover:border-rose-500 bg-stone-50/70 dark:bg-[#0b0e14]/70'
          }`}
        >
          <input
            type="file"
            accept=".pdf,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation"
            onChange={handleFileChange}
            disabled={processing}
            className="sr-only"
          />
          <div className="w-12 h-12 rounded-2xl bg-rose-700/10 dark:bg-rose-500/15 text-rose-700 dark:text-rose-400 flex items-center justify-center mx-auto mb-3">
            {selectedFile ? <FileText className="w-6 h-6" /> : <Upload className="w-6 h-6" />}
          </div>
          {selectedFile ? (
            <div className="space-y-1.5">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate max-w-md mx-auto">
                {selectedFile.name}
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {formatFileSize(selectedFile.size)} ·{' '}
                {selectedFile.name.toLowerCase().endsWith('.pptx') ? 'PowerPoint (.pptx)' : 'PDF'} · Prêt
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Déposez ou cliquez pour choisir un PDF ou PowerPoint (.pptx)
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Jusqu&apos;à 40 MB</div>
            </div>
          )}
        </label>

        {selectedFile && (
          <div>
            <label
              htmlFor="lesson-exact-title"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Nom du cours · <span className="font-arabic">سمية الدرس</span>
            </label>
            <input
              id="lesson-exact-title"
              type="text"
              value={lessonTitle}
              onChange={(e) => setLessonTitle(e.target.value)}
              disabled={processing}
              maxLength={200}
              placeholder={stripFileExtension(selectedFile.name)}
              className="w-full px-3.5 py-2.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
            />
          </div>
        )}

        {progressSteps.length > 0 && (
          <div className="divide-y divide-stone-100 dark:divide-white/[0.06] border-t border-b border-stone-100 dark:border-white/[0.06]">
            {progressSteps.map((s, idx) => {
              const isLast = idx === progressSteps.length - 1 && processing;
              return (
                <div key={idx} className="py-2.5 flex items-start gap-2.5 text-xs">
                  {isLast ? (
                    <Loader2 className="w-4 h-4 text-rose-700 dark:text-rose-400 animate-spin shrink-0 mt-0.5" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  )}
                  <span className="text-slate-700 dark:text-slate-300 font-arabic leading-relaxed">
                    {s.detail}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {errorMsg && (
          <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 text-xs rounded-xl p-3 flex flex-wrap items-center justify-between gap-2.5">
            <span className="font-arabic leading-relaxed flex-1 min-w-[200px]">{errorMsg}</span>
            {showReloadAction && (
              <button
                type="button"
                onClick={() => void reloadAppFresh()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-700 hover:bg-red-800 text-white font-arabic font-medium text-[11px] shrink-0 transition-colors"
              >
                <RefreshCw className="w-3 h-3" />
                <span>تحديث الصفحة</span>
              </button>
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-1">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              disabled={processing}
              className="min-h-[42px] px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors"
            >
              Annuler
            </button>
          )}
          <button
            type="submit"
            disabled={!selectedFile || processing}
            className="min-h-[42px] inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded-xl transition-colors"
          >
            {processing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {processing ? 'Analyse & 3 Révisions...' : 'Générer Mon Cahier'}
          </button>
        </div>
      </form>
    </div>
  );
};
