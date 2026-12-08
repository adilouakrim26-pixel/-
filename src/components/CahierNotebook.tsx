import React, { useEffect, useRef, useState } from 'react';
import {
  Download,
  Printer,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Sparkles,
  CheckSquare,
  Type,
  ArrowRight,
  GitBranch,
  Headphones,
  ImagePlus,
  Images,
  Loader2,
  Maximize2,
  Trash2,
  X,
} from 'lucide-react';
import { domToCanvas } from 'modern-screenshot';
import { jsPDF } from 'jspdf';
import {
  getDarijaDisplayRuns,
  splitInlineNumberedDarijaLines,
  splitInlineNumberedFrenchBlocks,
} from '../lib/formatCahier';
import {
  fetchApiAuthenticated,
  getUtf8ByteLength,
  MAX_FIRESTORE_CAHIER_BYTES,
  trimCahierFiguresToFit,
} from '../lib/apiClient';
import type { CahierData, InkColor, SectionFigure, SourceStats } from '../types/cahier';

async function compressFileToFigureDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image illisible'));
      el.src = objectUrl;
    });

    const attempts = [
      { maxDim: 680, quality: 0.72 },
      { maxDim: 540, quality: 0.58 },
      { maxDim: 440, quality: 0.48 },
    ];

    let bestUrl = '';
    for (const { maxDim, quality } of attempts) {
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas indisponible');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      bestUrl = dataUrl;
      if (dataUrl.length <= 58_000) break;
    }
    if (!bestUrl) throw new Error('Compression impossible');
    return bestUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

interface CahierNotebookProps {
  cahierData: CahierData;
  sourceStats?: SourceStats;
  fileName?: string;
  onUpdateCahierData?: (updated: CahierData) => Promise<void> | void;
  onOpenQcm?: () => void;
  onOpenMindMap?: () => void;
  onOpenPodcast?: () => void;
}

const INK_CLASS: Record<InkColor, string> = {
  red: 'ink-red',
  green: 'ink-green',
  black: 'ink-black',
  purple: 'ink-purple',
  blue: 'ink-blue',
};

const DARIJA_CLASS: Record<InkColor, string> = {
  red: 'darija-red',
  green: 'darija-green',
  blue: 'darija-blue',
  black: 'darija-black',
  purple: 'darija-purple',
};

const LINE_HEIGHT_PX = 26;

export const CahierNotebook: React.FC<CahierNotebookProps> = ({
  cahierData,
  sourceStats,
  fileName,
  onUpdateCahierData,
  onOpenQcm,
  onOpenMindMap,
  onOpenPodcast,
}) => {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const sourceDocInputRef = useRef<HTMLInputElement | null>(null);

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [extractingFigures, setExtractingFigures] = useState(false);
  const [fetchingSmartFigures, setFetchingSmartFigures] = useState(false);
  const [fetchingSectionIdx, setFetchingSectionIdx] = useState<number | null>(null);
  const [showAudit, setShowAudit] = useState(false);
  const [largeText, setLargeText] = useState(false);
  const [zoomedFigure, setZoomedFigure] = useState<SectionFigure | null>(null);
  const [uploadTargetIdx, setUploadTargetIdx] = useState<number | null>(null);
  const [figureMessage, setFigureMessage] = useState<string | null>(null);
  const [figureMessageTone, setFigureMessageTone] = useState<'warn' | 'success'>('warn');

  useEffect(() => {
    if (!zoomedFigure) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomedFigure(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomedFigure]);

  const handleTriggerAddFigure = (sectionIdx: number) => {
    if (!onUpdateCahierData) return;
    setFigureMessage(null);
    setUploadTargetIdx(sectionIdx);
    imageInputRef.current?.click();
  };

  const handleImageFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const targetIdx = uploadTargetIdx;
    setUploadTargetIdx(null);
    if (!file || targetIdx === null || !onUpdateCahierData) return;
    if (!file.type.startsWith('image/')) {
      setFigureMessageTone('warn');
      setFigureMessage('ختار ملف صورة صحيح (PNG, JPG أو WebP).');
      return;
    }

    try {
      const dataUrl = await compressFileToFigureDataUrl(file);
      const captionBase = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      const targetSec = cahierData.sections[targetIdx];
      if (!targetSec) return;

      const newFig: SectionFigure = {
        id: `fig_up_${Date.now()}`,
        dataUrl,
        caption: captionBase && captionBase.length <= 80 ? captionBase : targetSec.frenchTitle || 'Schéma',
        source: 'upload',
      };

      const nextSections = cahierData.sections.map((s, i) =>
        i === targetIdx ? { ...s, figures: [...(s.figures || []), newFig].slice(0, 3) } : s
      );
      const nextCahier: CahierData = { ...cahierData, sections: nextSections };

      if (getUtf8ByteLength(nextCahier) > MAX_FIRESTORE_CAHIER_BYTES) {
        setFigureMessageTone('warn');
        setFigureMessage('الدرس عامر بزاف بالصور دابا. مسح شي صورة غير مهمة قبل ما تزيد وحدة جديدة.');
        return;
      }

      await onUpdateCahierData(nextCahier);
      setFigureMessage(null);
    } catch {
      setFigureMessageTone('warn');
      setFigureMessage('ما قدرناش نقراو هاد الصورة. جرب صورة أخرى (JPG/PNG).');
    }
  };

  const handleSourceDocPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !onUpdateCahierData || extractingFigures) return;

    const lower = file.name.toLowerCase();
    const isPdf = lower.endsWith('.pdf') || file.type === 'application/pdf';
    const isPptx =
      lower.endsWith('.pptx') ||
      file.type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (!isPdf && !isPptx) {
      setFigureMessageTone('warn');
      setFigureMessage('ختار ملف الدرس بصيغة PDF أو PPTX فقط.');
      return;
    }
    if (file.size > 40 * 1024 * 1024) {
      setFigureMessageTone('warn');
      setFigureMessage('حجم الملف فات 40 MB. صغّرو شوية وعاود جرب.');
      return;
    }

    setExtractingFigures(true);
    setFigureMessage(null);
    try {
      const sectionSummaries = cahierData.sections.map((s, i) => ({
        index: i,
        title: (s.frenchTitle || s.darijaTitle || `Section ${i + 1}`).trim().slice(0, 100),
        preview: (s.frenchBlocks || [])
          .slice(0, 3)
          .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180),
      }));

      const response = await fetchApiAuthenticated('/api/cahier/extract-figures', () => {
        const fd = new FormData();
        fd.append('file', file);
        fd.append('sectionsJson', JSON.stringify(sectionSummaries));
        return { method: 'POST', body: fd };
      });

      const payload = (await response.json().catch(() => ({}))) as {
        figuresBySection?: Record<string, SectionFigure[]>;
        embeddedCount?: number;
        error?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error || 'تعذر استخراج الصور من الملف.');
      }

      const map = payload.figuresBySection || {};
      let added = 0;
      const nowStamp = Date.now();
      const nextSections = cahierData.sections.map((sec, i) => {
        const incoming = map[String(i)];
        if (!Array.isArray(incoming) || incoming.length === 0) return sec;
        const existing = sec.figures || [];
        const existingUrls = new Set(existing.map((f) => f.dataUrl));
        const merged = [...existing];
        for (const fig of incoming) {
          if (merged.length >= 3) break;
          if (!fig?.dataUrl || existingUrls.has(fig.dataUrl)) continue;
          existingUrls.add(fig.dataUrl);
          merged.push({
            ...fig,
            id: `${fig.id || 'fig'}_${nowStamp}_${added + 1}`,
          });
          added += 1;
        }
        return merged.length > 0 ? { ...sec, figures: merged } : sec;
      });

      if (added === 0) {
        setFigureMessageTone('warn');
        setFigureMessage(
          'ما لقيناش صور وسط هاد الملف — جرب زر "صور ذكية" الفوق باش يجيب ليك صور وخطاطات طبية مجانية أوتوماتيكياً على حساب كل فقرة.'
        );
        return;
      }

      const fitted = trimCahierFiguresToFit({ ...cahierData, sections: nextSections });
      if (!fitted.fits) {
        setFigureMessageTone('warn');
        setFigureMessage('الدرس وصل للحد الأقصى للحفظ (1 MB). مسح شي صورة قبل ما تزيد أخرى.');
        return;
      }

      const savedCount = Math.max(0, added - fitted.trimmedCount);
      await onUpdateCahierData(fitted.cahierData);
      setFigureMessageTone('success');
      setFigureMessage(
        savedCount > 0
          ? `تم استخراج ودمج ${savedCount} صورة/خطاطة مباشرة قدام شرح الدارجة.`
          : 'الدرس عامر بزاف، ما بقاتش مساحة لحفظ صور إضافية.'
      );
    } catch (err) {
      setFigureMessageTone('warn');
      setFigureMessage(
        err instanceof Error ? err.message : 'وقع خطأ أثناء استخراج الصور من الملف.'
      );
    } finally {
      setExtractingFigures(false);
    }
  };

  const handleFetchSmartFigures = async (singleIdx?: number) => {
    if (!onUpdateCahierData || fetchingSmartFigures || fetchingSectionIdx !== null) return;

    const isSingle = typeof singleIdx === 'number';
    const buildSummary = (s: CahierData['sections'][number], i: number) => {
      const frPreview = (s.frenchBlocks || [])
        .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 720);

      const darijaTitleText = (s.darijaTitle || '').replace(/\s+/g, ' ').trim();
      const darijaBodyText = (
        s.darijaLines && s.darijaLines.length > 0
          ? s.darijaLines.map((l) =>
              l.runs && l.runs.length > 0
                ? l.runs.map((r) => r.text || '').join('')
                : l.text || ''
            )
          : s.darijaParagraphs || []
      )
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const arSnippet = `${darijaTitleText}${darijaTitleText && darijaBodyText ? ' : ' : ''}${darijaBodyText}`
        .trim()
        .slice(0, 220);

      const preview = arSnippet
        ? `${frPreview}${frPreview ? ' | ' : ''}${arSnippet}`.slice(0, 960)
        : frPreview;

      return {
        index: i,
        title: (s.frenchTitle || s.darijaTitle || `Section ${i + 1}`).trim().slice(0, 130),
        preview,
      };
    };

    const targetSummaries = isSingle
      ? cahierData.sections[singleIdx]
        ? [buildSummary(cahierData.sections[singleIdx], singleIdx)]
        : []
      : cahierData.sections
          .map((s, i) => ({ s, i }))
          .filter(({ s }) => (s.figures?.length || 0) === 0)
          .map(({ s, i }) => buildSummary(s, i));

    if (targetSummaries.length === 0) {
      setFigureMessageTone('warn');
      setFigureMessage('كل الفقرات ديجا فيهم صور! إلا بغيتي صورة إضافية لفقرة معينة كليكي على أيقونة النجمة حداها.');
      return;
    }

    if (isSingle) setFetchingSectionIdx(singleIdx);
    else setFetchingSmartFigures(true);
    setFigureMessage(null);

    try {
      const response = await fetchApiAuthenticated('/api/cahier/smart-figures', () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lessonTitle: cahierData.lessonTitle,
          subject: cahierData.subject,
          sections: targetSummaries,
          singleSection: isSingle,
          maxTotal: isSingle ? 1 : 6,
        }),
      }));

      const payload = (await response.json().catch(() => ({}))) as {
        figuresBySection?: Record<string, SectionFigure[]>;
        embeddedCount?: number;
        stage?: 'ok' | 'no_targets' | 'fetch_failed' | 'filtered_out';
        error?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error || 'تعذر جلب الصور التوضيحية دابا.');
      }

      const map = payload.figuresBySection || {};
      let added = 0;
      const nowStamp = Date.now();
      const nextSections = cahierData.sections.map((sec, i) => {
        const incoming = map[String(i)];
        if (!Array.isArray(incoming) || incoming.length === 0) return sec;
        const existing = sec.figures || [];
        const existingUrls = new Set(existing.map((f) => f.dataUrl));
        const merged = [...existing];
        for (const fig of incoming) {
          if (merged.length >= 3) break;
          if (!fig?.dataUrl || existingUrls.has(fig.dataUrl)) continue;
          existingUrls.add(fig.dataUrl);
          merged.push({
            ...fig,
            id: `${fig.id || 'fig_web'}_${nowStamp}_${added + 1}`,
          });
          added += 1;
        }
        return merged.length > 0 ? { ...sec, figures: merged } : sec;
      });

      if (added === 0) {
        setFigureMessageTone('warn');
        const stage = payload.stage;
        if (stage === 'fetch_failed') {
          setFigureMessage(
            'تعذر الاتصال بمصدر الصور المجانية دابا — عاود جرب بعد لحظة قصيرة.'
          );
        } else if (stage === 'filtered_out') {
          setFigureMessage(
            isSingle
              ? 'ما لقيناش صورة واضحة ومطابقة لهاد الفقرة بالضبط — تقدر تحط صورة من عندك بزر "+ صورة".'
              : 'لقينا صور أولية ولكن ما تأكدناش من الدقة ديالها — جرب أيقونة ✨ مباشرة حدا الفقرة اللي بغيتي أو زر "+ صورة".'
          );
        } else {
          setFigureMessage(
            isSingle
              ? 'هاد الفقرة كتبان نظرية وما لقيناش ليها خطاطة مباشرة — تقدر تزيد صورة من عندك بزر "+ صورة".'
              : 'هاد الفقرات كيبانو نظريين — إلا كانت شي فقرة فيها عضو أو رسم، كليكي على أيقونة ✨ اللي حداها مباشرة أو زر "+ صورة".'
          );
        }
        return;
      }

      const fitted = trimCahierFiguresToFit({ ...cahierData, sections: nextSections });
      if (!fitted.fits) {
        setFigureMessageTone('warn');
        setFigureMessage('الدرس وصل للحد الأقصى للحفظ (1 MB). مسح شي صورة قبل ما تزيد أخرى.');
        return;
      }

      const savedCount = Math.max(0, added - fitted.trimmedCount);
      await onUpdateCahierData(fitted.cahierData);
      setFigureMessageTone('success');
      const hasMoreEmpty = !isSingle && targetSummaries.length > 6 && savedCount >= 6;
      setFigureMessage(
        savedCount > 0
          ? isSingle
            ? 'تمت إضافة صورة توضيحية مجانية قدام شرح الدارجة.'
            : `تم جلب ودمج ${savedCount} صورة/خطاطة طبية مجانية قدام شرح الدارجة.${hasMoreEmpty ? ' (ضغط مرة أخرى لباقي الفقرات)' : ''}`
          : 'الدرس عامر بزاف، ما بقاتش مساحة لحفظ صور إضافية.'
      );
    } catch (err) {
      setFigureMessageTone('warn');
      setFigureMessage(
        err instanceof Error ? err.message : 'وقع خطأ أثناء البحث على الصور المجانية.'
      );
    } finally {
      if (isSingle) setFetchingSectionIdx(null);
      else setFetchingSmartFigures(false);
    }
  };

  const handleRemoveFigure = async (sectionIdx: number, figureId: string) => {
    if (!onUpdateCahierData) return;
    const nextSections = cahierData.sections.map((s, i) => {
      if (i !== sectionIdx) return s;
      const remaining = (s.figures || []).filter((f) => f.id !== figureId);
      const { figures: _old, ...rest } = s;
      return remaining.length > 0 ? { ...rest, figures: remaining } : rest;
    });
    await onUpdateCahierData({ ...cahierData, sections: nextSections });
    if (zoomedFigure?.id === figureId) setZoomedFigure(null);
  };

  const handleDownloadPdf = async () => {
    if (!sheetRef.current || !headerRef.current || !bodyRef.current || !footerRef.current || exporting) {
      return;
    }
    setExporting(true);
    setExportError(null);

    const sheetEl = sheetRef.current;
    sheetEl.classList.add('cahier-force-light');

    try {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      await new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r()))
      );

      const pdf = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4',
      });

      const pageWidthMm = pdf.internal.pageSize.getWidth();
      const pageHeightMm = pdf.internal.pageSize.getHeight();
      const exportCssWidth = 794;
      const scale = 2;
      const pageCanvasW = Math.round(exportCssWidth * scale);
      const pageCanvasH = Math.round(pageCanvasW * (pageHeightMm / pageWidthMm));

      const [headerCanvas, footerCanvas] = await Promise.all([
        domToCanvas(headerRef.current, { scale, backgroundColor: '#ffffff' }),
        domToCanvas(footerRef.current, { scale, backgroundColor: '#ffffff' }),
      ]);

      const rawHeaderDrawH = Math.round(
        (headerCanvas.height / Math.max(1, headerCanvas.width)) * pageCanvasW
      );
      const headerDrawH = Math.min(rawHeaderDrawH, Math.round(pageCanvasH * 0.22));
      const footerDrawH = Math.min(
        Math.round((footerCanvas.height / Math.max(1, footerCanvas.width)) * pageCanvasW),
        Math.round(pageCanvasH * 0.1)
      );
      const contHeaderH = Math.round(30 * scale);
      const bodyTopGapFirst = Math.round(18 * scale);
      const bodyTopGapCont = Math.round(14 * scale);
      const bodyBottomGap = Math.round(14 * scale);
      const footerTopCanvasY = pageCanvasH - footerDrawH;
      const maxCursorY = footerTopCanvasY - bodyBottomGap;
      const marginX = Math.round(56 * scale);
      const bodyPadLeft = Math.round(74 * scale);
      const bodyPadRight = Math.round(32 * scale);
      const bodyContentW = pageCanvasW - bodyPadLeft - bodyPadRight;
      const bodyCssWidth = Math.max(1, bodyRef.current.clientWidth - 74 - 32);

      const getBodyStartY = (isFirstPage: boolean) =>
        isFirstPage ? headerDrawH + bodyTopGapFirst : contHeaderH + bodyTopGapCont;

      const createBlankRuledPage = (isFirstPage: boolean) => {
        const pc = document.createElement('canvas');
        pc.width = pageCanvasW;
        pc.height = pageCanvasH;
        const ctx = pc.getContext('2d');
        if (!ctx) return { pc, ctx: null, bodyStartY: getBodyStartY(isFirstPage) };

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, pc.width, pc.height);

        const topChromeH = isFirstPage ? headerDrawH : contHeaderH;
        const bodyStartY = getBodyStartY(isFirstPage);

        // Subtle horizontal ruled lines ONLY inside the body area (below the header and above the footer)
        const lineStep = Math.round(LINE_HEIGHT_PX * scale);
        ctx.fillStyle = '#edf1f6';
        for (let yLine = bodyStartY + lineStep - scale; yLine < footerTopCanvasY; yLine += lineStep) {
          ctx.fillRect(0, yLine, pc.width, scale);
        }

        // Vertical double red notebook margin strictly below top header and above footer
        ctx.fillStyle = 'rgba(190, 18, 60, 0.58)';
        ctx.fillRect(marginX, topChromeH, Math.round(1.5 * scale), footerTopCanvasY - topChromeH);
        ctx.fillStyle = 'rgba(244, 63, 94, 0.4)';
        ctx.fillRect(
          marginX + Math.round(3 * scale),
          topChromeH,
          Math.round(1 * scale),
          footerTopCanvasY - topChromeH
        );

        // Page 1 shows the full red title ribbon; continuation pages use a clean slim top bar
        // so the big red header NEVER crowds or covers text on subsequent pages!
        if (isFirstPage) {
          ctx.drawImage(headerCanvas, 0, 0, pc.width, headerDrawH);
        } else {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, pc.width, contHeaderH);
          ctx.fillStyle = '#f1f5f9';
          ctx.fillRect(0, contHeaderH - scale, pc.width, scale);
          ctx.fillStyle = '#be123c';
          ctx.fillRect(0, 0, pc.width, Math.round(3 * scale));
          // Subtle punch-hole circles matching page 1
          const holeR = Math.round(3.5 * scale);
          const holeY = Math.round(contHeaderH * 0.56);
          for (const hx of [72, 92, 112]) {
            ctx.beginPath();
            ctx.arc(Math.round(hx * scale), holeY, holeR, 0, Math.PI * 2);
            ctx.fillStyle = '#f3f1ed';
            ctx.fill();
            ctx.strokeStyle = '#d6d3cd';
            ctx.lineWidth = scale * 0.7;
            ctx.stroke();
          }
        }

        return { pc, ctx, bodyStartY };
      };

      const pagesCanvases: HTMLCanvasElement[] = [];

      const finalizePage = (pc: HTMLCanvasElement, ctx: CanvasRenderingContext2D, isFirstPage: boolean) => {
        // Draw crisp footer strictly at the bottom without ever overlapping text above maxCursorY
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, footerTopCanvasY, pc.width, footerDrawH);
        ctx.fillStyle = '#f1f5f9';
        ctx.fillRect(0, footerTopCanvasY, pc.width, scale);
        ctx.drawImage(footerCanvas, 0, footerTopCanvasY, pc.width, footerDrawH);
        // Re-stroke top margin border edge on page 1 cleanly (zero overlap with bodyStartY)
        if (isFirstPage) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, headerDrawH, pc.width, Math.round(4 * scale));
        }
        pagesCanvases.push(pc);
      };

      const captureElementCanvas = async (el: HTMLElement) => {
        const h = Math.max(1, el.offsetHeight);
        const elScale = Math.min(scale, Math.max(1, 14000 / h));
        const canvas = await domToCanvas(el, {
          scale: elScale,
          backgroundColor: null,
        });
        const relW = Math.min(1, Math.max(0.1, el.offsetWidth / bodyCssWidth));
        const drawW = Math.round(bodyContentW * relW);
        const drawH = Math.round((canvas.height / Math.max(1, canvas.width)) * drawW);
        return { canvas, drawW, drawH };
      };

      let pageIndex = 0;
      let { pc, ctx, bodyStartY } = createBlankRuledPage(true);
      let cursorY = bodyStartY;

      const startNewPage = () => {
        if (ctx) {
          finalizePage(pc, ctx, pageIndex === 0);
        }
        pageIndex += 1;
        ({ pc, ctx, bodyStartY } = createBlankRuledPage(false));
        cursorY = bodyStartY;
      };

      const drawCanvasWithSlicing = (
        canvas: HTMLCanvasElement,
        drawW: number,
        drawH: number,
        gapAfterPx: number
      ) => {
        if (!ctx || canvas.width === 0 || canvas.height === 0 || drawH <= 0) return;
        const fullContAvail = maxCursorY - getBodyStartY(false);

        if (drawH <= maxCursorY - cursorY) {
          ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, bodyPadLeft, cursorY, drawW, drawH);
          cursorY += drawH + gapAfterPx;
          return;
        }

        if (drawH <= fullContAvail) {
          if (cursorY > bodyStartY + Math.round(4 * scale)) {
            startNewPage();
          }
          if (!ctx) return;
          ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, bodyPadLeft, cursorY, drawW, drawH);
          cursorY += drawH + gapAfterPx;
          return;
        }

        // Only for a single element taller than an entire A4 page (e.g. huge paragraph)
        const srcPerDest = canvas.height / drawH;
        let drawn = 0;
        while (drawn < drawH) {
          if (!ctx) break;
          if (maxCursorY - cursorY < Math.round(LINE_HEIGHT_PX * 2.5 * scale)) {
            startNewPage();
            if (!ctx) break;
          }
          const stepDest = Math.min(maxCursorY - cursorY, drawH - drawn);
          const srcY = Math.round(drawn * srcPerDest);
          const srcH = Math.max(1, Math.min(canvas.height - srcY, Math.round(stepDest * srcPerDest)));
          ctx.drawImage(canvas, 0, srcY, canvas.width, srcH, bodyPadLeft, cursorY, drawW, stepDest);
          drawn += stepDest;
          cursorY += stepDest;
          if (drawn < drawH) {
            startNewPage();
          }
        }
        cursorY += gapAfterPx;
      };

      const blocks = Array.from(
        bodyRef.current.querySelectorAll<HTMLElement>('[data-cahier-block="true"]')
      );

      for (const blockEl of blocks) {
        if (!ctx) break;
        const estBlockH = Math.round(blockEl.offsetHeight * scale);
        const availH = maxCursorY - cursorY;
        const fullPageH = maxCursorY - bodyStartY;
        const usedRatio = (cursorY - bodyStartY) / Math.max(1, fullPageH);
        const rows = Array.from(
          blockEl.querySelectorAll<HTMLElement>('[data-cahier-row="true"]')
        );

        // Fast path: whole section fits on current page cleanly
        if (estBlockH <= availH - Math.round(4 * scale) && blockEl.offsetHeight <= 4500) {
          const { canvas, drawW, drawH } = await captureElementCanvas(blockEl);
          if (drawH <= maxCursorY - cursorY) {
            ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, bodyPadLeft, cursorY, drawW, drawH);
            cursorY += drawH + Math.round(4 * scale);
            continue;
          }
        }

        // If the section is small enough for a fresh page AND current page is mostly full, start fresh
        const fullContAvail = maxCursorY - getBodyStartY(false);
        if (
          rows.length === 0 ||
          (estBlockH <= fullContAvail * 0.72 && usedRatio >= 0.58 && blockEl.offsetHeight <= 4500)
        ) {
          const { canvas, drawW, drawH } = await captureElementCanvas(blockEl);
          drawCanvasWithSlicing(canvas, drawW, drawH, Math.round(4 * scale));
          continue;
        }

        // Row-by-row pagination: zero lines cut in half, zero blank half-pages, zero header overlap!
        for (const rowEl of rows) {
          if (!ctx) break;
          const isHeading = rowEl.dataset.cahierHeading === 'true';
          const isFigure = rowEl.dataset.cahierFigure === 'true';
          const { canvas, drawW, drawH } = await captureElementCanvas(rowEl);
          if (canvas.width === 0 || canvas.height === 0 || drawH <= 0) continue;

          // Prevent orphaned headings sitting alone at the very bottom of a page
          const minNeeded = isHeading ? drawH + Math.round(LINE_HEIGHT_PX * 2.2 * scale) : drawH;
          if (minNeeded > maxCursorY - cursorY && cursorY > bodyStartY + Math.round(6 * scale)) {
            startNewPage();
            if (!ctx) break;
          }

          const gapAfter = isFigure ? Math.round(8 * scale) : isHeading ? Math.round(2 * scale) : 0;
          drawCanvasWithSlicing(canvas, drawW, drawH, gapAfter);
        }
        cursorY += Math.round(4 * scale);
      }

      if (ctx) {
        finalizePage(pc, ctx, pageIndex === 0);
      }

      const totalPages = pagesCanvases.length;
      const latinHeader = (cahierData.lessonTitle || 'Mon Cahier')
        .replace(/[^\x20-\xFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 62);

      for (let i = 0; i < totalPages; i++) {
        const imgData = pagesCanvases[i].toDataURL('image/jpeg', 0.92);
        if (i > 0) pdf.addPage();
        pdf.addImage(imgData, 'JPEG', 0, 0, pageWidthMm, pageHeightMm, undefined, 'FAST');
        // Subtle header title on continuation pages (text layer, zero overlap)
        if (i > 0 && latinHeader) {
          pdf.setFontSize(7.5);
          pdf.setTextColor(148, 163, 184);
          pdf.text(latinHeader, pageWidthMm - 10, 5.2, { align: 'right' });
        }
        // Subtle page counter at bottom right
        pdf.setFontSize(7.5);
        pdf.setTextColor(148, 163, 184);
        pdf.text(`${i + 1} / ${totalPages}`, pageWidthMm - 9, pageHeightMm - 4, { align: 'right' });
      }

      const safeTitle = (cahierData.lessonTitle || 'Mon_Cahier')
        .replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_')
        .slice(0, 48);
      pdf.save(`Mon_Cahier_${safeTitle}.pdf`);
    } catch (err) {
      setExportError(
        err instanceof Error
          ? err.message
          : 'Impossible de générer le PDF. Utilisez le bouton Imprimer.'
      );
    } finally {
      sheetEl.classList.remove('cahier-force-light');
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4 animate-settle">
      <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
          <span className="text-red-600 dark:text-red-400 font-semibold">🔴 Titres</span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="text-green-700 dark:text-green-400 font-semibold">🟢 Sous-titres</span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="text-blue-700 dark:text-blue-400">🔵 Normal</span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="text-slate-900 dark:text-slate-100 font-semibold">⚫ Important</span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="text-purple-700 dark:text-purple-400 font-semibold">🟣 Termes clés</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setLargeText((v) => !v)}
            aria-pressed={largeText}
            title="Agrandir le texte de lecture"
            className={`min-h-[38px] inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 ${
              largeText
                ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-700'
                : 'text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05]'
            }`}
          >
            <Type className="w-3.5 h-3.5" />
            {largeText ? 'A+' : 'A'}
          </button>

          <button
            type="button"
            onClick={() => setShowAudit((v) => !v)}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0"
          >
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            3 Révisions
            {showAudit ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          {onUpdateCahierData && (
            <>
              <button
                type="button"
                onClick={() => handleFetchSmartFigures()}
                disabled={fetchingSmartFigures || fetchingSectionIdx !== null}
                title="جلب صور وخطاطات طبية مجانية أوتوماتيكياً للفقرات اللي كتحتاج توضيح بصري"
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/45 hover:bg-rose-100 dark:hover:bg-rose-950/70 border border-rose-200/90 dark:border-rose-800/60 disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap shrink-0 font-arabic"
              >
                {fetchingSmartFigures ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-700 dark:text-rose-300" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 text-rose-700 dark:text-rose-300" />
                )}
                <span>{fetchingSmartFigures ? 'جاري البحث...' : 'صور ذكية'}</span>
              </button>

              <button
                type="button"
                onClick={() => sourceDocInputRef.current?.click()}
                disabled={extractingFigures}
                title="استخراج الصور والخطاطات أوتوماتيكياً من ملف PDF أو PPTX ديال هاد الدرس"
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap shrink-0 font-arabic"
              >
                {extractingFigures ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-600 dark:text-rose-400" />
                ) : (
                  <Images className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                )}
                <span>{extractingFigures ? 'جاري الاستخراج...' : 'صور الملف'}</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => window.print()}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors whitespace-nowrap shrink-0"
          >
            <Printer className="w-3.5 h-3.5" />
            Imprimer
          </button>

          {onOpenMindMap && (
            <button
              type="button"
              onClick={onOpenMindMap}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0"
            >
              <GitBranch className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
              Schéma 🧠
            </button>
          )}

          {onOpenPodcast && (
            <button
              type="button"
              onClick={onOpenPodcast}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0"
            >
              <Headphones className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
              Podcast 🎧
            </button>
          )}

          {onOpenQcm && (
            <button
              type="button"
              onClick={onOpenQcm}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0"
            >
              <CheckSquare className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
              QCM 🎯
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadPdf}
            disabled={exporting}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting ? 'Export...' : 'PDF 📄'}
          </button>
        </div>
      </div>

      {(exportError || figureMessage) && (
        <div
          className={`no-print border text-xs rounded-xl px-4 py-2.5 flex items-center justify-between gap-2 ${
            !exportError && figureMessageTone === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800/70 text-emerald-900 dark:text-emerald-200'
              : 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
          }`}
        >
          <span dir="auto" className="font-arabic">{exportError || figureMessage}</span>
          <button
            type="button"
            onClick={() => {
              setExportError(null);
              setFigureMessage(null);
            }}
            className="p-0.5 opacity-70 hover:opacity-100"
            aria-label="Fermer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {onUpdateCahierData && (
        <>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            onChange={handleImageFilePicked}
            className="hidden"
          />
          <input
            ref={sourceDocInputRef}
            type="file"
            accept=".pdf,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation"
            onChange={handleSourceDocPicked}
            className="hidden"
          />
        </>
      )}

      {showAudit && cahierData.reviewAudit && (
        <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-4 animate-settle">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-stone-100 dark:border-white/[0.06]">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-rose-700 dark:text-rose-400" />
              Rapport de vérification en 3 passes
            </h3>
            <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {fileName && <span>{fileName} · </span>}
              {sourceStats && (
                <span>
                  {sourceStats.pagesOrSlides} pages/slides ·{' '}
                  {cahierData.reviewAudit.addedMissingItemsCount} ajouts
                </span>
              )}
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-stone-100 dark:divide-white/[0.06] text-xs text-slate-700 dark:text-slate-300">
            <div className="py-2 md:py-0 md:pr-4">
              <div className="font-semibold text-slate-900 dark:text-slate-100 mb-1">
                1. Complétude ligne par ligne
              </div>
              <p className="leading-relaxed">{cahierData.reviewAudit.pass1Completeness}</p>
            </div>
            <div className="py-2 md:py-0 md:px-4">
              <div className="font-semibold text-slate-900 dark:text-slate-100 mb-1">
                2. Français &amp; Couleurs
              </div>
              <p className="leading-relaxed">{cahierData.reviewAudit.pass2FrenchAndColors}</p>
            </div>
            <div className="py-2 md:py-0 md:pl-4">
              <div className="font-semibold text-slate-900 dark:text-slate-100 mb-1">
                3. Darija &amp; Chiffres 1 2 3
              </div>
              <p className="leading-relaxed">{cahierData.reviewAudit.pass3DarijaAndNumerals}</p>
            </div>
          </div>
        </div>
      )}

      <div className="overflow-x-auto pb-4">
        <div
          ref={sheetRef}
          className={`cahier-paper ${largeText ? 'cahier-large-text' : ''}`}
        >
          <div className="cahier-margin-double" aria-hidden="true" />

          <div ref={headerRef}>
            <div className="cahier-top-bar" aria-hidden="true">
              <div className="flex items-center gap-2 pl-6 sm:pl-12">
                <span className="cahier-punch-hole" />
                <span className="cahier-punch-hole" />
                <span className="cahier-punch-hole" />
              </div>
              <span className="text-[9px] font-medium tracking-[0.18em] uppercase text-slate-400">
                ✨ Mon Cahier · Fiche Bilingue ✨
              </span>
              <div className="flex items-center gap-2">
                <span className="cahier-punch-hole" />
                <span className="cahier-punch-hole" />
                <span className="cahier-punch-hole" />
              </div>
            </div>

            <div className="cahier-ribbon cover-pattern">
              <span className="truncate">
                ✨ {cahierData.subject} — {cahierData.lessonTitle} ✨
              </span>
            </div>
          </div>

          <div ref={bodyRef} className="cahier-body">
            <div data-cahier-block="true" className="cahier-legend-line">
              <span className="mr-1">✨</span>
              <span className="ink-red">● ROUGE = Titres</span>{' '}
              <span className="ink-green">● VERT = Sous-titres</span>{' '}
              <span className="ink-blue">● BLEU = Normal</span>{' '}
              <span className="ink-black">● NOIR = Important</span>{' '}
              <span className="ink-purple">● VIOLET = Termes clés</span>
              <span className="ml-1">✨</span>
            </div>

            {cahierData.sections.map((section, idx) => {
              const sectionNumber =
                section.kind === 'section'
                  ? cahierData.sections
                      .slice(0, idx + 1)
                      .filter((s) => s.kind === 'section').length
                  : null;
              const icon =
                section.emoji ||
                (section.kind === 'introduction'
                  ? '💡'
                  : section.kind === 'conclusion'
                  ? '✅'
                  : '📌');

              const frenchBlocksToRender = splitInlineNumberedFrenchBlocks(section.frenchBlocks || []);

              const darijaLinesToRender = splitInlineNumberedDarijaLines(
                section.darijaLines && section.darijaLines.length > 0
                  ? section.darijaLines
                  : (section.darijaParagraphs || []).map((p) => ({
                      text: p,
                      color: p.startsWith('مثال') ? ('purple' as const) : ('blue' as const),
                    }))
              );

              return (
                <div key={section.id || idx} data-cahier-block="true">
                  <div
                    data-cahier-row="true"
                    data-cahier-heading="true"
                    className="flex items-start justify-between gap-2 group/sec"
                  >
                    <p className="cahier-line-text ink-red pl-3 flex-1">
                      {icon}{' '}
                      {section.kind === 'introduction'
                        ? section.frenchTitle || 'Introduction'
                        : section.kind === 'conclusion'
                        ? section.frenchTitle || 'Conclusion'
                        : `${sectionNumber}. ${section.frenchTitle}`}{' '}
                      ✨
                    </p>
                    {onUpdateCahierData && (section.figures?.length || 0) < 3 && (
                      <div className="no-print shrink-0 inline-flex items-center gap-1 mt-0.5 opacity-85 sm:opacity-45 sm:group-hover/sec:opacity-100 focus-within:opacity-100 transition-opacity">
                        <button
                          type="button"
                          onClick={() => handleFetchSmartFigures(idx)}
                          disabled={fetchingSmartFigures || fetchingSectionIdx !== null}
                          title="جلب صورة توضيحية مجانية أوتوماتيكياً لهاذ الفقرة"
                          aria-label="جلب صورة ذكية لهاذ الفقرة"
                          className="inline-flex items-center justify-center w-6 h-[22px] text-rose-700 dark:text-rose-300 bg-rose-50/90 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/70 border border-rose-200/80 dark:border-rose-800/50 disabled:opacity-50 rounded-md transition-colors"
                        >
                          {fetchingSectionIdx === idx ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Sparkles className="w-3 h-3" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTriggerAddFigure(idx)}
                          title="إضافة صورة من الجهاز وسط هاد الفقرة"
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium font-arabic text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-300 bg-stone-100/80 dark:bg-white/[0.06] hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-stone-200/80 dark:border-white/[0.08] rounded-md transition-colors"
                        >
                          <ImagePlus className="w-3 h-3" />
                          <span>+ صورة</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {frenchBlocksToRender.map((block, bIdx) => (
                    <p key={bIdx} data-cahier-row="true" className="cahier-line-text">
                      {block.runs.map((run, rIdx) => (
                        <span key={rIdx} className={INK_CLASS[run.color] || 'ink-blue'}>
                          {run.text}
                        </span>
                      ))}
                    </p>
                  ))}

                  {(() => {
                    const sectionFigures = section.figures || [];
                    const hasFigures = sectionFigures.length > 0;
                    const hasDarija = Boolean(section.darijaTitle) || darijaLinesToRender.length > 0;

                    const renderFigureCard = (fig: SectionFigure, stacked: boolean) => (
                      <figure
                        key={fig.id}
                        className="group/fig relative bg-white dark:bg-white rounded-lg border border-stone-200/95 dark:border-white/20 shadow-[0_1px_4px_rgba(15,23,42,0.08)] overflow-hidden break-inside-avoid"
                      >
                        <button
                          type="button"
                          onClick={() => setZoomedFigure(fig)}
                          title="تكبير الصورة"
                          className="block w-full bg-white p-1 cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-inset focus:ring-rose-500"
                        >
                          <img
                            src={fig.dataUrl}
                            alt={fig.caption || section.frenchTitle}
                            referrerPolicy="no-referrer"
                            className={`cahier-figure-img block w-full h-auto object-contain mx-auto rounded-sm ${
                              stacked
                                ? 'max-h-[96px] sm:max-h-[122px]'
                                : 'max-h-[132px] sm:max-h-[168px]'
                            }`}
                          />
                        </button>
                        <div className="no-print absolute top-1 right-1 inline-flex items-center gap-0.5 opacity-90 sm:opacity-0 sm:group-hover/fig:opacity-100 focus-within:opacity-100 transition-opacity">
                          <button
                            type="button"
                            onClick={() => setZoomedFigure(fig)}
                            className="w-5 h-5 inline-flex items-center justify-center rounded-md bg-slate-900/70 hover:bg-slate-900 text-white backdrop-blur-xs transition-colors cursor-pointer"
                            aria-label="Agrandir le schéma"
                            title="تكبير"
                          >
                            <Maximize2 className="w-2.5 h-2.5" strokeWidth={2.2} />
                          </button>
                          {onUpdateCahierData && (
                            <button
                              type="button"
                              onClick={() => handleRemoveFigure(idx, fig.id)}
                              className="w-5 h-5 inline-flex items-center justify-center rounded-md bg-slate-900/70 hover:bg-rose-700 text-white backdrop-blur-xs transition-colors cursor-pointer"
                              aria-label="Retirer cette image"
                              title="حذف الصورة"
                            >
                              <Trash2 className="w-2.5 h-2.5" strokeWidth={2.2} />
                            </button>
                          )}
                        </div>
                        {(fig.caption || fig.sourcePage) && (
                          <figcaption className="px-1.5 py-0.5 bg-stone-50 border-t border-stone-100 text-[9px] sm:text-[9.5px] leading-tight text-slate-600 truncate font-sans text-left">
                            {fig.caption || section.frenchTitle}
                            {fig.sourcePage
                              ? ` (${fig.source === 'pdf' ? 'p.' : 's.'}${fig.sourcePage})`
                              : ''}
                          </figcaption>
                        )}
                      </figure>
                    );

                    if (hasFigures && hasDarija) {
                      return (
                        <div
                          data-cahier-row="true"
                          data-cahier-figure="true"
                          className="mt-1 flow-root"
                        >
                          <aside
                            aria-label="Schémas du cours"
                            className={`cahier-figure-aside float-left mr-2.5 sm:mr-3.5 mb-1 mt-0.5 space-y-1.5 ${
                              sectionFigures.length >= 2
                                ? 'w-[37%] min-w-[104px] max-w-[144px] sm:w-[32%] sm:max-w-[215px]'
                                : 'w-[40%] min-w-[110px] max-w-[156px] sm:w-[35%] sm:max-w-[235px]'
                            }`}
                          >
                            {sectionFigures.map((fig) =>
                              renderFigureCard(fig, sectionFigures.length >= 2)
                            )}
                          </aside>

                          {section.darijaTitle && (
                            <p className="cahier-darija-text darija-red">
                              🔹 {section.darijaTitle}
                            </p>
                          )}
                          {darijaLinesToRender.map((line, lIdx) => (
                            <p key={lIdx} className="cahier-darija-text">
                              {getDarijaDisplayRuns(line).map((run, rIdx) => (
                                <span
                                  key={rIdx}
                                  className={DARIJA_CLASS[run.color] || 'darija-blue'}
                                >
                                  {run.text}
                                </span>
                              ))}
                            </p>
                          ))}
                        </div>
                      );
                    }

                    return (
                      <>
                        {hasFigures && (
                          <div
                            data-cahier-row="true"
                            data-cahier-figure="true"
                            className={`my-2 grid gap-2 ${
                              sectionFigures.length === 1
                                ? 'grid-cols-1 max-w-[280px]'
                                : 'grid-cols-2 max-w-[460px]'
                            }`}
                          >
                            {sectionFigures.map((fig) => renderFigureCard(fig, false))}
                          </div>
                        )}

                        {hasDarija && (
                          <div className="mt-1">
                            {section.darijaTitle && (
                              <p
                                data-cahier-row="true"
                                data-cahier-heading="true"
                                className="cahier-darija-text darija-red"
                              >
                                🔹 {section.darijaTitle}
                              </p>
                            )}
                            {darijaLinesToRender.map((line, lIdx) => (
                              <p key={lIdx} data-cahier-row="true" className="cahier-darija-text">
                                {getDarijaDisplayRuns(line).map((run, rIdx) => (
                                  <span
                                    key={rIdx}
                                    className={DARIJA_CLASS[run.color] || 'darija-blue'}
                                  >
                                    {run.text}
                                  </span>
                                ))}
                              </p>
                            ))}
                          </div>
                        )}
                      </>
                    );
                  })()}

                  <div data-cahier-row="true" className="cahier-divider" aria-hidden="true">
                    ✦ 💡 ✦
                  </div>
                </div>
              );
            })}
          </div>

          <div ref={footerRef} className="cahier-footer-motto">
            ✨ Bon courage ✦{' '}
            {cahierData.footerMotto || 'Comprendre + Pratiquer + Maîtriser = Réussite'} ✦ 💪
          </div>
        </div>
      </div>

      {onOpenQcm && (
        <div className="no-print max-w-[794px] mx-auto bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-0.5">
            <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display">
              🎯 Cours terminé ? Testez-vous en QCM à deux !
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Générez des questions ciblées (4 choix, correction bilingue) sur ce cours.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenQcm}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors whitespace-nowrap"
          >
            Lancer un QCM
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {zoomedFigure && (
        <div
          className="no-print fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setZoomedFigure(null)}
          role="dialog"
          aria-modal="true"
          aria-label={zoomedFigure.caption || 'Schéma agrandi'}
        >
          <div
            className="relative max-w-4xl w-full bg-white rounded-2xl shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-stone-50 border-b border-stone-200">
              <p className="text-xs sm:text-sm font-medium text-slate-800 truncate">
                🖼️ {zoomedFigure.caption}
                {zoomedFigure.sourcePage
                  ? ` (${zoomedFigure.source === 'pdf' ? 'Page ' : 'Slide '}${zoomedFigure.sourcePage})`
                  : zoomedFigure.source === 'web'
                  ? ' (Wikimedia Commons)'
                  : ''}
              </p>
              <button
                type="button"
                onClick={() => setZoomedFigure(null)}
                className="p-1.5 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-stone-200 transition-colors"
                aria-label="Fermer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 sm:p-5 bg-white flex items-center justify-center max-h-[80vh] overflow-auto">
              <img
                src={zoomedFigure.dataUrl}
                alt={zoomedFigure.caption}
                referrerPolicy="no-referrer"
                className="max-w-full max-h-[72vh] object-contain rounded-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
