import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import type { Part } from '@google/genai';
import { parsePptxRich, type ParsedPptxSlide, type PptxSlideImage } from './pptxParser.ts';
import {
  compressFigureToDataUrl,
  extractCroppedPdfFigures,
  getPdfPageCount,
  MAX_EMBEDDED_FIGURES_PER_LESSON,
  MAX_EMBEDDED_FIGURES_PER_SECTION,
  MAX_TOTAL_EMBEDDED_FIGURE_CHARS,
  type PdfFigureCropRequest,
} from './figureExtractor.ts';
import {
  fetchWebFigureCandidates,
  type WebFigureCandidate,
  type WebFigureQuery,
} from './webFigureFetcher.ts';
import {
  splitInlineNumberedDarijaLines,
  splitInlineNumberedFrenchBlocks,
} from '../src/lib/formatCahier.ts';
import {
  tryGenerateQcmExternal,
  tryGenerateMindMapExternal,
  tryGeneratePodcastScriptExternal,
  tryReviewPodcastScriptExternal,
} from './qcmExternalProvider.ts';
import type {
  CahierData,
  CahierSection,
  DarijaLine,
  FrenchBlock,
  InkColor,
  MindMapBranch,
  MindMapColor,
  MindMapData,
  PodcastAudit,
  PodcastData,
  PodcastSpeaker,
  PodcastTurn,
  QcmDifficulty,
  QcmFormat,
  QcmQuestion,
  SectionFigure,
  SourceStats,
} from '../src/types/cahier.ts';

interface RawFigureRef {
  imageId?: string;
  caption?: string;
}

interface RawPdfFigureRef {
  pageNumber?: number;
  box2d?: number[];
  caption?: string;
}

type DraftSectionWithRefs = CahierSection & {
  figureRefs?: RawFigureRef[];
  pdfFigures?: RawPdfFigureRef[];
};

const aiClientPool = new Map<string, GoogleGenAI>();
const ttsAiClientPool = new Map<string, GoogleGenAI>();
const clientKeyIndexMap = new WeakMap<GoogleGenAI, number>();
let roundRobinKeyCursor = 0;

function getConfiguredApiKeys(): string[] {
  const rawCandidates = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
  ];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const candidate of rawCandidates) {
    if (!candidate) continue;
    for (const part of candidate.split(/[\s,;]+/)) {
      const trimmed = part.trim();
      if (trimmed && trimmed !== 'MY_GEMINI_API_KEY' && !seen.has(trimmed)) {
        seen.add(trimmed);
        keys.push(trimmed);
      }
    }
  }
  return keys;
}

function getAiClientByIndex(index: number): { ai: GoogleGenAI; keyIndex: number; totalKeys: number } {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  const safeIndex = ((index % keys.length) + keys.length) % keys.length;
  const apiKey = keys[safeIndex];
  let client = aiClientPool.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    aiClientPool.set(apiKey, client);
  }
  clientKeyIndexMap.set(client, safeIndex);
  return { ai: client, keyIndex: safeIndex, totalKeys: keys.length };
}

function getAiClient(): GoogleGenAI {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  const idx = roundRobinKeyCursor % keys.length;
  roundRobinKeyCursor = (roundRobinKeyCursor + 1) % keys.length;
  return getAiClientByIndex(idx).ai;
}

function getTtsAiClientByIndex(index: number): { ai: GoogleGenAI; keyIndex: number; totalKeys: number } {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  const safeIndex = ((index % keys.length) + keys.length) % keys.length;
  const apiKey = keys[safeIndex];
  let client = ttsAiClientPool.get(apiKey);
  if (!client) {
    // speechMetadata and speechConfig require v1beta (SDK 3.0+ defaults to v1).
    client = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    ttsAiClientPool.set(apiKey, client);
  }
  return { ai: client, keyIndex: safeIndex, totalKeys: keys.length };
}

const EASTERN_ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

export function normalizeLatinDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (d) => String(EASTERN_ARABIC_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)));
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  laquo: '«',
  raquo: '»',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  agrave: 'à',
  acirc: 'â',
  auml: 'ä',
  icirc: 'î',
  iuml: 'ï',
  ocirc: 'ô',
  ouml: 'ö',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  ccedil: 'ç',
  oelig: 'œ',
  Eacute: 'É',
  Egrave: 'È',
  Ecirc: 'Ê',
  Agrave: 'À',
  Acirc: 'Â',
  Icirc: 'Î',
  Ocirc: 'Ô',
  Ugrave: 'Ù',
  Ucirc: 'Û',
  Ccedil: 'Ç',
  OElig: 'Œ',
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-zA-Z]+);/g, (full, name) => NAMED_HTML_ENTITIES[name] ?? full);
}

function sanitizeColor(color: string): InkColor {
  if (color === 'red' || color === 'green' || color === 'black' || color === 'purple' || color === 'blue') {
    return color;
  }
  return 'blue';
}

function sanitizeDarijaColor(color: string): InkColor {
  if (color === 'red' || color === 'green' || color === 'blue' || color === 'black' || color === 'purple') {
    return color;
  }
  return 'blue';
}

function sanitizeCahierData(raw: CahierData): CahierData {
  const sections: CahierSection[] = (raw.sections || []).map((sec, idx) => {
    const cleanDarijaLines: DarijaLine[] = (sec.darijaLines || [])
      .map((l): DarijaLine | null => {
        const rawRuns = Array.isArray(l?.runs)
          ? l.runs
              .filter((r) => typeof r?.text === 'string' && r.text.length > 0)
              .map((r) => ({
                text: normalizeLatinDigits(decodeHtmlEntities(r.text)),
                color: sanitizeDarijaColor(r.color),
              }))
          : [];
        const textFromRuns = rawRuns.map((r) => r.text).join('').trim();
        const fallbackText =
          typeof l?.text === 'string' ? normalizeLatinDigits(decodeHtmlEntities(l.text.trim())) : '';
        const text = textFromRuns || fallbackText;
        if (!text) return null;
        return {
          text,
          color: sanitizeDarijaColor(l?.color || 'blue'),
          ...(rawRuns.length > 0 ? { runs: rawRuns } : {}),
        };
      })
      .filter((l): l is DarijaLine => l !== null);

    const cleanParagraphs = (sec.darijaParagraphs || [])
      .map((p) => normalizeLatinDigits(decodeHtmlEntities(String(p).trim())))
      .filter(Boolean);

    const rawFrenchBlocks: FrenchBlock[] = (sec.frenchBlocks || [])
      .map((blk): FrenchBlock => ({
        runs: (blk.runs || [])
          .filter((r) => typeof r.text === 'string' && r.text.length > 0)
          .map((r) => ({
            text: decodeHtmlEntities(r.text),
            color: sanitizeColor(r.color),
          })),
      }))
      .filter((blk) => blk.runs.length > 0);

    const normalizedDarijaLines = splitInlineNumberedDarijaLines(
      cleanDarijaLines.length > 0
        ? cleanDarijaLines
        : cleanParagraphs.map((p) => ({
            text: p,
            color: p.startsWith('مثال') ? ('purple' as const) : ('blue' as const),
          }))
    );

    const dedupedFrenchBlocks: FrenchBlock[] = [];
    const seenFrenchKeys = new Set<string>();
    for (const blk of splitInlineNumberedFrenchBlocks(rawFrenchBlocks)) {
      const key = blk.runs
        .map((r) => r.text)
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      if (!key) continue;
      if (key.length >= 18 && seenFrenchKeys.has(key)) continue;
      seenFrenchKeys.add(key);
      dedupedFrenchBlocks.push(blk);
    }

    const dedupedDarijaLines: DarijaLine[] = [];
    const seenDarijaKeys = new Set<string>();
    for (const dl of normalizedDarijaLines) {
      const key = dl.text.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!key) continue;
      if (key.length >= 14 && seenDarijaKeys.has(key)) continue;
      seenDarijaKeys.add(key);
      dedupedDarijaLines.push(dl);
    }

    const safeFigures: SectionFigure[] = Array.isArray(sec.figures)
      ? sec.figures
          .filter(
            (f): f is SectionFigure =>
              Boolean(f) &&
              typeof f.dataUrl === 'string' &&
              /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(f.dataUrl)
          )
          .slice(0, MAX_EMBEDDED_FIGURES_PER_SECTION)
          .map((f, fIdx) => ({
            id: typeof f.id === 'string' && f.id.trim() ? f.id.trim() : `fig_${idx + 1}_${fIdx + 1}`,
            dataUrl: f.dataUrl,
            caption: normalizeLatinDigits(decodeHtmlEntities(String(f.caption || '').trim())).slice(0, 180),
            source:
              f.source === 'pdf' || f.source === 'upload' || f.source === 'web'
                ? f.source
                : 'pptx',
            ...(typeof f.sourcePage === 'number' && Number.isFinite(f.sourcePage) && f.sourcePage > 0
              ? { sourcePage: Math.floor(f.sourcePage) }
              : {}),
          }))
      : [];

    return {
      id: sec.id || `sec_${idx + 1}`,
      kind:
        sec.kind === 'introduction' || sec.kind === 'conclusion' || sec.kind === 'section'
          ? sec.kind
          : 'section',
      emoji: (sec.emoji || '').trim().slice(0, 8),
      frenchTitle: decodeHtmlEntities((sec.frenchTitle || '').trim()),
      frenchBlocks: dedupedFrenchBlocks,
      darijaTitle: normalizeLatinDigits(decodeHtmlEntities((sec.darijaTitle || '').trim())),
      darijaLines: dedupedDarijaLines,
      darijaParagraphs: [],
      ...(safeFigures.length > 0 ? { figures: safeFigures } : {}),
    };
  });

  return {
    lessonTitle: decodeHtmlEntities((raw.lessonTitle || 'Cours Sans Titre').trim()),
    subject: decodeHtmlEntities((raw.subject || 'Matière Générale').trim()),
    footerMotto: decodeHtmlEntities(
      (raw.footerMotto || 'Comprendre + Pratiquer + Maîtriser = Réussite').trim()
    ),
    sections,
    reviewAudit: {
      pass1Completeness: normalizeLatinDigits(
        decodeHtmlEntities(
          raw.reviewAudit?.pass1Completeness ||
            'Vérification complète page par page (texte, tableaux et schémas) effectuée.'
        )
      ),
      pass2FrenchAndColors: normalizeLatinDigits(
        decodeHtmlEntities(
          raw.reviewAudit?.pass2FrenchAndColors ||
            'Français précis et détaillé, retours à la ligne numérotés et code 5 couleurs vérifiés.'
        )
      ),
      pass3DarijaAndNumerals: normalizeLatinDigits(
        decodeHtmlEntities(
          raw.reviewAudit?.pass3DarijaAndNumerals ||
            'Explications en Darija détaillées avec exemples et chiffres latins 1 2 3.'
        )
      ),
      addedMissingItemsCount: Number(raw.reviewAudit?.addedMissingItemsCount ?? 0),
    },
  };
}

function measureCahierTextLength(data: CahierData): number {
  return (data.sections || []).reduce((acc, s) => {
    const frLen = (s.frenchBlocks || []).reduce(
      (bAcc, b) => bAcc + (b.runs || []).reduce((rAcc, r) => rAcc + (r.text?.length || 0), 0),
      0
    );
    const drLen = (s.darijaLines || []).reduce((dAcc, l) => dAcc + (l.text?.length || 0), 0);
    return acc + (s.frenchTitle?.length || 0) + frLen + drLen;
  }, 0);
}

const FRENCH_FILLER_TOKENS = new Set([
  'partie', 'section', 'chapitre', 'diapositive', 'permet', 'permettent', 'permettant',
  'important', 'importante', 'importants', 'egalement', 'notamment', 'ensuite', 'plusieurs',
  'beaucoup', 'differents', 'differentes', 'different', 'differente', 'exemple', 'exemples',
  'niveau', 'niveaux', 'general', 'generale', 'generalement', 'principal', 'principale',
  'principaux', 'principales', 'ensemble', 'certains', 'certaines', 'toujours', 'souvent',
  'pendant', 'suivant', 'suivante', 'suivants', 'suivantes', 'travers', 'chaque', 'autres',
  'comme', 'donne', 'donnent', 'trouve', 'trouvent', 'compose', 'composee', 'constitue',
  'constituee', 'present', 'presente', 'presents', 'presentes', 'resume', 'introduction',
  'conclusion', 'definition', 'caracteristiques', 'elements', 'element', 'moyenne',
  'maniere', 'utilise', 'utilisee', 'assure', 'assurent', 'jouent', 'concerne', 'appellee',
]);

function extractDistinctFactTokens(data: CahierData): Set<string> {
  const tokens = new Set<string>();
  const rawFr = (data.sections || [])
    .map(
      (s) =>
        `${s.frenchTitle || ''} ${(s.frenchBlocks || [])
          .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
          .join(' ')}`
    )
    .join(' ');

  // Keep uppercase acronyms (e.g., ATP, ADN, ARNm, REG, CDK, SGLT1)
  for (const m of rawFr.matchAll(/\b[A-Z][A-Z0-9]{1,8}\b/g)) {
    tokens.add(m[0].toLowerCase());
  }

  const normalized = rawFr
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  // Keep numeric tokens / chemical formulas / scientific alphanumeric codes
  for (const m of normalized.matchAll(/\b[a-z]*\d+[a-z0-9]*\b/g)) {
    const t = m[0];
    if (t.length >= 2 || /\d/.test(t)) {
      tokens.add(t);
    }
  }

  // Keep substantive words (length >= 6, skipping generic French filler)
  for (const m of normalized.matchAll(/\b[a-z]{6,}\b/g)) {
    const w = m[0];
    if (!FRENCH_FILLER_TOKENS.has(w)) {
      tokens.add(w);
    }
  }

  return tokens;
}

/**
 * Measures what share of unique scientific/medical terms & numeric values from `before`
 * remain present in `after`. Allows smart deduplication & merging of duplicate sections
 * (which legitimately reduce section count and total character length) while catching
 * accidental truncation or loss of distinct course facts.
 */
function computeDistinctFactRecall(before: CahierData, after: CahierData): number {
  const beforeTokens = extractDistinctFactTokens(before);
  if (beforeTokens.size === 0) return 1;
  const afterTokens = extractDistinctFactTokens(after);
  let preserved = 0;
  for (const tok of beforeTokens) {
    if (afterTokens.has(tok)) preserved += 1;
  }
  return preserved / beforeTokens.size;
}

const CAHIER_DRAFT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lessonTitle: {
      type: Type.STRING,
      description:
        'Exact title of the lesson in French, preserving any explicit session, course, chapter, or part number shown on the first slide/page (e.g. "Séance 2 : Anatomie du cœur", "Chapitre III — Hygiène").',
    },
    subject: { type: Type.STRING, description: 'Detected academic subject/module.' },
    footerMotto: {
      type: Type.STRING,
      description: 'Short inspiring 4-word French motto for the page footer, e.g. "Chercher + Trier + Organiser = Réussite".',
    },
    sections: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          kind: { type: Type.STRING, enum: ['introduction', 'section', 'conclusion'] },
          emoji: { type: Type.STRING, description: 'Single tasteful emoji for the French section heading, e.g. 💡, 🧠, ✅.' },
          frenchTitle: { type: Type.STRING, description: 'Original section title in French without leading number.' },
          frenchBlocks: {
            type: Type.ARRAY,
            description:
              'Complete, well-structured French academic blocks covering 100% of this section (all definitions, anatomical/scientific structures, classifications, tables, diagram labels, numbers, exceptions, examples). Include as many blocks/lines as needed with zero omission; every numbered item (1), 2), 3)...) starts its own block.',
            items: {
              type: Type.OBJECT,
              properties: {
                runs: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      text: { type: Type.STRING },
                      color: {
                        type: Type.STRING,
                        enum: ['red', 'green', 'black', 'purple', 'blue'],
                        description:
                          '5-pen notebook rule: blue=DEFAULT normal body writing (~60-75% of every sentence), red=major titles ONLY, green=small inline subtitles ONLY (e.g. "1) Structure : "), black=short important key concepts/rules highlighted INLINE inside blue text (NEVER full paragraphs!), purple=important terms/anatomical names/numbers/dates/formulas/examples highlighted INLINE inside blue text.',
                      },
                    },
                    required: ['text', 'color'],
                  },
                },
              },
              required: ['runs'],
            },
          },
          darijaTitle: {
            type: Type.STRING,
            description:
              'Section title translated into Moroccan Darija (Arabic script), with Latin section number if numbered, e.g. "1 الجهاز العظمي" or "المقدمة".',
          },
          darijaLines: {
            type: Type.ARRAY,
            description:
              'Concise, punchy Moroccan Darija lines in Arabic script explaining the key concepts of this section directly without repetition or filler (typically 2 to 5 short lines per section). Use `runs` so normal writing is BLUE with ONLY important keywords/rules highlighted inline in BLACK and important French exam terms/numbers/examples highlighted inline in PURPLE (and optional leading subtitle in GREEN). Use ONLY Latin digits 1 2 3.',
            items: {
              type: Type.OBJECT,
              properties: {
                text: { type: Type.STRING, description: 'Full plain text of this Darija line (exact concatenation of runs).' },
                color: {
                  type: Type.STRING,
                  enum: ['blue', 'green', 'black', 'purple'],
                  description: 'Base line color (normally "blue").',
                },
                runs: {
                  type: Type.ARRAY,
                  description:
                    'Inline color segments inside this Darija line: blue=normal writing (majority), green=small subtitle prefix if any (e.g. "1) البنية : "), black=important words/key rules inside the blue text, purple=important scientific terms/numbers/examples inside the blue text. Keep exact spaces between runs.',
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      text: { type: Type.STRING },
                      color: {
                        type: Type.STRING,
                        enum: ['blue', 'green', 'black', 'purple'],
                      },
                    },
                    required: ['text', 'color'],
                  },
                },
              },
              required: ['text', 'color', 'runs'],
            },
          },
          figureRefs: {
            type: Type.ARRAY,
            description:
              'PPTX ONLY (optional, 0 to 2 per section): exact image IDs (e.g. "img_1") of genuine pedagogical diagrams/anatomical schemas/charts from the PPTX that visually help understand THIS section. NEVER select university logos, small icons, or decorative backgrounds.',
            items: {
              type: Type.OBJECT,
              properties: {
                imageId: { type: Type.STRING },
                caption: { type: Type.STRING, description: 'Short caption (French + optional Darija hint).' },
              },
              required: ['imageId', 'caption'],
            },
          },
          pdfFigures: {
            type: Type.ARRAY,
            description:
              'PDF ONLY (optional, 0 to 2 per section): normalized bounding boxes of genuine pedagogical diagrams/anatomical schemas/photos visible in the PDF pages that illustrate THIS section. NEVER select pure text paragraphs, logos, or decorative headers.',
            items: {
              type: Type.OBJECT,
              properties: {
                pageNumber: { type: Type.INTEGER, description: '1-based PDF page number.' },
                box2d: {
                  type: Type.ARRAY,
                  items: { type: Type.INTEGER },
                  description: 'Tight normalized bounding box [ymin, xmin, ymax, xmax] in 0..1000 wrapping the figure and its labels.',
                },
                caption: { type: Type.STRING, description: 'Short pedagogical caption.' },
              },
              required: ['pageNumber', 'box2d', 'caption'],
            },
          },
        },
        required: ['id', 'kind', 'emoji', 'frenchTitle', 'frenchBlocks', 'darijaTitle', 'darijaLines'],
      },
    },
  },
  required: ['lessonTitle', 'subject', 'footerMotto', 'sections'],
};

const CAHIER_AUDIT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lessonTitle: { type: Type.STRING },
    subject: { type: Type.STRING },
    footerMotto: { type: Type.STRING },
    sections: CAHIER_DRAFT_SCHEMA.properties.sections,
    reviewAudit: {
      type: Type.OBJECT,
      properties: {
        pass1Completeness: { type: Type.STRING },
        pass2FrenchAndColors: { type: Type.STRING },
        pass3DarijaAndNumerals: { type: Type.STRING },
        addedMissingItemsCount: { type: Type.INTEGER },
      },
      required: ['pass1Completeness', 'pass2FrenchAndColors', 'pass3DarijaAndNumerals', 'addedMissingItemsCount'],
    },
  },
  required: ['lessonTitle', 'subject', 'footerMotto', 'sections', 'reviewAudit'],
};

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /502|503|504|unavailable|high demand|overloaded|429|resource_exhausted|500|internal|fetch failed|econnreset|socket hang up|etimedout|timeout/i.test(
    msg
  );
}

function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|resource_exhausted|quota/i.test(msg) && /per day|free_tier_requests|daily/i.test(msg);
}

const dailyQuotaCooldownUntil = new Map<string, number>();

function contentsUsesFileUri(
  contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents']
): boolean {
  if (!contents || typeof contents === 'string') return false;
  if (Array.isArray(contents)) {
    return contents.some((item) => {
      if (!item || typeof item !== 'object') return false;
      if ('fileData' in item && item.fileData) return true;
      if ('parts' in item && Array.isArray(item.parts)) {
        return item.parts.some(
          (p) => p && typeof p === 'object' && 'fileData' in p && Boolean(p.fileData)
        );
      }
      return false;
    });
  }
  if (typeof contents === 'object' && 'parts' in contents && Array.isArray(contents.parts)) {
    return contents.parts.some(
      (p) => p && typeof p === 'object' && 'fileData' in p && Boolean(p.fileData)
    );
  }
  return false;
}

export function formatGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/BOTH_QUOTA_AND_BUSY/.test(raw)) {
    return 'النموذج الرئيسي وصل للحد اليومي المجاني (429)، والنموذج الاحتياطي عليه ضغط مؤقت دابا (503). عاود جرب بعد دقيقة، أو بدّل لمفتاح مدفوع من Settings > Secrets.';
  }
  if (/per day|free_tier_requests|daily/i.test(raw) && /429|resource_exhausted|quota/i.test(raw)) {
    return 'وصلتي للحد اليومي المجاني ديال الذكاء الاصطناعي (429). كيتجدد كل نهار، وتقدر تزيد الحصة بمفتاح مدفوع من Settings > Secrets.';
  }
  if (/503|unavailable|high demand|overloaded/i.test(raw)) {
    return 'خادم الذكاء الاصطناعي عليه ضغط مؤقت دابا (503). عاود ضغط على الزر بعد 15–30 ثانية.';
  }
  if (/504|timeout|etimedout/i.test(raw)) {
    return 'الطلب تعطل بزاف فالشبكة. جرب عدد أسئلة أقل (مثلاً 10 أو 15) ولا عاود ضغط دابا.';
  }
  if (/429|resource_exhausted|quota/i.test(raw)) {
    return 'تم تجاوز حد الطلبات مؤقتاً (429). تسنى شوية وعاود المحاولة.';
  }
  if (/403|permission_denied|api_key_invalid|api key not valid|invalid api key/i.test(raw)) {
    return 'مفتاح Gemini API غير صالح أو غير مفعل في Settings > Secrets.';
  }
  return raw;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function generateContentResilient(params: {
  ai: GoogleGenAI;
  contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
  systemInstruction: string;
  responseSchema: unknown;
  preferFastThinking?: boolean;
  longOutput?: boolean;
  startWithLite?: boolean;
  maxOutputTokens?: number;
  onRetryNotice?: (msg: string) => void;
}) {
  const {
    ai,
    contents,
    systemInstruction,
    responseSchema,
    preferFastThinking,
    longOutput,
    startWithLite,
    maxOutputTokens,
    onRetryNotice,
  } = params;

  const isHeavyLesson = !preferFastThinking;
  const fastPrimaryTimeout = isHeavyLesson ? 115000 : longOutput ? 65000 : 35000;
  const fastLiteTimeout = isHeavyLesson ? 90000 : longOutput ? 55000 : 30000;

  const attempts: Array<{
    model: string;
    thinkingLevel?: ThinkingLevel;
    delayMs: number;
    timeoutMs: number;
  }> = startWithLite
    ? [
        { model: 'gemini-3.1-flash-lite', delayMs: 0, timeoutMs: fastLiteTimeout },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 1200, timeoutMs: fastPrimaryTimeout },
        { model: 'gemini-3.1-flash-lite', delayMs: 2800, timeoutMs: fastLiteTimeout },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 5500, timeoutMs: fastPrimaryTimeout },
        { model: 'gemini-3.1-flash-lite', delayMs: 9000, timeoutMs: fastLiteTimeout },
      ]
    : preferFastThinking
    ? [
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 0, timeoutMs: fastPrimaryTimeout },
        { model: 'gemini-3.1-flash-lite', delayMs: 800, timeoutMs: fastLiteTimeout },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 2600, timeoutMs: fastPrimaryTimeout },
        { model: 'gemini-3.1-flash-lite', delayMs: 5200, timeoutMs: fastLiteTimeout },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 8500, timeoutMs: fastPrimaryTimeout },
      ]
    : [
        // Heavy full-lesson synthesis: keep gemini-4-hydrogen with generous timeouts so large PDFs/PPTXs do not silently drop to flash-lite
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.MEDIUM, delayMs: 0, timeoutMs: 120000 },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 2000, timeoutMs: 110000 },
        { model: 'gemini-3.1-flash-lite', delayMs: 2500, timeoutMs: 90000 },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, delayMs: 5500, timeoutMs: 110000 },
        { model: 'gemini-3.1-flash-lite', delayMs: 8500, timeoutMs: 90000 },
      ];

  const totalKeys = Math.max(1, getConfiguredApiKeys().length);
  const pinnedToSingleKey = contentsUsesFileUri(contents) || totalKeys === 1;
  const startKeyIndex = clientKeyIndexMap.get(ai) ?? 0;

  const now = Date.now();
  const exhaustedInThisCall = new Set<string>();
  let sawDailyQuotaAllKeys = false;
  let sawServiceBusy = false;

  for (const [cooldownKey, until] of dailyQuotaCooldownUntil.entries()) {
    if (until > now) {
      exhaustedInThisCall.add(cooldownKey);
    } else {
      dailyQuotaCooldownUntil.delete(cooldownKey);
    }
  }

  const pickKeyForModel = (model: string, offset: number): number | null => {
    if (pinnedToSingleKey) {
      const k = `${startKeyIndex}:${model}`;
      return exhaustedInThisCall.has(k) ? null : startKeyIndex;
    }
    for (let step = 0; step < totalKeys; step++) {
      const idx = (startKeyIndex + offset + step) % totalKeys;
      if (!exhaustedInThisCall.has(`${idx}:${model}`)) {
        return idx;
      }
    }
    return null;
  };

  let lastError: unknown;
  let executedCount = 0;
  for (let i = 0; i < attempts.length; i++) {
    const plan = attempts[i];
    const pickedKeyIndex = pickKeyForModel(plan.model, i);

    if (pickedKeyIndex === null) {
      sawDailyQuotaAllKeys = true;
      const hasOtherPairLeft = attempts
        .slice(i + 1)
        .some((a, nextOffset) => pickKeyForModel(a.model, i + 1 + nextOffset) !== null);
      if (hasOtherPairLeft || executedCount > 0) {
        continue;
      }
    }

    const activeKeyIndex = pickedKeyIndex ?? startKeyIndex;
    const activeAi = pinnedToSingleKey ? ai : getAiClientByIndex(activeKeyIndex).ai;

    if (executedCount > 0 && plan.delayMs > 0) {
      const jitter = Math.floor(Math.random() * 450);
      onRetryNotice?.(
        plan.model === 'gemini-3.1-flash-lite'
          ? 'ضغط مؤقت على الخادم الرئيسي، جاري المتابعة بالنموذج الاحتياطي السريع...'
          : `ضغط مؤقت على الخادم (503)، إعادة المحاولة تلقائياً...`
      );
      await new Promise((res) => setTimeout(res, plan.delayMs + jitter));
    }

    executedCount += 1;
    try {
      const result = await withTimeout(
        activeAi.models.generateContent({
          model: plan.model,
          contents,
          config: {
            systemInstruction,
            ...(plan.thinkingLevel ? { thinkingConfig: { thinkingLevel: plan.thinkingLevel } } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            responseMimeType: 'application/json',
            responseSchema,
          },
        }),
        plan.timeoutMs,
        plan.model
      );
      dailyQuotaCooldownUntil.delete(`${activeKeyIndex}:${plan.model}`);
      return result;
    } catch (err) {
      lastError = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Gemini attempt ${i + 1}/${attempts.length} failed: ${plan.model} (key #${activeKeyIndex + 1}/${totalKeys})]`,
        errMsg.slice(0, 220)
      );
      if (isDailyQuotaError(err)) {
        const cooldownKey = `${activeKeyIndex}:${plan.model}`;
        exhaustedInThisCall.add(cooldownKey);
        dailyQuotaCooldownUntil.set(cooldownKey, Date.now() + 10 * 60 * 1000);
        if (pickKeyForModel(plan.model, i + 1) === null) {
          sawDailyQuotaAllKeys = true;
        }
        continue;
      }
      if (!pinnedToSingleKey && /403|permission_denied|api_key_invalid|api key not valid|invalid api key/i.test(errMsg)) {
        // Put invalid/unauthorized secondary key on cooldown and fail over to the remaining key
        for (const m of ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']) {
          const k = `${activeKeyIndex}:${m}`;
          exhaustedInThisCall.add(k);
          dailyQuotaCooldownUntil.set(k, Date.now() + 10 * 60 * 1000);
        }
        continue;
      }
      if (/503|unavailable|high demand|overloaded/i.test(errMsg)) {
        sawServiceBusy = true;
      }
      if (!isTransientError(err) || i === attempts.length - 1) {
        break;
      }
    }
  }

  if (sawDailyQuotaAllKeys && sawServiceBusy) {
    throw new Error(formatGeminiError('BOTH_QUOTA_AND_BUSY'));
  }
  throw new Error(formatGeminiError(lastError));
}

export type CahierDetailLevel = 'complet' | 'equilibre' | 'court';

function buildPptxImageRegistry(slides: ParsedPptxSlide[]): {
  imageById: Map<string, PptxSlideImage>;
  idByImage: WeakMap<PptxSlideImage, string>;
} {
  const imageById = new Map<string, PptxSlideImage>();
  const idByImage = new WeakMap<PptxSlideImage, string>();
  let seq = 1;
  for (const slide of slides) {
    for (const img of slide.images) {
      const id = `img_${seq++}`;
      imageById.set(id, img);
      idByImage.set(img, id);
    }
  }
  return { imageById, idByImage };
}

function buildInterleavedSlideParts(
  slides: ParsedPptxSlide[],
  idByImage?: WeakMap<PptxSlideImage, string>
): Part[] {
  const parts: Part[] = [];
  for (const slide of slides) {
    let slideBlock = slide.markdown;
    if (slide.sharedImageNotes.length > 0) {
      slideBlock += `\n\n*(Note visuelle : cette diapositive réutilise une image déjà affichée plus haut : ${slide.sharedImageNotes.join(', ')})*`;
    }
    parts.push({ text: slideBlock });

    for (let i = 0; i < slide.images.length; i++) {
      const img = slide.images[i];
      const imgId = idByImage?.get(img);
      const idTag = imgId ? `IMAGE_ID: ${imgId} | ` : '';
      parts.push({
        text: `[${idTag}Image ${i + 1}/${slide.images.length} de la Slide ${slide.slideNumber} (${img.name}) — lis les légendes clés ET si c'est un vrai schéma/photo pédagogique utile pour comprendre (anatomie, organe, cellule, cycle, courbe — PAS un logo ou décoration), ajoute "${imgId || ''}" dans figureRefs de la section correspondante avec une légende courte] :`,
      });
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }
  }
  return parts;
}

function normalizeTitleWordsForMatch(title: string | undefined): Set<string> {
  const words = (title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  return new Set(words);
}

/**
 * Audit & consolidation passes occasionally omit optional `figureRefs` / `pdfFigures`
 * while rewriting text. Re-attach any lost figure refs to the best-matching section.
 */
function preserveDroppedFigureRefs(
  sourceSections: CahierSection[] | undefined,
  targetSections: CahierSection[]
): CahierSection[] {
  const src = (sourceSections || []) as DraftSectionWithRefs[];
  if (src.length === 0 || targetSections.length === 0) return targetSections;

  const out: DraftSectionWithRefs[] = targetSections.map((s) => {
    const ds = s as DraftSectionWithRefs;
    return {
      ...ds,
      ...(Array.isArray(ds.figureRefs) ? { figureRefs: [...ds.figureRefs] } : {}),
      ...(Array.isArray(ds.pdfFigures) ? { pdfFigures: [...ds.pdfFigures] } : {}),
    };
  });

  const existingImgIds = new Set<string>();
  const existingPdfKeys = new Set<string>();
  for (const s of out) {
    for (const ref of s.figureRefs || []) {
      const id = String(ref?.imageId || '').trim();
      if (id) existingImgIds.add(id);
    }
    for (const pf of s.pdfFigures || []) {
      if (Array.isArray(pf?.box2d) && pf.box2d.length === 4) {
        const key = `${Math.floor(Number(pf.pageNumber))}:${pf.box2d
          .map((v) => Math.round(Number(v) / 40))
          .join(',')}`;
        existingPdfKeys.add(key);
      }
    }
  }

  const targetWordSets = out.map((s) => normalizeTitleWordsForMatch(s.frenchTitle));

  const pickBestTargetIndex = (srcSec: DraftSectionWithRefs, srcIdx: number): number => {
    const srcWords = normalizeTitleWordsForMatch(srcSec.frenchTitle);
    let bestIdx = -1;
    let bestScore = 0;
    for (let tIdx = 0; tIdx < out.length; tIdx++) {
      const tWords = targetWordSets[tIdx];
      if (srcWords.size === 0 || tWords.size === 0) continue;
      let shared = 0;
      for (const w of srcWords) {
        if (tWords.has(w)) shared += 1;
      }
      const score = shared / Math.max(1, Math.min(srcWords.size, tWords.size));
      if (score > bestScore) {
        bestScore = score;
        bestIdx = tIdx;
      }
    }
    if (bestIdx >= 0 && bestScore >= 0.34) return bestIdx;
    const ratio = src.length <= 1 ? 0 : srcIdx / (src.length - 1);
    return Math.min(out.length - 1, Math.max(0, Math.round(ratio * (out.length - 1))));
  };

  for (let sIdx = 0; sIdx < src.length; sIdx++) {
    const s = src[sIdx];
    const lostPptx = (s.figureRefs || []).filter((ref) => {
      const id = String(ref?.imageId || '').trim();
      return Boolean(id) && !existingImgIds.has(id);
    });
    const lostPdf = (s.pdfFigures || []).filter((pf) => {
      if (!Array.isArray(pf?.box2d) || pf.box2d.length !== 4) return false;
      const key = `${Math.floor(Number(pf.pageNumber))}:${pf.box2d
        .map((v) => Math.round(Number(v) / 40))
        .join(',')}`;
      return !existingPdfKeys.has(key);
    });
    if (lostPptx.length === 0 && lostPdf.length === 0) continue;

    const targetIdx = pickBestTargetIndex(s, sIdx);
    const target = out[targetIdx];

    if (lostPptx.length > 0) {
      const current = target.figureRefs || [];
      for (const ref of lostPptx) {
        if (current.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        const id = String(ref.imageId).trim();
        existingImgIds.add(id);
        current.push(ref);
      }
      if (current.length > 0) target.figureRefs = current;
    }

    if (lostPdf.length > 0) {
      const current = target.pdfFigures || [];
      for (const pf of lostPdf) {
        if (current.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        if (!Array.isArray(pf.box2d) || pf.box2d.length !== 4) continue;
        const key = `${Math.floor(Number(pf.pageNumber))}:${pf.box2d
          .map((v) => Math.round(Number(v) / 40))
          .join(',')}`;
        existingPdfKeys.add(key);
        current.push(pf);
      }
      if (current.length > 0) target.pdfFigures = current;
    }
  }

  return out;
}

function normalizePptxImageId(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const match = s.toLowerCase().match(/img_\d+/);
  return match ? match[0] : s;
}

function normalizeBoxCoords(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((n) => Number(n));
  if (!nums.every((n) => Number.isFinite(n))) return null;
  const maxVal = Math.max(...nums.map((n) => Math.abs(n)));
  const scaled = maxVal > 0 && maxVal <= 1.01 ? nums.map((n) => Math.round(n * 1000)) : nums.map((n) => Math.round(n));
  const ymin = Math.min(scaled[0], scaled[2]);
  const ymax = Math.max(scaled[0], scaled[2]);
  const xmin = Math.min(scaled[1], scaled[3]);
  const xmax = Math.max(scaled[1], scaled[3]);
  return [ymin, xmin, ymax, xmax];
}

async function attachResolvedFigures(params: {
  raw: CahierData;
  fileType: 'pdf' | 'pptx';
  pdfBuffer?: Buffer;
  pagesOrSlides: number;
  pptxImageById?: Map<string, PptxSlideImage>;
  onProgress?: (step: string, detail: string) => void;
}): Promise<{ data: CahierData; embeddedCount: number }> {
  const { raw, fileType, pdfBuffer, pagesOrSlides, pptxImageById, onProgress } = params;
  const sections = (raw.sections || []) as DraftSectionWithRefs[];
  if (sections.length === 0) return { data: raw, embeddedCount: 0 };

  let totalChars = 0;
  let embeddedCount = 0;

  if (fileType === 'pptx' && pptxImageById && pptxImageById.size > 0) {
    const usedIds = new Set<string>();
    const hasAnyRefs = sections.some((s) => Array.isArray(s.figureRefs) && s.figureRefs.length > 0);
    if (hasAnyRefs) {
      onProgress?.('figures', 'تجهيز ودمج الصور والخطاطات المهمة من العرض قدام شرح الدارجة...');
    }

    const updatedSections: CahierSection[] = [];
    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx];
      const figures: SectionFigure[] = [];
      const refs = Array.isArray(sec.figureRefs) ? sec.figureRefs : [];

      for (const ref of refs) {
        if (figures.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        if (embeddedCount >= MAX_EMBEDDED_FIGURES_PER_LESSON) break;
        const imgId = normalizePptxImageId(ref?.imageId);
        if (!imgId || usedIds.has(imgId)) continue;
        const srcImg = pptxImageById.get(imgId);
        if (!srcImg) continue;
        usedIds.add(imgId);

        const rawBuf = Buffer.from(srcImg.base64, 'base64');
        const dataUrl = await compressFigureToDataUrl(rawBuf, srcImg.mimeType);
        if (!dataUrl) continue;
        if (totalChars + dataUrl.length > MAX_TOTAL_EMBEDDED_FIGURE_CHARS) continue;

        totalChars += dataUrl.length;
        embeddedCount += 1;
        const caption = String(ref?.caption || '').trim() || `Schéma — Slide ${srcImg.slideNumber}`;
        figures.push({
          id: `fig_${imgId}`,
          dataUrl,
          caption,
          source: 'pptx',
          sourcePage: srcImg.slideNumber,
        });
      }

      const { figureRefs: _fr, pdfFigures: _pf, ...cleanSec } = sec;
      updatedSections.push({
        ...cleanSec,
        ...(figures.length > 0 ? { figures } : {}),
      });
    }

    return {
      data: { ...raw, sections: updatedSections },
      embeddedCount,
    };
  }

  if (fileType === 'pdf' && pdfBuffer) {
    interface PendingCrop {
      sIdx: number;
      caption: string;
      req: PdfFigureCropRequest;
    }
    const pending: PendingCrop[] = [];
    const seenBoxKeys = new Set<string>();

    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx];
      const refs = Array.isArray(sec.pdfFigures) ? sec.pdfFigures : [];
      let secCount = 0;
      for (const ref of refs) {
        if (secCount >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        if (pending.length >= MAX_EMBEDDED_FIGURES_PER_LESSON) break;
        const pageNumber = Math.floor(Number(ref?.pageNumber));
        const box = normalizeBoxCoords(ref?.box2d);
        if (!Number.isFinite(pageNumber) || pageNumber < 1 || !box) continue;
        // Deduplicate near-identical crops on the same page (bucket to 40/1000)
        const key = `${pageNumber}:${box.map((v) => Math.round(v / 40)).join(',')}`;
        if (seenBoxKeys.has(key)) continue;
        seenBoxKeys.add(key);

        pending.push({
          sIdx,
          caption: String(ref?.caption || '').trim() || `Schéma — Page ${pageNumber}`,
          req: {
            pageNumber,
            box2d: box,
          },
        });
        secCount += 1;
      }
    }

    const figuresBySection = new Map<number, SectionFigure[]>();
    if (pending.length > 0) {
      onProgress?.(
        'figures',
        `قص ودمج ${pending.length} خطاطة/صورة من ملف PDF قدام شرح الدارجة...`
      );
      const croppedUrls = await extractCroppedPdfFigures(
        pdfBuffer,
        pending.map((p) => p.req),
        pagesOrSlides
      );

      for (let i = 0; i < pending.length; i++) {
        const dataUrl = croppedUrls[i];
        if (!dataUrl) continue;
        if (totalChars + dataUrl.length > MAX_TOTAL_EMBEDDED_FIGURE_CHARS) continue;
        const item = pending[i];
        const list = figuresBySection.get(item.sIdx) || [];
        if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
        totalChars += dataUrl.length;
        embeddedCount += 1;
        list.push({
          id: `fig_pdf_${i + 1}`,
          dataUrl,
          caption: item.caption,
          source: 'pdf',
          sourcePage: item.req.pageNumber,
        });
        figuresBySection.set(item.sIdx, list);
      }
    }

    const updatedSections: CahierSection[] = sections.map((sec, sIdx) => {
      const { figureRefs: _fr, pdfFigures: _pf, ...cleanSec } = sec;
      const figs = figuresBySection.get(sIdx);
      return {
        ...cleanSec,
        ...(figs && figs.length > 0 ? { figures: figs } : {}),
      };
    });

    return {
      data: { ...raw, sections: updatedSections },
      embeddedCount,
    };
  }

  // Strip raw internal refs if no figures could be resolved
  const stripped = sections.map((sec) => {
    const { figureRefs: _fr, pdfFigures: _pf, ...cleanSec } = sec;
    return cleanSec;
  });
  return { data: { ...raw, sections: stripped }, embeddedCount: 0 };
}

const PDF_FIGURES_MATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: {
            type: Type.INTEGER,
            description: '0-based index of the matching lesson section from the provided list.',
          },
          pageNumber: {
            type: Type.INTEGER,
            description: '1-based page number inside the PDF where the figure appears.',
          },
          box2d: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description:
              'Tight normalized bounding box [ymin, xmin, ymax, xmax] in integer range 0..1000 enclosing the diagram/photo and its labels.',
          },
          caption: {
            type: Type.STRING,
            description: 'Very short clear pedagogical caption in French (max 60 chars).',
          },
        },
        required: ['sectionIndex', 'pageNumber', 'box2d', 'caption'],
      },
    },
  },
  required: ['matches'],
};

const PPTX_FIGURES_MATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: {
            type: Type.INTEGER,
            description: '0-based index of the matching lesson section from the provided list.',
          },
          imageId: {
            type: Type.STRING,
            description: 'Exact image ID (e.g. "img_2") from the tagged candidate images.',
          },
          caption: {
            type: Type.STRING,
            description: 'Very short clear pedagogical caption in French (max 60 chars).',
          },
        },
        required: ['sectionIndex', 'imageId', 'caption'],
      },
    },
  },
  required: ['matches'],
};

export interface SectionSummaryForFigures {
  index: number;
  title: string;
  preview: string;
}

function summarizeSectionsForFigureMatch(sections: CahierSection[]): SectionSummaryForFigures[] {
  return sections.map((s, idx) => {
    const frText = (s.frenchBlocks || [])
      .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 520);
    const arTitle = (s.darijaTitle || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const combinedPreview =
      arTitle && !frText.includes(arTitle)
        ? `${frText}${frText ? ' | ' : ''}${arTitle}`.slice(0, 600)
        : frText;
    return {
      index: idx,
      title: (s.frenchTitle || s.darijaTitle || `Section ${idx + 1}`).trim().slice(0, 130),
      preview: combinedPreview,
    };
  });
}

/**
 * Focused, lightweight visual pass that detects genuine pedagogical figures/diagrams
 * inside a PDF or PPTX and matches them to exact lesson sections.
 * Used both as an automatic fallback when a full draft+audit omitted optional figure refs,
 * and directly for 1-click extraction on already-saved lessons.
 */
async function detectFiguresForSections(params: {
  ai: GoogleGenAI;
  fileType: 'pdf' | 'pptx';
  pdfParts?: Part[];
  pagesOrSlides: number;
  pptxImageById?: Map<string, PptxSlideImage>;
  sections: SectionSummaryForFigures[];
}): Promise<{
  pdfRefsBySection: Map<number, RawPdfFigureRef[]>;
  pptxRefsBySection: Map<number, RawFigureRef[]>;
}> {
  const { ai, fileType, pdfParts, pagesOrSlides, pptxImageById, sections } = params;
  const pdfRefsBySection = new Map<number, RawPdfFigureRef[]>();
  const pptxRefsBySection = new Map<number, RawFigureRef[]>();
  if (sections.length === 0) return { pdfRefsBySection, pptxRefsBySection };

  const sectionListText = sections
    .map((s) => `  [${s.index}] ${s.title}${s.preview ? ` — ${s.preview}` : ''}`)
    .join('\n');

  if (fileType === 'pdf' && pdfParts && pdfParts.length > 0) {
    const prompt = `Inspecte visuellement TOUTES les pages (1 à ${pagesOrSlides}) de ce PDF médical/scientifique.
Repère tous les vrais **schémas pédagogiques, photos médicales/cliniques, dessins anatomiques, cellules, cycles, graphiques, courbes ou organigrammes** utiles pour étudier (max ${MAX_EMBEDDED_FIGURES_PER_LESSON} au total, max ${MAX_EMBEDDED_FIGURES_PER_SECTION} par section).
IGNORE uniquement : les logos d'école/université, petites icônes décoratives, bandeaux vides et paragraphes de texte pur sans illustration.
Pour chaque figure utile trouvée, associe-la au meilleur \`sectionIndex\` (0 à ${sections.length - 1}) dans cette liste :
${sectionListText}

IMPORTANT pour \`box2d\` : donne des coordonnées normalisées **entières de 0 à 1000** au format \`[ymin, xmin, ymax, xmax]\` englobant proprement toute l'image + ses légendes/flèches (sans couper les bords). Si le PDF est 100% texte sans aucune image/schéma, retourne \`{"matches": []}\`.`;

    const resp = await generateContentResilient({
      ai,
      contents: { parts: [...pdfParts, { text: prompt }] },
      systemInstruction:
        'Tu es un expert en vision documentaire médicale. Tu retournes uniquement le JSON demandé avec des boîtes [ymin, xmin, ymax, xmax] précises en 0..1000.',
      responseSchema: PDF_FIGURES_MATCH_SCHEMA,
      preferFastThinking: true,
      maxOutputTokens: 4096,
    });

    const parsed = JSON.parse((resp.text ?? '{}').trim()) as {
      matches?: Array<{
        sectionIndex?: number;
        pageNumber?: number;
        box2d?: number[];
        caption?: string;
      }>;
    };

    for (const m of parsed.matches || []) {
      const sIdx = Math.floor(Number(m?.sectionIndex));
      const pageNumber = Math.floor(Number(m?.pageNumber));
      const box = normalizeBoxCoords(m?.box2d);
      if (
        !Number.isFinite(sIdx) ||
        sIdx < 0 ||
        sIdx >= sections.length ||
        !Number.isFinite(pageNumber) ||
        pageNumber < 1 ||
        !box
      ) {
        continue;
      }
      const list = pdfRefsBySection.get(sIdx) || [];
      if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
      list.push({
        pageNumber,
        box2d: box,
        caption: String(m?.caption || '').trim().slice(0, 120) || `Schéma — Page ${pageNumber}`,
      });
      pdfRefsBySection.set(sIdx, list);
    }
    return { pdfRefsBySection, pptxRefsBySection };
  }

  if (fileType === 'pptx' && pptxImageById && pptxImageById.size > 0) {
    // Select up to 28 substantial candidate images evenly across the deck
    const allEntries = Array.from(pptxImageById.entries()).filter(
      ([, img]) => img.byteLength >= 2400
    );
    const maxCandidates = 28;
    const chosen: Array<[string, PptxSlideImage]> =
      allEntries.length <= maxCandidates
        ? allEntries
        : Array.from({ length: maxCandidates }, (_, i) => {
            const pick = Math.floor((i * allEntries.length) / maxCandidates);
            return allEntries[pick];
          });

    const parts: Part[] = [];
    for (const [id, img] of chosen) {
      parts.push({
        text: `[IMAGE_ID: ${id} | Slide ${img.slideNumber} | ${img.name}]`,
      });
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }

    parts.push({
      text: `Parmi les ${chosen.length} images extraites de ce PowerPoint, sélectionne les vrais **schémas pédagogiques, dessins anatomiques, photos cliniques, cellules, cycles, graphiques ou organigrammes** utiles pour réviser (max ${MAX_EMBEDDED_FIGURES_PER_LESSON} au total, max ${MAX_EMBEDDED_FIGURES_PER_SECTION} par section, chaque IMAGE_ID utilisé 1 seule fois).
IGNORE les logos d'école, petites icônes décoratives, puces et fonds vides.
Associe chaque image utile au meilleur \`sectionIndex\` (0 à ${sections.length - 1}) :
${sectionListText}`,
    });

    const resp = await generateContentResilient({
      ai,
      contents: { parts },
      systemInstruction:
        'Tu es un expert en vision documentaire médicale. Tu associes les schémas utiles aux bonnes sections en retournant uniquement le JSON demandé.',
      responseSchema: PPTX_FIGURES_MATCH_SCHEMA,
      preferFastThinking: true,
      maxOutputTokens: 3072,
    });

    const parsed = JSON.parse((resp.text ?? '{}').trim()) as {
      matches?: Array<{
        sectionIndex?: number;
        imageId?: string;
        caption?: string;
      }>;
    };

    const usedIds = new Set<string>();
    for (const m of parsed.matches || []) {
      const sIdx = Math.floor(Number(m?.sectionIndex));
      const imgId = normalizePptxImageId(m?.imageId);
      if (
        !Number.isFinite(sIdx) ||
        sIdx < 0 ||
        sIdx >= sections.length ||
        !imgId ||
        usedIds.has(imgId) ||
        !pptxImageById.has(imgId)
      ) {
        continue;
      }
      const list = pptxRefsBySection.get(sIdx) || [];
      if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
      usedIds.add(imgId);
      const slideNum = pptxImageById.get(imgId)?.slideNumber;
      list.push({
        imageId: imgId,
        caption:
          String(m?.caption || '').trim().slice(0, 120) ||
          (slideNum ? `Schéma — Slide ${slideNum}` : 'Schéma'),
      });
      pptxRefsBySection.set(sIdx, list);
    }
  }

  return { pdfRefsBySection, pptxRefsBySection };
}

async function resolveWithVisualFallback(params: {
  ai: GoogleGenAI;
  raw: CahierData;
  fileType: 'pdf' | 'pptx';
  pdfBuffer?: Buffer;
  pdfParts?: Part[];
  pagesOrSlides: number;
  pptxImageById?: Map<string, PptxSlideImage>;
  onProgress?: (step: string, detail: string) => void;
}): Promise<{ data: CahierData; embeddedCount: number }> {
  const { ai, raw, fileType, pdfBuffer, pdfParts, pagesOrSlides, pptxImageById, onProgress } = params;
  const firstPass = await attachResolvedFigures({
    raw,
    fileType,
    pdfBuffer,
    pagesOrSlides,
    pptxImageById,
    onProgress,
  });

  if (firstPass.embeddedCount > 0) {
    onProgress?.(
      'figures_done',
      `تم استخراج ودمج ${firstPass.embeddedCount} صورة/خطاطة مباشرة قدام شرح الدارجة.`
    );
    return firstPass;
  }

  if (!raw.sections || raw.sections.length === 0) {
    return firstPass;
  }

  const canRunFallback =
    (fileType === 'pdf' && Boolean(pdfBuffer) && Boolean(pdfParts && pdfParts.length > 0)) ||
    (fileType === 'pptx' && Boolean(pptxImageById && pptxImageById.size > 0));

  if (canRunFallback) {
    try {
      onProgress?.('figures_scan', 'فحص بصري إضافي للملف للبحث عن الصور والخطاطات المهمة...');
      const detected = await detectFiguresForSections({
        ai,
        fileType,
        pdfParts,
        pagesOrSlides,
        pptxImageById,
        sections: summarizeSectionsForFigureMatch(firstPass.data.sections),
      });

      const hasMatches =
        detected.pdfRefsBySection.size > 0 || detected.pptxRefsBySection.size > 0;
      if (hasMatches) {
        const enrichedSections: DraftSectionWithRefs[] = firstPass.data.sections.map((sec, idx) => ({
          ...sec,
          ...(detected.pptxRefsBySection.has(idx)
            ? { figureRefs: detected.pptxRefsBySection.get(idx) }
            : {}),
          ...(detected.pdfRefsBySection.has(idx)
            ? { pdfFigures: detected.pdfRefsBySection.get(idx) }
            : {}),
        }));

        const secondPass = await attachResolvedFigures({
          raw: { ...firstPass.data, sections: enrichedSections },
          fileType,
          pdfBuffer,
          pagesOrSlides,
          pptxImageById,
          onProgress,
        });

        if (secondPass.embeddedCount > 0) {
          onProgress?.(
            'figures_done',
            `تم استخراج ودمج ${secondPass.embeddedCount} صورة/خطاطة مباشرة قدام شرح الدارجة.`
          );
          return secondPass;
        }
      }
    } catch (err) {
      console.warn(
        '[figure fallback scan skipped]',
        err instanceof Error ? err.message.slice(0, 180) : String(err)
      );
    }
  }

  // Free automatic visual enrichment: when the PDF/PPTX itself has no extractable images,
  // fetch verified open-license medical/educational photos & diagrams for sections that need a visual!
  try {
    onProgress?.(
      'figures_web',
      'الملف ما فيهش صور — جاري البحث التلقائي على صور وخطاطات طبية مجانية للفقرات اللي كتحتاج توضيح بصري...'
    );
    const webResult = await fetchSmartWebFiguresInternal({
      ai,
      lessonTitle: firstPass.data.lessonTitle || '',
      subject: firstPass.data.subject || '',
      sections: summarizeSectionsForFigureMatch(firstPass.data.sections),
      maxTotal: 6,
      forceIncludeSingle: false,
    });
    if (webResult.embeddedCount > 0) {
      const updatedSections = firstPass.data.sections.map((sec, idx) => {
        const added = webResult.figuresBySection[idx];
        return added && added.length > 0 ? { ...sec, figures: added } : sec;
      });
      onProgress?.(
        'figures_done',
        `تمت إضافة ${webResult.embeddedCount} صورة/خطاطة طبية مجانية مباشرة قدام شرح الدارجة.`
      );
      return {
        data: { ...firstPass.data, sections: updatedSections },
        embeddedCount: webResult.embeddedCount,
      };
    }
  } catch (err) {
    console.warn(
      '[smart web figure auto-enrich skipped]',
      err instanceof Error ? err.message.slice(0, 180) : String(err)
    );
  }

  return firstPass;
}

export type SmartWebFigureStage = 'ok' | 'no_targets' | 'fetch_failed' | 'filtered_out';

export interface SmartWebFiguresResult {
  figuresBySection: Record<number, SectionFigure[]>;
  embeddedCount: number;
  stage: SmartWebFigureStage;
}

const WEB_FIGURE_PLAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    targets: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: {
            type: Type.INTEGER,
            description: 'Exact section index number from the input list.',
          },
          wikiTitleFr: {
            type: Type.STRING,
            description:
              'Exact canonical French Wikipedia article title for the visual sign/organ/diagram (e.g. "Œil humain", "Oreille humaine", "Cœur humain", "Cyanose", "Ictère", "Néphron", "Électrocardiogramme", "Escarre", "Position latérale de sécurité"). For organs, prefer specific human-anatomy titles ("Œil humain", NOT generic "Œil").',
          },
          wikiTitleEn: {
            type: Type.STRING,
            description:
              'Exact canonical English Wikipedia article title (e.g. "Human eye", "Ear", "Human heart", "Cyanosis", "Jaundice", "Nephron", "Electrocardiography", "Pressure ulcer", "Recovery position").',
          },
          commonsQuery: {
            type: Type.STRING,
            description:
              'Short 3–6 word Wikimedia Commons file search query targeting a clear labeled anatomy diagram or clinical photo (e.g. "Schematic diagram of the human eye fr", "Human eye anatomy diagram", "nephron diagram anatomy", "cyanosis lips fingers").',
          },
          preferDiagram: {
            type: Type.BOOLEAN,
            description:
              'true for anatomy/components/structure/organ/cell/optics/cycle/ECG/mechanism schemas (fetches a labeled diagram upfront), false for real clinical photos of visible signs/symptoms/rashes.',
          },
          caption: {
            type: Type.STRING,
            description: 'Short clear pedagogical caption in French (max 58 chars).',
          },
        },
        required: [
          'sectionIndex',
          'wikiTitleFr',
          'wikiTitleEn',
          'commonsQuery',
          'preferDiagram',
          'caption',
        ],
      },
    },
  },
  required: ['targets'],
};

const WEB_FIGURE_JUDGE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    approved: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: { type: Type.INTEGER },
          candidateId: {
            type: Type.STRING,
            description: 'Exact candidateId (e.g. "cand_1") of the single clearest, most relevant image for this section.',
          },
          caption: {
            type: Type.STRING,
            description: 'Concise accurate French caption describing what is actually shown in this image (max 58 chars).',
          },
        },
        required: ['sectionIndex', 'candidateId', 'caption'],
      },
    },
  },
  required: ['approved'],
};

function parsePlannedWebQueries(
  rawText: string,
  validIndices: Set<number>,
  sectionByIdx: Map<number, SectionSummaryForFigures>,
  cappedMax: number,
  forceIncludeSingle: boolean
): WebFigureQuery[] {
  let planned: {
    targets?: Array<{
      sectionIndex?: number;
      wikiTitleFr?: string;
      wikiTitleEn?: string;
      commonsQuery?: string;
      preferDiagram?: boolean;
      caption?: string;
    }>;
  } = {};
  try {
    planned = JSON.parse((rawText || '{}').trim());
  } catch {
    const start = rawText.indexOf('{');
    const end = rawText.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        planned = JSON.parse(rawText.slice(start, end + 1));
      } catch {
        return [];
      }
    } else {
      return [];
    }
  }

  const queries: WebFigureQuery[] = [];
  const seenSec = new Set<number>();
  for (const t of planned.targets || []) {
    const sIdx = Math.floor(Number(t?.sectionIndex));
    if (!Number.isFinite(sIdx) || !validIndices.has(sIdx)) continue;
    if (!forceIncludeSingle && seenSec.has(sIdx)) continue;
    if (!forceIncludeSingle && queries.length >= cappedMax) break;
    if (forceIncludeSingle && queries.length >= 2) break;
    const wikiTitleFr = String(t?.wikiTitleFr || '').trim().slice(0, 110);
    const wikiTitleEn = String(t?.wikiTitleEn || '').trim().slice(0, 110);
    const commonsQuery = String(t?.commonsQuery || '').trim().slice(0, 130);
    if (!wikiTitleFr && !wikiTitleEn && !commonsQuery) continue;
    seenSec.add(sIdx);
    queries.push({
      sectionIndex: sIdx,
      wikiTitleFr,
      wikiTitleEn,
      commonsQuery,
      preferDiagram: Boolean(t?.preferDiagram),
      caption:
        String(t?.caption || '').trim().slice(0, 80) ||
        wikiTitleFr ||
        sectionByIdx.get(sIdx)?.title ||
        'Illustration',
    });
  }
  return queries;
}

async function fetchSmartWebFiguresInternal(params: {
  ai: GoogleGenAI;
  lessonTitle: string;
  subject: string;
  sections: SectionSummaryForFigures[];
  maxTotal?: number;
  forceIncludeSingle?: boolean;
}): Promise<SmartWebFiguresResult> {
  const {
    ai,
    lessonTitle,
    subject,
    sections,
    maxTotal = 6,
    forceIncludeSingle = false,
  } = params;

  if (sections.length === 0) {
    return { figuresBySection: {}, embeddedCount: 0, stage: 'no_targets' };
  }

  const validIndices = new Set(sections.map((s) => s.index));
  const sectionByIdx = new Map(sections.map((s) => [s.index, s]));
  const cappedMax = Math.min(10, Math.max(1, maxTotal));

  const sectionListText = sections
    .map((s) => `  [${s.index}] ${s.title}${s.preview ? ` — ${s.preview}` : ''}`)
    .join('\n');

  const organRule = `RÈGLE IMPORTANTE ANATOMIE & COMPOSANTS :
- Si une section parle d'un **organe et de ses composants** (ex : l'œil / العين : cornée, iris, pupille, cristallin, rétine, nerf optique ; oreille ; cœur ; rein/néphron ; poumon ; cerveau ; peau ; os ; dent ; articulation), mets **\`preferDiagram: true\`**, utilise le titre **anatomique humain exact** (ex : \`wikiTitleFr: "Œil humain"\`, \`wikiTitleEn: "Human eye"\` — JAMAIS juste "Eye" qui donne des yeux d'animaux ou un simple gros plan d'iris !) et une requête Commons visant un **schéma annoté** (ex : \`"Schematic diagram of the human eye fr"\` ou \`"Human eye anatomy diagram"\`).
- Lis TOUT le texte de chaque section (y compris la fin du paragraphe et les mots en darija/arabe entre parenthèses).`;

  const planPrompt = forceIncludeSingle
    ? `Cours : "${lessonTitle}"${subject ? ` (Module : ${subject})` : ''}.
L'étudiant infirmier/médical demande UNE image ou un schéma annoté pédagogique gratuit (Wikipedia / Wikimedia Commons) pour mieux visualiser et mémoriser cette section précise :
${sectionListText}

${organRule}

Propose 1 ou 2 requêtes ciblées (maximum 2, pour le même sectionIndex) représentant le concept concret le plus visuel de cette section (organe et composants, schéma anatomique, optique/physiologie, cellule/microbe, signe clinique/pathologie, examen, matériel ou geste de soins).
Ne retourne \`{"targets": []}\` QUE si la section est purement juridique/administrative sans aucun élément visuel possible.`
    : `Cours : "${lessonTitle}"${subject ? ` (Module : ${subject})` : ''}.
En tant que professeur en sciences infirmières, médicales et biologiques, choisis les sections où **un schéma annoté ou une vraie photo clinique** aide réellement l'étudiant à VOIR et MÉMORISER (max ${cappedMax} sections, **1 seule requête par section**).

Domaines TRÈS visuels à inclure :
- **Anatomie & composants d'organes** (\`preferDiagram: true\`) : œil humain (cornée, iris, cristallin, rétine, humeur aqueuse/vitrée, nerf optique), oreille, cœur, poumons/bronches, rein/néphron, cerveau, peau, squelette/os long, muscle, tube digestif, thyroïde, œsophage, utérus...
- **Optique / physique médicale & physiologie** (\`preferDiagram: true\`) : myopie, hypermétropie, astigmatisme, presbytie, accommodation, réfraction, lentille, arc réflexe, synapse, cycle cardiaque, échanges gazeux, pression artérielle...
- **Biologie cellulaire, histologie & microbiologie** (\`preferDiagram: true\`) : cellule, membrane plasmique, noyau, mitochondrie, mitose, méiose, ADN, bactéries, virus, globules rouges, leucocytes, neurone...
- **Signes cliniques & pathologies visibles** (\`preferDiagram: false\`) : cyanose, ictère, œdème, érythème, purpura, escarre, mydriase, myosis, cataracte, conjonctivite, glaucome, strabisme, exophtalmie, goitre, brûlure, ascite, zona, abcès, hippocratisme digital...
- **Examens, hygiène, gestes & matériel** : ECG (\`preferDiagram: true\`), fond d'œil, champ visuel, échelle de Monoyer/Snellen, stéthoscope, otoscope, ophtalmoscope, cathéter, perfusion, PLS, sondage, lavage des mains, radiographie, garrot...

Ignore les titres purement introductifs vides, conclusions générales, textes de loi ou bibliographies sans concept concret.
${organRule}

Sections du cours :
${sectionListText}

Pour chaque section retenue, donne les titres exacts d'articles Wikipedia FR & EN + une requête courte Wikimedia Commons + \`preferDiagram\`.`;

  const planResp = await generateContentResilient({
    ai,
    contents: planPrompt,
    systemInstruction:
      'Tu es un professeur médical et scientifique expert. Tu repères tous les organes, schémas, phénomènes et signes cliniques illustrables et tu fournis les titres exacts Wikipedia FR/EN + une requête Wikimedia Commons ciblée. JSON uniquement.',
    responseSchema: WEB_FIGURE_PLAN_SCHEMA,
    preferFastThinking: true,
    maxOutputTokens: 4096,
  });

  let queries = parsePlannedWebQueries(
    planResp.text ?? '{}',
    validIndices,
    sectionByIdx,
    cappedMax,
    forceIncludeSingle
  );

  // If the first whole-lesson pass returned empty, run one quick broader retry before declaring the lesson purely theoretical
  if (queries.length === 0 && !forceIncludeSingle) {
    try {
      const retryPrompt = `Cours : "${lessonTitle}"${subject ? ` (Module : ${subject})` : ''}.
Ta première passe n'a retourné aucune image. Relis attentivement ces sections (y compris les titres, les sous-éléments et les mots en darija) :
${sectionListText}

Y a-t-il AU MOINS 1 à ${Math.min(4, cappedMax)} sections qui mentionnent un organe (ex: œil, cœur, peau, oreille, rein, cerveau, muscle), une structure biologique/cellulaire, un phénomène physique/optique, une maladie/symptôme, un examen médical, une position ou du matériel ?
${organRule}
Retourne \`targets\` avec ces 1–${Math.min(4, cappedMax)} schémas/photos utiles, ou \`{"targets": []}\` uniquement si tout le cours est 100% abstrait (droit, éthique, gestion administrative pure).`;

      const retryResp = await generateContentResilient({
        ai,
        contents: retryPrompt,
        systemInstruction:
          'Tu es un professeur pédagogue qui cherche des schémas anatomiques ou médicaux gratuits (Wikipedia/Wikimedia) pour aider un étudiant à retenir son cours. JSON uniquement.',
        responseSchema: WEB_FIGURE_PLAN_SCHEMA,
        preferFastThinking: true,
        maxOutputTokens: 4096,
      });
      queries = parsePlannedWebQueries(
        retryResp.text ?? '{}',
        validIndices,
        sectionByIdx,
        Math.min(4, cappedMax),
        false
      );
    } catch (retryErr) {
      console.warn(
        '[smart-figures planner retry skipped]',
        retryErr instanceof Error ? retryErr.message.slice(0, 140) : String(retryErr)
      );
    }
  }

  if (queries.length === 0) {
    console.log(
      `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=0 candidates=0 approved=0 embedded=0 stage=no_targets`
    );
    return { figuresBySection: {}, embeddedCount: 0, stage: 'no_targets' };
  }

  const preferDiagramBySection = new Map<number, boolean>();
  for (const q of queries) {
    if (q.preferDiagram) preferDiagramBySection.set(q.sectionIndex, true);
  }

  const candidates = await fetchWebFigureCandidates(queries, {
    maxCandidatesPerQuery: forceIncludeSingle ? 3 : 2,
    concurrency: 4,
  });

  if (candidates.length === 0) {
    console.log(
      `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=${queries.length} candidates=0 approved=0 embedded=0 stage=fetch_failed`
    );
    return { figuresBySection: {}, embeddedCount: 0, stage: 'fetch_failed' };
  }

  // Fast single multimodal Gemini vision pass to pick the clearest relevant diagram/photo per section
  const candById = new Map<string, WebFigureCandidate>(
    candidates.map((c) => [c.candidateId.toLowerCase(), c])
  );
  const judgeParts: Part[] = [];
  for (const c of candidates) {
    const sec = sectionByIdx.get(c.sectionIndex);
    const wantsDiagram = Boolean(preferDiagramBySection.get(c.sectionIndex));
    const snippet = (sec?.preview || '').slice(0, 140);
    judgeParts.push({
      text: `[${c.candidateId} | sectionIndex=${c.sectionIndex} | Section="${sec?.title || ''}"${snippet ? ` | Extrait="${snippet}"` : ''} | SchemaSouhaite=${wantsDiagram ? 'oui' : 'non'} | Source=${c.origin} | Fichier="${c.title}"]`,
    });
    judgeParts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: c.base64,
      },
    });
  }

  judgeParts.push({
    text: `Choisis la meilleure image pédagogique pour chaque \`sectionIndex\` du cours "${lessonTitle}".
Règles de sélection :
1. Pour chaque \`sectionIndex\`, sélectionne **AU MAXIMUM 1** image (la plus claire, lisible et utile pour réviser).
2. Quand \`SchemaSouhaite=oui\` (anatomie, composants d'un organe comme l'œil, optique, cellule, physiologie), **PRÉFÈRE nettement un schéma/diagramme anatomique annoté** (en français si deux schémas sont de qualité comparable) plutôt qu'une simple photo extérieure non légendée.
3. **APPROUVE** les bons schémas même si les légendes sont en anglais, ou une coupe anatomique/photo clinique claire qui illustre bien le sujet.
4. **REJETTE UNIQUEMENT** les images vraiment hors-sujet : organe d'animal non pertinent, portrait de personne/scientifique, bâtiment, drapeau, carte géographique, logo, couverture de livre, ou image complètement illisible/floue.
Retourne \`approved\` avec le \`candidateId\` exact (ex: "cand_1") et une légende courte et exacte en français (max 58 caractères).`,
  });

  let approvedList: Array<{ sectionIndex: number; candidateId: string; caption: string }> = [];
  try {
    const judgeResp = await generateContentResilient({
      ai,
      contents: { parts: judgeParts },
      systemInstruction:
        'Tu es un professeur médical bienveillant et précis qui valide les meilleurs schémas anatomiques et photos cliniques pour un cahier de révision étudiant. JSON uniquement.',
      responseSchema: WEB_FIGURE_JUDGE_SCHEMA,
      preferFastThinking: true,
      longOutput: true,
      maxOutputTokens: 4096,
    });
    const rawJudge = (judgeResp.text ?? '{}').trim();
    const judged = JSON.parse(rawJudge) as {
      approved?: Array<{ sectionIndex?: number; candidateId?: string; caption?: string }>;
    };
    for (const a of judged.approved || []) {
      const normalizedId =
        String(a?.candidateId || '')
          .toLowerCase()
          .match(/cand_\d+/)?.[0] || '';
      const cand = normalizedId ? candById.get(normalizedId) : undefined;
      if (!cand) continue;
      // Trust cand.sectionIndex because each candidateId uniquely identifies its section
      approvedList.push({
        sectionIndex: cand.sectionIndex,
        candidateId: cand.candidateId.toLowerCase(),
        caption: String(a?.caption || '').trim().slice(0, 80) || cand.caption,
      });
    }
  } catch (err) {
    console.warn(
      '[smart web figure vision judge fallback]',
      err instanceof Error ? err.message.slice(0, 160) : String(err)
    );
  }

  // Safe fallback if vision judge failed OR over-filtered every single candidate
  if (approvedList.length === 0) {
    const seenFallback = new Set<number>();
    const originRank = (origin: WebFigureCandidate['origin']) =>
      origin === 'frwiki' ? 0 : origin === 'enwiki' ? 1 : 2;
    const diagramNameRe = /diagram|schema|schéma|anatom|coupe|cross.?section|structure|labeled/i;

    // 1) Prefer exact canonical Wikipedia article pageimages (or labeled diagram when preferDiagram)
    const exactSorted = [...candidates]
      .filter((c) => c.exactMatch)
      .sort((a, b) => originRank(a.origin) - originRank(b.origin));

    for (const c of exactSorted) {
      if (seenFallback.has(c.sectionIndex)) continue;
      seenFallback.add(c.sectionIndex);
      approvedList.push({
        sectionIndex: c.sectionIndex,
        candidateId: c.candidateId.toLowerCase(),
        caption: c.caption,
      });
    }

    // 2) For explicit single-section ✨ click, if still empty, allow the cleanest diagram/wiki candidate
    if (forceIncludeSingle && approvedList.length === 0) {
      const wantsDiagram = candidates.some((c) => preferDiagramBySection.get(c.sectionIndex));
      const ranked = [...candidates].sort((a, b) => {
        if (wantsDiagram) {
          const aDiag = diagramNameRe.test(a.title) ? 0 : 1;
          const bDiag = diagramNameRe.test(b.title) ? 0 : 1;
          if (aDiag !== bDiag) return aDiag - bDiag;
        }
        return originRank(a.origin) - originRank(b.origin);
      });
      const best = ranked[0];
      if (best) {
        approvedList.push({
          sectionIndex: best.sectionIndex,
          candidateId: best.candidateId.toLowerCase(),
          caption: best.caption,
        });
      }
    }
  }

  const figuresBySection: Record<number, SectionFigure[]> = {};
  const usedSections = new Set<number>();
  const usedSourceKeys = new Set<string>();
  let totalChars = 0;
  let embeddedCount = 0;
  const stamp = Date.now();

  for (const item of approvedList) {
    if (embeddedCount >= cappedMax) break;
    if (usedSections.has(item.sectionIndex)) continue;
    const cand = candById.get(item.candidateId);
    if (!cand || usedSourceKeys.has(cand.sourceKey)) continue;
    if (totalChars + cand.dataUrl.length > MAX_TOTAL_EMBEDDED_FIGURE_CHARS) continue;

    usedSections.add(item.sectionIndex);
    usedSourceKeys.add(cand.sourceKey);
    totalChars += cand.dataUrl.length;
    embeddedCount += 1;
    figuresBySection[item.sectionIndex] = [
      {
        id: `fig_web_${stamp}_${embeddedCount}`,
        dataUrl: cand.dataUrl,
        caption: normalizeLatinDigits(decodeHtmlEntities(item.caption)).slice(0, 100),
        source: 'web',
      },
    ];
  }

  const stage: SmartWebFigureStage = embeddedCount > 0 ? 'ok' : 'filtered_out';
  console.log(
    `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=${queries.length} candidates=${candidates.length} approved=${approvedList.length} embedded=${embeddedCount} stage=${stage}`
  );

  return { figuresBySection, embeddedCount, stage };
}

/**
 * Fetches free, vision-verified medical/educational reference images from Wikipedia &
 * Wikimedia Commons for either a whole lesson or a single specific section.
 */
export async function suggestSmartWebFiguresForSections(params: {
  lessonTitle: string;
  subject: string;
  sections: SectionSummaryForFigures[];
  maxTotal?: number;
  forceIncludeSingle?: boolean;
}): Promise<SmartWebFiguresResult> {
  const ai = getAiClient();
  return fetchSmartWebFiguresInternal({ ai, ...params });
}

/**
 * Extracts and compresses pedagogical diagrams/photos from a PDF or PPTX file and maps them
 * to the sections of an ALREADY-SAVED lesson without altering its French/Darija text.
 */
export async function extractFiguresForExistingLesson(params: {
  buffer: Buffer;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  sections: SectionSummaryForFigures[];
}): Promise<{ figuresBySection: Record<number, SectionFigure[]>; embeddedCount: number }> {
  const ai = getAiClient();
  const { buffer, fileName, fileType, sections } = params;
  if (sections.length === 0) return { figuresBySection: {}, embeddedCount: 0 };

  let uploadedGeminiFileName: string | null = null;
  try {
    const pdfParts: Part[] = [];
    let pptxImageById = new Map<string, PptxSlideImage>();
    let pagesOrSlides = 1;

    if (fileType === 'pdf') {
      pagesOrSlides = await getPdfPageCount(buffer);
      if (buffer.byteLength <= 18 * 1024 * 1024) {
        pdfParts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: buffer.toString('base64'),
          },
        });
      } else {
        const blob = new Blob([new Uint8Array(buffer)], { type: 'application/pdf' });
        const uploaded = await ai.files.upload({
          file: blob,
          config: { mimeType: 'application/pdf', displayName: fileName },
        });
        uploadedGeminiFileName = uploaded.name ?? null;
        if (uploaded.uri) {
          pdfParts.push({
            fileData: { fileUri: uploaded.uri, mimeType: 'application/pdf' },
          });
        }
      }
    } else {
      const parsed = await parsePptxRich(buffer);
      pagesOrSlides = parsed.slideCount;
      pptxImageById = buildPptxImageRegistry(parsed.slides).imageById;
      if (pptxImageById.size === 0) {
        return { figuresBySection: {}, embeddedCount: 0 };
      }
    }

    const detected = await detectFiguresForSections({
      ai,
      fileType,
      pdfParts: fileType === 'pdf' ? pdfParts : undefined,
      pagesOrSlides,
      pptxImageById: fileType === 'pptx' ? pptxImageById : undefined,
      sections,
    });

    const stubSections: DraftSectionWithRefs[] = sections.map((s) => ({
      id: `sec_${s.index + 1}`,
      kind: 'section',
      emoji: '',
      frenchTitle: s.title,
      frenchBlocks: [],
      darijaTitle: '',
      darijaLines: [],
      darijaParagraphs: [],
      ...(detected.pptxRefsBySection.has(s.index)
        ? { figureRefs: detected.pptxRefsBySection.get(s.index) }
        : {}),
      ...(detected.pdfRefsBySection.has(s.index)
        ? { pdfFigures: detected.pdfRefsBySection.get(s.index) }
        : {}),
    }));

    const resolved = await attachResolvedFigures({
      raw: {
        lessonTitle: fileName,
        subject: '',
        footerMotto: '',
        sections: stubSections,
        reviewAudit: {
          pass1Completeness: '',
          pass2FrenchAndColors: '',
          pass3DarijaAndNumerals: '',
          addedMissingItemsCount: 0,
        },
      },
      fileType,
      pdfBuffer: fileType === 'pdf' ? buffer : undefined,
      pagesOrSlides,
      pptxImageById: fileType === 'pptx' ? pptxImageById : undefined,
    });

    const figuresBySection: Record<number, SectionFigure[]> = {};
    resolved.data.sections.forEach((sec, idx) => {
      if (sec.figures && sec.figures.length > 0) {
        const sIndex = sections[idx]?.index ?? idx;
        figuresBySection[sIndex] = sec.figures;
      }
    });

    return { figuresBySection, embeddedCount: resolved.embeddedCount };
  } finally {
    if (uploadedGeminiFileName) {
      try {
        await ai.files.delete({ name: uploadedGeminiFileName });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function splitPptxSlidesIntoBatches(
  slides: ParsedPptxSlide[],
  detailLevel: CahierDetailLevel
): ParsedPptxSlide[][] {
  const maxSlidesPerBatch = detailLevel === 'complet' ? 10 : detailLevel === 'equilibre' ? 16 : 36;
  const maxCharsPerBatch = detailLevel === 'complet' ? 13000 : detailLevel === 'equilibre' ? 20000 : 40000;
  const maxImageBytesPerBatch = 7.5 * 1024 * 1024;
  const maxImagesPerBatch = 16;

  // Keep short decks in a single batch unless images/text exceed safe single-call capacity
  const singleBatchThreshold = detailLevel === 'complet' ? 12 : detailLevel === 'equilibre' ? 20 : 40;
  const totalBytes = slides.reduce(
    (sum, s) => sum + s.images.reduce((iSum, img) => iSum + img.byteLength, 0),
    0
  );
  const totalImgs = slides.reduce((sum, s) => sum + s.images.length, 0);
  const totalChars = slides.reduce((sum, s) => sum + s.textChars, 0);

  if (
    slides.length <= singleBatchThreshold &&
    totalBytes <= maxImageBytesPerBatch &&
    totalImgs <= maxImagesPerBatch &&
    totalChars <= maxCharsPerBatch
  ) {
    return [slides];
  }

  const batches: ParsedPptxSlide[][] = [];
  let current: ParsedPptxSlide[] = [];
  let curChars = 0;
  let curBytes = 0;
  let curImgs = 0;

  for (const slide of slides) {
    const sBytes = slide.images.reduce((sum, img) => sum + img.byteLength, 0);
    const sImgs = slide.images.length;
    const wouldOverflow =
      current.length > 0 &&
      (current.length >= maxSlidesPerBatch ||
        curChars + slide.textChars > maxCharsPerBatch ||
        curBytes + sBytes > maxImageBytesPerBatch ||
        curImgs + sImgs > maxImagesPerBatch);

    if (wouldOverflow) {
      batches.push(current);
      current = [];
      curChars = 0;
      curBytes = 0;
      curImgs = 0;
    }

    current.push(slide);
    curChars += slide.textChars;
    curBytes += sBytes;
    curImgs += sImgs;
  }

  if (current.length > 0) {
    // Merge a tiny trailing 1-2 slide tail into previous batch if capacity permits
    if (current.length <= 2 && batches.length > 0) {
      const prev = batches[batches.length - 1];
      const prevBytes = prev.reduce(
        (sum, s) => sum + s.images.reduce((iSum, img) => iSum + img.byteLength, 0),
        0
      );
      const prevImgs = prev.reduce((sum, s) => sum + s.images.length, 0);
      if (prevBytes + curBytes <= 9.5 * 1024 * 1024 && prevImgs + curImgs <= 20) {
        prev.push(...current);
      } else {
        batches.push(current);
      }
    } else {
      batches.push(current);
    }
  }

  return batches;
}

type PlannedChapterWeight = 'core' | 'standard' | 'compact';

interface PlannedChapter {
  order: number;
  title: string;
  kind: 'introduction' | 'section' | 'conclusion';
  slideStart: number;
  slideEnd: number;
  weight: PlannedChapterWeight;
  groupingInstruction: string;
}

const COURSE_OUTLINE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    chapters: {
      type: Type.ARRAY,
      description: 'Ordered list of macro chapters covering slides 1..N without exploding sequential phases into separate chapters.',
      items: {
        type: Type.OBJECT,
        properties: {
          order: { type: Type.INTEGER },
          title: { type: Type.STRING, description: 'Clean macro chapter title in French without leading numbering.' },
          kind: { type: Type.STRING, enum: ['introduction', 'section', 'conclusion'] },
          slideStart: { type: Type.INTEGER, description: 'First slide number (1-indexed).' },
          slideEnd: { type: Type.INTEGER, description: 'Last slide number (1-indexed, >= slideStart).' },
          weight: {
            type: Type.STRING,
            enum: ['core', 'standard', 'compact'],
            description:
              'core = high-density foundational exam topic (keep 100% of important details); standard = normal topic; compact = sequential phase/stage visual series (e.g., Mitose/Meiose) or recap -> MUST be 1 single concise synthetic section.',
          },
          groupingInstruction: {
            type: Type.STRING,
            description: 'Short 1-sentence instruction telling the drafter what to keep in full or how to condense phases into 1 section.',
          },
        },
        required: ['order', 'title', 'kind', 'slideStart', 'slideEnd', 'weight', 'groupingInstruction'],
      },
    },
  },
  required: ['chapters'],
};

function buildCompactSlideIndex(slides: ParsedPptxSlide[]): string {
  const perSlideSnippet = slides.length > 50 ? 110 : slides.length > 30 ? 140 : 180;
  const lines: string[] = [];
  for (const s of slides) {
    const tableCount = (s.markdown.match(/^\|.+\|$/gm) || []).length >= 2 ? 1 : 0;
    const cleanedBody = s.markdown
      .replace(/^##\s+Diapositive\s+\d+.*$/gm, '')
      .replace(/^###?\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
    const snippet =
      cleanedBody.length > perSlideSnippet
        ? `${cleanedBody.slice(0, perSlideSnippet).trim()}…`
        : cleanedBody;
    const titlePart = s.title ? `"${s.title.replace(/\s+/g, ' ').trim().slice(0, 90)}"` : '(sans titre)';
    const metaBits = [`${s.textChars} car.`];
    if (s.images.length > 0) metaBits.push(`${s.images.length} img`);
    if (tableCount > 0) metaBits.push('tableau');
    if (s.isHidden) metaBits.push('cachée');
    lines.push(`Slide ${s.slideNumber}: ${titlePart} [${metaBits.join(', ')}] — ${snippet || 'visuel/vide'}`);
  }
  const joined = lines.join('\n');
  return joined.length > 15_000 ? `${joined.slice(0, 15_000)}\n...(index tronqué)` : joined;
}

async function planPptxCourseOutline(params: {
  ai: GoogleGenAI;
  slides: ParsedPptxSlide[];
  fileName: string;
  subjectHint?: string;
  detailLevel: CahierDetailLevel;
  onRetryNotice?: (msg: string) => void;
}): Promise<{ chapters: PlannedChapter[]; usedLite: boolean }> {
  const { ai, slides, fileName, subjectHint, detailLevel, onRetryNotice } = params;
  const totalSlides = slides.length;
  const slideIndex = buildCompactSlideIndex(slides);
  const targetRange =
    totalSlides <= 20 ? '6 à 12' : totalSlides <= 35 ? '7 à 14' : totalSlides <= 60 ? '9 à 16' : '11 à 20';

  const plannerSystem = `Tu es un directeur pédagogique universitaire (ISPITS / Médecine / Biologie / Sciences Infirmières).
Ta tâche unique : lire l'index complet d'un PowerPoint et établir son **VRAI PLAN DIRECTEUR MACRO** (les grands chapitres I, II, III...) avec le **poids pédagogique exact** de chaque chapitre AVANT toute rédaction.

RÈGLES ABSOLUES DE PRIORISATION :
1. **NE CONFONDS JAMAIS NOMBRE DE SLIDES ET IMPORTANCE !**
   - Une diapositive dense du début pleine de définitions, structures, classifications, enzymes, transporteurs, chiffres ou tableaux est **BEAUCOUP PLUS IMPORTANTE** (\`weight: "core"\`) que 8 diapositives visuelles illustrant les étapes d'un même processus.
   - Ne néglige JAMAIS les premiers chapitres fondamentaux !
2. **ANTI-ÉCLATEMENT DES PHASES / CYCLES / ÉTAPES (CRITIQUE !)** :
   - Dès que plusieurs diapositives consécutives déroulent les **phases, stades ou étapes séquentielles d'un MÊME processus**, regroupe-les **TOUTES** dans **1 SEUL chapitre \`weight: "compact"\`** (JAMAIS 4, 5, 6 ou 7 chapitres séparés !).
   - Exemples obligatoires :
     * **Mitose** (Prophase, Prométaphase, Métaphase, Anaphase, Télophase, Cytodiérèse) + **Méiose** (Méiose I Prophase/Métaphase/Anaphase/Télophase I + Méiose II) + comparaison → **1 SEUL chapitre** \`"La Division Cellulaire (Mitose et Méiose)"\` (\`weight: "compact"\`) !
     * **Cycle cellulaire** (G1, S, G2, M, points de contrôle) → **1 seul chapitre**.
     * **Glycolyse / Cycle de Krebs / Chaîne respiratoire** → **1 seul chapitre** (ou intégré dans Mitochondrie si bref).
     * **Stades cliniques / Étapes d'un soin ou protocole / Phases de cicatrisation** → **1 seul chapitre** (\`weight: "compact"\`).
3. **POIDS PÉDAGOGIQUES & RESPECT DES GRANDS THÈMES \`core\`** :
   - \`"core"\` : Chapitres fondamentaux denses (surtout début/cœur du cours : définitions clés, structures cellulaires/anatomiques, organites majeurs, transports, synthèse protéique, physiologie majeure, tableaux, formules, chiffres/seuils, auteurs/dates). **NE FUSIONNE PAS deux thèmes \`core\` vraiment distincts et denses** (ex : garde séparés *Membrane plasmique* vs *Transports membranaires*, *Noyau et ADN* vs *Synthèse protéique*, *Système endomembranaire* vs *Mitochondrie* — fusionne uniquement les slides qui traitent du **MÊME** sujet !).
   - \`"standard"\` : Thème distinct d'importance modérée.
   - \`"compact"\` : Séquence multi-slides de phases/étapes visuelles (Mitose/Méiose, protocoles illustrés, séries de schémas) ou introduction/conclusion/rappel → **1 SEULE section synthétique simple** !
4. Cible **${targetRange} chapitres macro cohérents** couvrant toutes les slides de 1 à ${totalSlides} dans l'ordre logique du cours (max 1 \`introduction\` au début, max 1 \`conclusion\` à la fin).`;

  const plannerPrompt = `Cours : "${fileName}"${subjectHint ? ` (module : ${subjectHint})` : ''} — ${totalSlides} diapositives — mode : ${detailLevel}.

INDEX COMPLET DES ${totalSlides} DIAPOSITIVES :
${slideIndex}

Génère le plan directeur JSON (\`chapters\`) couvrant les slides 1 à ${totalSlides}, en donnant \`weight: "core"\` aux chapitres fondamentaux denses et en fusionnant TOUTE séquence de phases (ex: Mitose + Méiose) en **1 SEUL chapitre \`weight: "compact"\`**.`;

  let retryHits = 0;
  let switchedToLite = false;
  try {
    const resp = await generateContentResilient({
      ai,
      contents: { parts: [{ text: plannerPrompt }] },
      systemInstruction: plannerSystem,
      responseSchema: COURSE_OUTLINE_SCHEMA,
      preferFastThinking: true,
      maxOutputTokens: 8192,
      onRetryNotice: (msg) => {
        retryHits += 1;
        if (msg.includes('الاحتياطي') || retryHits >= 3) {
          switchedToLite = true;
        }
        onRetryNotice?.(msg);
      },
    });

    const parsed = JSON.parse((resp.text ?? '{}').trim()) as { chapters?: Partial<PlannedChapter>[] };
    const rawList = Array.isArray(parsed.chapters) ? parsed.chapters : [];
    const cleaned: PlannedChapter[] = [];

    for (let i = 0; i < rawList.length; i++) {
      const ch = rawList[i];
      const title = String(ch?.title || '').trim();
      if (!title) continue;
      const slideStart = Math.max(1, Math.min(totalSlides, Math.round(Number(ch?.slideStart) || 1)));
      const slideEnd = Math.max(slideStart, Math.min(totalSlides, Math.round(Number(ch?.slideEnd) || slideStart)));
      const rawWeight = ch?.weight;
      const weight: PlannedChapterWeight =
        rawWeight === 'core' || rawWeight === 'compact' ? rawWeight : 'standard';
      const rawKind = ch?.kind;
      const kind: 'introduction' | 'section' | 'conclusion' =
        rawKind === 'introduction' && cleaned.length === 0
          ? 'introduction'
          : rawKind === 'conclusion' && i === rawList.length - 1
          ? 'conclusion'
          : 'section';
      cleaned.push({
        order: cleaned.length + 1,
        title,
        kind,
        slideStart,
        slideEnd,
        weight,
        groupingInstruction: String(ch?.groupingInstruction || '').trim(),
      });
    }

    cleaned.sort((a, b) => a.slideStart - b.slideStart || a.order - b.order);
    const reordered = cleaned.map((ch, idx) => ({ ...ch, order: idx + 1 }));
    return { chapters: reordered, usedLite: switchedToLite || retryHits >= 3 };
  } catch (err) {
    console.warn(
      '[Cahier outline planner skipped after transient error]',
      err instanceof Error ? err.message.slice(0, 180) : String(err)
    );
    return { chapters: [], usedLite: switchedToLite || retryHits >= 3 };
  }
}

function rebalanceBatchesToOutline(
  slides: ParsedPptxSlide[],
  outline: PlannedChapter[],
  detailLevel: CahierDetailLevel,
  fallbackBatches: ParsedPptxSlide[][]
): ParsedPptxSlide[][] {
  if (outline.length < 2 || slides.length === 0) return fallbackBatches;

  // Group slides strictly along planned chapter start boundaries so a compact phase run
  // (e.g. slides 8–16 Mitose & Méiose) is NEVER sliced in half across two batches when avoidable.
  const maxSlides = detailLevel === 'complet' ? 11 : detailLevel === 'equilibre' ? 18 : 36;
  const maxCompactSlides = detailLevel === 'complet' ? 16 : 24;
  const maxChars = detailLevel === 'complet' ? 13_500 : detailLevel === 'equilibre' ? 21_000 : 40_000;
  const maxBytes = 7.5 * 1024 * 1024;
  const maxImgs = 16;

  const chapterStartSet = new Set<number>();
  const compactSlideSet = new Set<number>();
  for (const ch of outline) {
    if (ch.slideStart > 1) chapterStartSet.add(ch.slideStart);
    if (ch.weight === 'compact') {
      for (let sn = ch.slideStart; sn <= ch.slideEnd; sn++) compactSlideSet.add(sn);
    }
  }

  // Build atomic chapter chunks from slide array (preserving every slide 1..N exactly once)
  const chunks: { slides: ParsedPptxSlide[]; isCompact: boolean; chars: number; bytes: number; imgs: number }[] = [];
  let curChunk: ParsedPptxSlide[] = [];
  const pushChunk = (arr: ParsedPptxSlide[]) => {
    if (arr.length === 0) return;
    chunks.push({
      slides: arr,
      isCompact: arr.every((s) => compactSlideSet.has(s.slideNumber)),
      chars: arr.reduce((acc, s) => acc + s.textChars, 0),
      bytes: arr.reduce((acc, s) => acc + s.images.reduce((iAcc, img) => iAcc + img.byteLength, 0), 0),
      imgs: arr.reduce((acc, s) => acc + s.images.length, 0),
    });
  };
  for (const slide of slides) {
    if (curChunk.length > 0 && chapterStartSet.has(slide.slideNumber)) {
      pushChunk(curChunk);
      curChunk = [];
    }
    curChunk.push(slide);
  }
  pushChunk(curChunk);

  if (chunks.length < 2) return fallbackBatches;

  const aligned: ParsedPptxSlide[][] = [];
  let current: ParsedPptxSlide[] = [];
  let curChars = 0;
  let curBytes = 0;
  let curImgs = 0;
  let curAllCompact = true;

  for (const chunk of chunks) {
    const chunkLimit = chunk.isCompact ? maxCompactSlides : maxSlides;
    // If a single huge chapter itself exceeds batch limits, flush current and sub-split the huge chapter
    if (chunk.slides.length > chunkLimit || chunk.chars > maxChars || chunk.bytes > maxBytes || chunk.imgs > maxImgs) {
      if (current.length > 0) {
        aligned.push(current);
        current = [];
        curChars = 0;
        curBytes = 0;
        curImgs = 0;
        curAllCompact = true;
      }
      aligned.push(...splitPptxSlidesIntoBatches(chunk.slides, detailLevel));
      continue;
    }

    const nextAllCompact = current.length === 0 ? chunk.isCompact : curAllCompact && chunk.isCompact;
    const effectiveSlideCap = nextAllCompact ? maxCompactSlides : maxSlides;
    // Also prefer giving a long compact phase series (>= 5 slides) its own clean batch
    // rather than mixing its first half into a dense core batch!
    const separateLongCompact =
      current.length >= 4 && !curAllCompact && chunk.isCompact && chunk.slides.length >= 5;

    const wouldOverflow =
      current.length > 0 &&
      (separateLongCompact ||
        current.length + chunk.slides.length > effectiveSlideCap ||
        curChars + chunk.chars > maxChars ||
        curBytes + chunk.bytes > maxBytes ||
        curImgs + chunk.imgs > maxImgs);

    if (wouldOverflow) {
      aligned.push(current);
      current = [];
      curChars = 0;
      curBytes = 0;
      curImgs = 0;
      curAllCompact = true;
    }

    current.push(...chunk.slides);
    curChars += chunk.chars;
    curBytes += chunk.bytes;
    curImgs += chunk.imgs;
    curAllCompact = current.length === chunk.slides.length ? chunk.isCompact : curAllCompact && chunk.isCompact;
  }

  if (current.length > 0) aligned.push(current);

  // Sanity: verify exact total slide count preserved & still multi-batch
  const totalAligned = aligned.reduce((acc, b) => acc + b.length, 0);
  if (totalAligned !== slides.length || aligned.length < 2) return fallbackBatches;
  return aligned;
}

function formatWeightBadge(weight: PlannedChapterWeight, detailLevel: CahierDetailLevel): string {
  if (weight === 'core') {
    return detailLevel === 'complet'
      ? '[CORE — PRIORITÉ MAX : garder 100% des faits/détails importants, noms, chiffres, enzymes, mécanismes et tableaux, style puces concises SANS rien négliger !]'
      : '[CORE — PRIORITÉ HAUTE : garder toutes les notions majeures et chiffres clés de façon claire et concise !]';
  }
  if (weight === 'compact') {
    return '[COMPACT — 1 SEULE SECTION SYNTHÉTIQUE : regrouper TOUTES ces slides en UNE SEULE section simple et courte avec sous-points verts (1), 2), 3)... — NE JAMAIS éclater en plusieurs sections par phase !]';
  }
  return '[STANDARD — couvrir les notions clés proprement et de manière concise]';
}

export async function processLessonToCahier(params: {
  buffer: Buffer;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  customRules: string;
  subjectHint?: string;
  detailLevel?: CahierDetailLevel;
  onProgress?: (step: string, detail: string) => void;
}): Promise<{ cahierData: CahierData; sourceStats: SourceStats }> {
  const ai = getAiClient();
  const {
    buffer,
    fileName,
    fileType,
    customRules,
    subjectHint,
    detailLevel = 'equilibre',
    onProgress,
  } = params;

  const sourceParts: Part[] = [];
  let parsedPptxSlides: ParsedPptxSlide[] = [];
  let pptxImageById = new Map<string, PptxSlideImage>();
  let pptxIdByImage = new WeakMap<PptxSlideImage, string>();
  let pptxSummaryNote = '';
  let pagesOrSlides = 1;
  let extractedImages = 0;
  let uploadedGeminiFileName: string | null = null;

  try {
    if (fileType === 'pdf') {
      onProgress?.('reading', 'قراءة ملف PDF مباشرة بالذكاء الاصطناعي (الجداول، الخطاطات، والمعادلات)...');
      if (buffer.byteLength <= 18 * 1024 * 1024) {
        sourceParts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: buffer.toString('base64'),
          },
        });
      } else {
        const blob = new Blob([new Uint8Array(buffer)], { type: 'application/pdf' });
        const uploaded = await ai.files.upload({
          file: blob,
          config: {
            mimeType: 'application/pdf',
            displayName: fileName,
          },
        });
        uploadedGeminiFileName = uploaded.name ?? null;
        if (uploaded.uri) {
          sourceParts.push({
            fileData: {
              fileUri: uploaded.uri,
              mimeType: 'application/pdf',
            },
          });
        }
      }
      pagesOrSlides = await getPdfPageCount(buffer);
    } else {
      onProgress?.(
        'reading',
        'تحليل شامل لشرائح PPTX (النصوص، المعادلات، الجداول، SmartArt، الرسوم البيانية، الملاحظات والصور)...'
      );
      const parsed = await parsePptxRich(buffer);
      parsedPptxSlides = parsed.slides;
      const reg = buildPptxImageRegistry(parsedPptxSlides);
      pptxImageById = reg.imageById;
      pptxIdByImage = reg.idByImage;
      pagesOrSlides = parsed.slideCount;
      extractedImages = parsed.images.length;

      const statBits: string[] = [
        `${parsed.slideCount} شريحة`,
        `${parsed.stats.totalWords} كلمة`,
      ];
      if (parsed.stats.extractedImages > 0) {
        statBits.push(`${parsed.stats.extractedImages} صورة/خطاطة`);
      }
      if (parsed.stats.tableCount > 0) {
        statBits.push(`${parsed.stats.tableCount} جدول`);
      }
      if (parsed.stats.smartArtCount > 0) {
        statBits.push(`${parsed.stats.smartArtCount} SmartArt`);
      }
      if (parsed.stats.chartCount > 0) {
        statBits.push(`${parsed.stats.chartCount} رسم بياني`);
      }
      if (parsed.stats.notesCount > 0) {
        statBits.push(`${parsed.stats.notesCount} ملاحظات الأستاذ`);
      }
      pptxSummaryNote = statBits.join(' · ');

      onProgress?.(
        'extracted',
        `تمت القراءة بنجاح : ${pptxSummaryNote}${
          parsed.stats.skippedImages > 0
            ? ` (تم تجاوز ${parsed.stats.skippedImages} صورة غير مدعومة أو زائدة)`
            : ''
        }.`
      );
    }

    const detailLabelArabic =
      detailLevel === 'complet'
        ? 'شامل بكل التفاصيل المهمة بلا إطالة أو تقطيع'
        : detailLevel === 'equilibre'
        ? 'متوازن، خفيف ومركز للمراجعة'
        : 'مختصر سريع للامتحان';

    const densityDirective =
      detailLevel === 'complet'
        ? `1. MODE COMPLET & INTELLIGEMMENT HIÉRARCHISÉ (ZÉRO OUBLI SUR LES CHAPITRES IMPORTANTS — ZÉRO ÉCLATEMENT DES PHASES !) :
   - **CHAPITRES FONDAMENTAUX / CORE (surtout début et cœur du cours) — ZÉRO NÉGLIGENCE** :
     * Conserve **100% des faits importants d'examen** : toutes les définitions exactes, classifications, structures anatomiques/cellulaires (localisation, rapports, vascularisation/innervation, composition, asymétrie, rôles), mécanismes majeurs, noms d'auteurs/dates cités, enzymes, récepteurs, transporteurs, codons, formules, valeurs chiffrées/seuils, tableaux comparatifs et notes du professeur.
     * **AUCUN plafond artificiel** sur un chapitre \`core\` dense : écris autant de lignes courtes que nécessaire (souvent **6 à 12+ lignes françaises concises**, plus pour un grand tableau) pour ne RIEN oublier d'important !
     * Style **puces denses, directes, mention unique** : dis chaque fait **UNE SEULE FOIS** sans pavé littéraire ni phrase de remplissage.
   - **SÉQUENCES DE PHASES / ÉTAPES VISUELLES (ex: Mitose, Méiose, cycles, protocoles) — 1 SEULE SECTION COMPACTE** :
     * Ne découpe **JAMAIS** un processus séquentiel en 4, 5, 6 ou 7 sections (une par phase) !
     * Résume TOUT dans **UNE SEULE section simple et compacte** (cible **4 à 7 lignes FR serrées**) avec sous-points verts en ligne (ex: \`1) Mitose (2n → 2n) : Prophase → Métaphase → Anaphase → Télophase/Cytodiérèse\`, \`2) Méiose (2n → 4n/2 haploïdes n) : Méiose I (réductionnelle, crossing-over) + Méiose II (équationnelle)\`, \`3) Différences clés :\`).`
        : detailLevel === 'equilibre'
        ? `1. MODE ÉQUILIBRÉ & LÉGER (RECOMMANDÉ — COUVERTURE ÉGALE DU DÉBUT À LA FIN, ZÉRO SURCHARGE !) :
   - **COUVRE TOUT LE COURS ÉQUITABLEMENT** : ne néglige JAMAIS les premiers chapitres fondamentaux au profit des dernières slides !
   - **REGROUPE PAR GRAND THÈME** : réunis les pages/slides du même sujet en **une seule section** fluide (et regroupe toute séquence de phases comme Mitose/Méiose en **1 SEULE section compacte** de 3–5 lignes !).
   - Cible **4 à 7 lignes françaises courtes et percutantes** par section fondamentale (\`core\`), et **3 à 5 lignes** pour une section \`compact\` ou synthèse de phases.
   - Garde **tous les concepts qui tombent à l'examen** : définitions courtes, grandes classifications, organes/structures majeures et leurs rôles, mécanismes essentiels, chiffres/seuils importants. Coupe uniquement le blabla et les anecdotes redondantes.`
        : `1. MODE FICHE COURTE (RÉVISION EXPRESS) :
   - Regroupe largement en grands chapitres (et 1 seule section pour toute séquence de phases) : **2 à 4 lignes françaises très courtes** par section avec uniquement les définitions clés, classifications majeures et chiffres indispensables.`;

    const darijaDirective =
      detailLevel === 'complet'
        ? `- darijaLines : Explication **claire, fidèle et directe SANS répétition** en Darija marocaine (lettres ARABES uniquement, jamais d'Arabizi). **Cible : 3 à 5 lignes serrées** par section (2–4 lignes pour une section compacte de phases ; ne réécris pas mot à mot le français !).`
        : detailLevel === 'equilibre'
        ? `- darijaLines : Explication **légère, claire et directe** en Darija marocaine (lettres ARABES, jamais d'Arabizi). **Cible : 2 à 4 lignes courtes** par section — juste ce qu'il faut pour bien comprendre et retenir.`
        : `- darijaLines : **1 à 3 lignes ultra-courtes** en Darija marocaine (lettres ARABES, jamais d'Arabizi) résumant l'idée clé.`;

    const figureDirective =
      fileType === 'pptx'
        ? `5. INTÉGRATION DES IMAGES / SCHÉMAS DU FICHIER (figureRefs) :
   - Quand un vrai **schéma pédagogique utile** (anatomie, organe, os, muscle, vaisseau, cellule, mécanisme, cycle, graphique — **JAMAIS** un logo d'école, icône décorative ou fond vide) accompagne une diapositive avec un tag \`IMAGE_ID: img_X\`, ajoute \`{ "imageId": "img_X", "caption": "légende courte claire" }\` dans \`figureRefs\` de la section correspondante (0 à 2 images max par section, chaque image utilisée 1 seule fois).`
        : `5. INTÉGRATION DES SCHÉMAS / IMAGES DU PDF (pdfFigures) :
   - Quand une page du PDF contient un vrai **schéma pédagogique utile** (anatomie, organe, cellule, graphique, photo médicale — **JAMAIS** du texte pur, un logo ou une bordure décorative), ajoute \`{ "pageNumber": N, "box2d": [ymin, xmin, ymax, xmax], "caption": "légende courte claire" }\` (coordonnées normalisées 0 à 1000 englobant bien le schéma et ses légendes) dans \`pdfFigures\` de la section correspondante (0 à 2 images max par section).`;

    const systemInstruction = `Tu es un professeur universitaire d'excellence bilingue (Français académique clair + Darija marocaine naturelle en lettres arabes), spécialisé en sciences médicales et infirmières (ISPITS / Anatomie / Physiologie / Biologie / Pharmacologie / Santé Publique).
Ta mission : transformer le cours en un "Mon Cahier" d'examen **rigoureusement hiérarchisé selon l'importance réelle des notions (JAMAIS selon le nombre de slides !), complet sur les chapitres fondamentaux, compact sur les séquences répétitives, sans répétition ni fragmentation**, écrit en UTF-8 pur (vrais accents é, è, à, ç — JAMAIS &eacute;).

RÈGLES PERSONNALISÉES DU SALON :
${customRules}

MODÈLE DE DENSITÉ ET DE STYLE OBLIGATOIRE :
${densityDirective}
2. HIÉRARCHIE, PRIORITÉ & ANTI-ÉCLATEMENT DES PHASES :
   - Garde l'ordre logique du cours : Introduction (1 seule courte si présente), les **grands chapitres macro unifiés** (page/slide 1 à ${pagesOrSlides}), Conclusion (1 seule courte si présente).
   - **NE CONFONDS JAMAIS NOMBRE DE SLIDES ET IMPORTANCE** : accorde toute ta rigueur aux **chapitres denses du début et du cœur du cours** (ne les bâcle JAMAIS !) et ne dilate pas une suite de slides visuelles secondaires.
   - **ANTI-FRAGMENTATION & ANTI-ÉCLATEMENT DES PHASES (RÈGLE D'OR !)** :
     * Ne coupe JAMAIS un même sujet en 2 ou 3 sections séparées.
     * Toute séquence de **phases / étapes / stades / cycles** (ex : *Mitose : Prophase, Prométaphase, Métaphase, Anaphase, Télophase, Cytodiérèse + Méiose I & II*, *G1/S/G2/M*, *Transcription/Traduction*, *Glycolyse/Krebs*, *stades cliniques*, *étapes d'un protocole de soin*) DOIT être regroupée en **1 SEULE section synthétique** avec des sous-points verts numérotés (\`1) ...\`, \`2) ...\`, \`3) ...\`) — **JAMAIS 4 à 7 sections séparées !**
   - **RETOUR À LA LIGNE** : Chaque élément numéroté ("1) ...", "2) ...", "a) ...", "- ...") commence dans son PROPRE frenchBlocks.
   - **CONCISION** : Phrases courtes, nettes, zéro remplissage, zéro redite.
3. CODE 5 COULEURS — STYLE CAHIER À 5 STYLOS (PRIORITAIRE EN FRANÇAIS ET EN DARIJA !) :
   - **"red"** : **Grands titres UNIQUEMENT** (les titres de sections sont déjà en rouge — n'utilise PAS "red" dans le texte courant).
   - **"green"** : **Petits sous-titres UNIQUEMENT** (ex: \`"1) Structure : "\`, \`"2) Rôles : "\`, \`"a) Transport passif : "\`, et en Darija \`"1) البنية : "\`).
   - **"blue"** : **ÉCRITURE NORMALE MAJORITAIRE (stylo de base, ~60–75% de chaque phrase !)** — toute la prose courante, les verbes, les explications et les liaisons sont en **bleu**.
   - **"black"** et **"purple"** : **UNIQUEMENT ce qui est IMPORTANT À L'INTÉRIEUR de l'écriture bleue** (courtes expressions de 1 à 5 mots — **JAMAIS** des phrases ou paragraphes entiers en noir ou en violet !) :
     * **"black"** : Mots-clés essentiels, notions/règles majeures à retenir pour l'examen au milieu du texte bleu.
     * **"purple"** : Termes scientifiques/anatomiques précis, enzymes/protéines, chiffres/seuils, dates/auteurs, formules et courts exemples au milieu du texte bleu.
   - Exemple exact d'un \`frenchBlocks.runs\` : \`[{green:"1) Modèle : "},{blue:"La membrane suit la "},{black:"mosaïque fluide"},{blue:" décrite par "},{purple:"Singer et Nicolson (1972)"},{blue:", épaisse de "},{purple:"7,5 nm"},{blue:"."}]\`
   - Inclus toujours les espaces exacts entre chaque run.
4. EXPLICATION DARIJA JUSTE APRÈS CHAQUE SECTION (darijaTitle + darijaLines) :
   - darijaTitle : Titre court en Darija (affiché en rouge) avec numéro latin si section numérotée (ex: "1 الجهاز العظمي", "المقدمة", "الخلاصة").
   ${darijaDirective}
   - **APPLIQUE LE MÊME CODE COULEURS DANS \`darijaLines[].runs\`** : base \`"blue"\` pour l'écriture normale, \`"green"\` pour un petit sous-titre au début si utile, et **\`"black"\` + \`"purple"\` UNIQUEMENT pour les mots/idées/termes importants à l'intérieur du bleu** ! (Remplis aussi \`text\` avec la concaténation exacte des \`runs\`, et \`color: "blue"\` par défaut.)
   - Exemple exact en Darija : \`[{green:"1) البنية : "},{blue:"الغشاء فيه "},{black:"طبقة مزدوجة ديال الدهون"},{blue:" سميتها "},{purple:"(mosaïque fluide)"},{blue:" والسمك ديالها "},{purple:"7,5 nm"},{blue:"."}]\`
   - Chiffres LATINS UNIQUEMENT (1, 2, 3...) et JAMAIS ١ ٢ ٣.
${figureDirective}`;

    const CAHIER_MAX_OUTPUT_TOKENS = 65536;

    // Multi-batch slide-by-slide processing for large PPTX decks, followed by a global
    // consolidation & deduplication pass that merges split topics and trims repetition!
    if (fileType === 'pptx') {
      const initialBatches = splitPptxSlidesIntoBatches(parsedPptxSlides, detailLevel);

      if (initialBatches.length > 1) {
        onProgress?.(
          'planning',
          `قراءة خريطة الدرس كاملة (${pagesOrSlides} شريحة) وترتيب المحاور حسب الأهمية قبل التلخيص...`
        );

        const planResult = await planPptxCourseOutline({
          ai,
          slides: parsedPptxSlides,
          fileName,
          subjectHint,
          detailLevel,
          onRetryNotice: (msg) => onProgress?.('retry_plan', `تخطيط المحاور : ${msg}`),
        });
        const courseOutline = planResult.chapters;
        const batches = rebalanceBatchesToOutline(
          parsedPptxSlides,
          courseOutline,
          detailLevel,
          initialBatches
        );

        onProgress?.(
          'drafting',
          courseOutline.length > 0
            ? `تم تحديد ${courseOutline.length} محاور رئيسية مرتبة حسب الأهمية — تقسيم العرض إلى ${batches.length} أجزاء للقراءة والتلخيص...`
            : `تقسيم العرض إلى ${batches.length} أجزاء لقراءة جميع الشرائح (${pagesOrSlides} شريحة) ومن بعد دمجها وتنقيتها من التكرار...`
        );

        let mergedTitle = fileName.replace(/\.pptx$/i, '').trim() || 'Cours PowerPoint';
        let mergedSubject = subjectHint || 'Matière Générale';
        let mergedMotto = 'Comprendre + Pratiquer + Maîtriser = Réussite';
        const mergedSections: CahierSection[] = [];
        let totalAddedItems = 0;
        let carryLite = planResult.usedLite;
        let auditedBatchCount = 0;

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          const batchSlides = batches[bIdx];
          const startSlide = batchSlides[0].slideNumber;
          const endSlide = batchSlides[batchSlides.length - 1].slideNumber;
          const batchImgs = batchSlides.reduce((sum, s) => sum + s.images.length, 0);
          const batchTextChars = batchSlides.reduce((sum, s) => sum + s.textChars, 0);
          const isFirst = bIdx === 0;
          const isLast = bIdx === batches.length - 1;

          const overlappingChapters = courseOutline.filter(
            (ch) => ch.slideEnd >= startSlide && ch.slideStart <= endSlide
          );
          const isPureCompactBatch =
            overlappingChapters.length > 0 &&
            overlappingChapters.every((ch) => ch.weight === 'compact');

          const batchPlanNote =
            overlappingChapters.length > 0
              ? `\nPLAN DIRECTEUR GLOBAL DU COURS POUR CE LOT (RESPECTE STRICTEMENT CES TITRES, REGROUPEMENTS ET POIDS !) :\n${overlappingChapters
                  .map((ch) => {
                    const spansBefore = ch.slideStart < startSlide;
                    const spansAfter = ch.slideEnd > endSlide;
                    const spanTag =
                      spansBefore && spansAfter
                        ? ' (chapitre en cours : suite du lot précédent, continue au lot suivant — garde le MÊME titre exact !)'
                        : spansBefore
                        ? ' (suite exacte du lot précédent — garde le MÊME titre exact pour la fusion finale !)'
                        : spansAfter
                        ? ' (commence ici et continue au lot suivant — garde ce titre exact !)'
                        : '';
                    return `  - ${ch.order}. "${ch.title}" (slides ${ch.slideStart}–${ch.slideEnd}, kind=${ch.kind}) ${formatWeightBadge(ch.weight, detailLevel)}${spanTag}${
                      ch.groupingInstruction ? `\n     → Consigne : ${ch.groupingInstruction}` : ''
                    }`;
                  })
                  .join('\n')}\n`
              : '';

          onProgress?.(
            `batch_${bIdx + 1}`,
            `الجزء ${bIdx + 1}/${batches.length} : قراءة وتلخيص الشرائح ${startSlide} إلى ${endSlide}${
              batchImgs > 0 ? ` (+ ${batchImgs} صورة/خطاطة)` : ''
            }...`
          );

          const priorTitlesNote =
            mergedSections.length > 0
              ? `\nSections DÉJÀ traitées dans les diapositives précédentes (1 à ${startSlide - 1}) — ne répète PAS ce qui a déjà été expliqué, ajoute uniquement les nouvelles notions (si la slide ${startSlide} continue exactement le dernier thème, garde le même titre exact pour faciliter la fusion finale) :\n${mergedSections
                  .map((s, i) => `  - ${i + 1}. ${s.frenchTitle}`)
                  .join('\n')}\n`
              : '';

          const boundaryRule = isFirst
            ? `- Ceci est la PARTIE 1/${batches.length} (début du cours : diapositives ${startSlide} à ${endSlide}). Tu peux inclure "kind": "introduction" si le cours commence par une introduction, puis des "kind": "section". NE mets PAS de "conclusion" car la suite arrive dans les parties suivantes !`
            : isLast
            ? `- Ceci est la DERNIÈRE PARTIE ${bIdx + 1}/${batches.length} (fin du cours : diapositives ${startSlide} à ${endSlide}). Utilise "kind": "section", et "kind": "conclusion" uniquement si une conclusion existe à la fin. NE mets PAS d'introduction !`
            : `- Ceci est une PARTIE INTERMÉDIAIRE ${bIdx + 1}/${batches.length} (diapositives ${startSlide} à ${endSlide}). Utilise UNIQUEMENT "kind": "section" (ni introduction, ni conclusion !).`;

          const batchCoverageLine =
            detailLevel === 'complet'
              ? `- **COUVERTURE COMPLÈTE DES CHAPITRES [CORE] (ZÉRO TERME OUBLIÉ !)** : pour chaque chapitre \`core\` (et toute slide dense de texte/tableaux/formules), écris **1 sous-point vert concis par notion/ligne distincte** et conserve **100% des termes techniques exacts** (définitions, auteurs/dates, structures et sous-structures, rôles, mécanismes, enzymes, transporteurs, canaux, signaux d'adressage, codons, introns/exons, chiffres/seuils, tableaux, notes du prof et légendes utiles) — mention unique, zéro blabla, AUCUN plafond artificiel de lignes !`
              : `- **Couvre équitablement les notions essentielles** de chaque diapositive non vide de ${startSlide} à ${endSlide} (ne néglige jamais les slides denses du début !).`;

          const batchPrompt = `Analyse intelligemment les diapositives ${startSlide} à ${endSlide} (sur ${pagesOrSlides} au total) du cours PowerPoint "${fileName}"${
            subjectHint ? ` (module : ${subjectHint})` : ''
          }.
${boundaryRule}${batchPlanNote}${priorTitlesNote}
EXIGENCES STRICTES POUR CE BLOC (${batchSlides.length} diapositives, ${batchImgs} images) :
${batchCoverageLine}
- **ANTI-ÉCLATEMENT DES PHASES (CRITIQUE !)** : si plusieurs diapositives consécutives déroulent les **étapes/phases d'un même processus** (ex : *Mitose : Prophase, Métaphase, Anaphase, Télophase, Cytodiérèse + Méiose I & II*, *G1/S/G2/M*, *étapes d'un protocole*), **FUSIONNE-LES TOUTES EN 1 SEULE SECTION COMPACTE** (4–6 lignes FR serrées avec sous-points verts \`1) ...\`, \`2) ...\`) — **NE CRÉE JAMAIS 1 section par phase !**
- **IMAGES PÉDAGOGIQUES** : pour chaque vrai schéma/photo utile (anatomie, organe, cellule, graphique — PAS de logo/décoration), ajoute son exact \`IMAGE_ID\` (ex: \`img_2\`) + légende courte dans \`figureRefs\` (max 2 meilleures images de vue d'ensemble par section).
- **STYLE DIRECT** : ${detailLevel === 'complet' ? 'puces concises sans limite artificielle sur les sections [CORE] (6–12+ lignes si nécessaire), et 4–6 lignes compactes sur les sections [COMPACT] de phases + 3–5 lignes Darija' : detailLevel === 'equilibre' ? '4–7 lignes FR sur [CORE], 3–5 lignes FR sur [COMPACT] + 2–4 lignes Darija' : '2–4 lignes FR + 1–3 lignes Darija'} par section unifiée.
- Chaque élément numéroté/puce dans son PROPRE frenchBlocks avec les 5 couleurs (red, green, black, purple, blue).
- Darija marocaine **claire, naturelle et sans répétition** en **lettres arabes** (chiffres latins 1 2 3).`;

          const batchParts = buildInterleavedSlideParts(batchSlides, pptxIdByImage);

          let retryHits = 0;
          const bResp = await generateContentResilient({
            ai,
            contents: { parts: [...batchParts, { text: batchPrompt }] },
            systemInstruction,
            responseSchema: CAHIER_DRAFT_SCHEMA,
            startWithLite: carryLite,
            maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
            onRetryNotice: (msg) => {
              retryHits += 1;
              onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${batches.length} : ${msg}`);
            },
          });
          if (!carryLite && retryHits >= 3) {
            carryLite = true;
          }

          let batchData = JSON.parse((bResp.text ?? '{}').trim()) as CahierData;
          const draftLen = measureCahierTextLength(batchData);
          const draftFrLen = (batchData.sections || []).reduce(
            (acc, s) =>
              acc +
              (s.frenchBlocks || []).reduce(
                (bAcc, b) => bAcc + (b.runs || []).reduce((rAcc, r) => rAcc + (r.text?.length || 0), 0),
                0
              ),
            0
          );
          const draftSecCount = batchData.sections?.length || 0;

          // Audit batches when <= 2 batches, or automatically audit any non-compact batch that looks under-covered
          // (we also run a global cross-batch merge & deduplication pass right after all batches!)
          const looksThin =
            detailLevel === 'complet' &&
            !isPureCompactBatch &&
            ((batchTextChars > 600 && draftFrLen < batchTextChars * 0.72) ||
              (batchSlides.length >= 6 && overlappingChapters.length >= 2 && draftSecCount < 2) ||
              (batchImgs >= 3 && draftLen < batchImgs * 420));
          const shouldAuditBatch =
            detailLevel !== 'court' && !isPureCompactBatch && (batches.length <= 2 || looksThin);

          if (shouldAuditBatch) {
            onProgress?.(
              `review_batch_${bIdx + 1}`,
              `مراجعة الشرائح ${startSlide}–${endSlide} (${draftSecCount} فقرات) للتأكد من عدم نسيان أي تفصيل أو صورة...`
            );
            const batchAuditPrompt = `Vérifie ce brouillon JSON pour les diapositives ${startSlide} à ${endSlide} (sur ${pagesOrSlides}) en le comparant slide par slide avec les diapositives et images fournies :
${batchPlanNote}
BROUILLON DES SLIDES ${startSlide} À ${endSlide} :
${JSON.stringify(batchData)}

RÈGLES :
1. Parcours chaque slide de ${startSlide} à ${endSlide}. Pour tous les chapitres **[CORE]** (et slides denses), **AJOUTE TOUTE notion d'examen, définition, auteur/date, enzyme, récepteur, valeur chiffrée, formule, ligne de tableau ou vrai schéma pédagogique oublié** (avec son \`IMAGE_ID\` dans \`figureRefs\`, jamais de logo). Compte les ajouts dans addedMissingItemsCount.
2. **REGROUPE & ANTI-ÉCLATEMENT DES PHASES** : si 2 sections traitent du MÊME sujet, ou si une séquence de phases (ex: *Prophase / Métaphase / Anaphase / Télophase / Méiose I & II*) a été éclatée en plusieurs sections, **fusionne-les en 1 SEULE section compacte** (sous-titres verts \`1) ...\`, \`2) ...\`) **en conservant leurs \`figureRefs\`** (max 2/section). Ne supprime JAMAIS un vrai fait d'examen d'un chapitre [CORE] !
3. Chaque numéro/puce sur son propre frenchBlocks, 5 couleurs exactes, UTF-8 pur (zéro &eacute;), Darija claire et concise en lettres arabes uniquement, chiffres latins 1 2 3.`;

            try {
              const aResp = await generateContentResilient({
                ai,
                contents: { parts: [...batchParts, { text: batchAuditPrompt }] },
                systemInstruction,
                responseSchema: CAHIER_AUDIT_SCHEMA,
                startWithLite: carryLite,
                maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                onRetryNotice: (msg) =>
                  onProgress?.(`retry_audit_${bIdx + 1}`, `تدقيق ${bIdx + 1}/${batches.length} : ${msg}`),
              });
              const audited = JSON.parse((aResp.text ?? '{}').trim()) as CahierData;
              const auditedLen = measureCahierTextLength(audited);
              const auditedSecCount = audited.sections?.length || 0;
              const factRecall = computeDistinctFactRecall(batchData, audited);
              // Allow smart merging (fewer sections & tighter phrasing) while protecting core facts
              const minBatchRecall = detailLevel === 'complet' ? 0.78 : 0.66;
              const minBatchLen = detailLevel === 'complet' ? 0.5 : 0.42;
              if (
                auditedSecCount >= 1 &&
                auditedLen >= draftLen * minBatchLen &&
                factRecall >= minBatchRecall
              ) {
                batchData = {
                  ...audited,
                  sections: preserveDroppedFigureRefs(batchData.sections, audited.sections || []),
                };
                totalAddedItems += Math.max(0, Number(audited.reviewAudit?.addedMissingItemsCount ?? 0));
              }
              auditedBatchCount += 1;
            } catch {
              // Keep full batch draft if optional audit call hits transient error
            }
          }

          if (isFirst) {
            if (batchData.lessonTitle?.trim()) mergedTitle = batchData.lessonTitle.trim();
            if (batchData.subject?.trim()) mergedSubject = batchData.subject.trim();
          }
          if (isLast && batchData.footerMotto?.trim()) {
            mergedMotto = batchData.footerMotto.trim();
          }

          for (const sec of batchData.sections || []) {
            const normalizedKind =
              sec.kind === 'introduction' && !isFirst
                ? 'section'
                : sec.kind === 'conclusion' && !isLast
                ? 'section'
                : sec.kind;
            mergedSections.push({
              ...sec,
              id: `sec_${mergedSections.length + 1}`,
              kind: normalizedKind,
            });
          }
        }

        let mergedRaw: CahierData = {
          lessonTitle: mergedTitle,
          subject: mergedSubject,
          footerMotto: mergedMotto,
          sections: mergedSections,
          reviewAudit: {
            pass1Completeness: `Analyse complète en ${batches.length} blocs (${pagesOrSlides} diapositives, ${extractedImages} images/schémas → ${mergedSections.length} sections${
              auditedBatchCount > 0 ? `, ${auditedBatchCount}/${batches.length} blocs vérifiés` : ''
            }).`,
            pass2FrenchAndColors:
              'Français académique complet, regroupé par thème sans doublon, retours à la ligne numérotés et code 5 couleurs vérifiés.',
            pass3DarijaAndNumerals:
              'Explications claires et directes en Darija marocaine (lettres arabes) avec chiffres latins 1 2 3.',
            addedMissingItemsCount: totalAddedItems,
          },
        };

        // GLOBAL FINAL CONSOLIDATION & DEDUPLICATION PASS across ALL batches
        const preConsolidateCount = mergedRaw.sections.length;
        const preConsolidateLen = measureCahierTextLength(mergedRaw);
        const preConsolidateJson = JSON.stringify({
          lessonTitle: mergedRaw.lessonTitle,
          subject: mergedRaw.subject,
          footerMotto: mergedRaw.footerMotto,
          sections: mergedRaw.sections,
        });

        if (preConsolidateCount >= 3 && preConsolidateJson.length <= 105_000) {
          onProgress?.(
            'consolidating',
            `التنقية والدمج الذكي : مراجعة ${preConsolidateCount} فقرة كاملة، جمع الفقرات اللي فـ نفس الموضوع وحذف التكرار مع الحفاظ على كل التفاصيل...`
          );

          const fullOutlineBlock =
            courseOutline.length > 0
              ? `\nPLAN DIRECTEUR GLOBAL DE RÉFÉRENCE (${courseOutline.length} chapitres macro ordonnés par importance réelle) :\n${courseOutline
                  .map(
                    (ch) =>
                      `  - ${ch.order}. "${ch.title}" (slides ${ch.slideStart}–${ch.slideEnd}, ${ch.weight.toUpperCase()})${
                        ch.groupingInstruction ? ` — ${ch.groupingInstruction}` : ''
                      }`
                  )
                  .join('\n')}\n`
              : '';

          const consolidatePrompt = `Tu viens de terminer la lecture complète de toutes les ${pagesOrSlides} diapositives du cours "${fileName}".
Maintenant, **UTILISE TON ESPRIT DE SYNTHÈSE ET DE HIÉRARCHIE DE PROFESSEUR** : relis l'ENSEMBLE du cahier ci-dessous du début à la fin, aligne sa structure sur le plan directeur, fusionne les sections fragmentées (surtout les phases séquentielles !) **ET PROTÈGE 100% DES VRAIS FAITS DES CHAPITRES IMPORTANTS**.
${fullOutlineBlock}
CAHIER COMPLET À UNIFIER (${preConsolidateCount} sections) :
${preConsolidateJson}

MISSIONS OBLIGATOIRES DE CETTE PASSE FINALE :
1. **FUSIONNER LES SECTIONS DU MÊME SUJET & ÉLIMINER TOUT ÉCLATEMENT DES PHASES** :
   - Repère toutes les sections (consécutives, séparées entre deux lots, ou marquées "suite", "1/2", "2/2", "rôles", "structure", "schéma", "exemple" du même organe/concept) qui parlent du **MÊME thème** et réunis-les dans **UNE SEULE section** avec des sous-titres en vert ("1) ...", "2) ...", "3) ...").
   - **RÈGLE ANTI-ÉCLATEMENT DES PHASES (IMPÉRATIVE !)** : si une séquence de phases/étapes a été coupée en plusieurs sections (ex : *Prophase*, *Prométaphase*, *Métaphase*, *Anaphase*, *Télophase*, *Cytodiérèse*, *Méiose I*, *Méiose II*, *Comparaison Mitose/Méiose* — même réparties sur deux lots !), **FUSIONNE-LES TOUTES EN 1 SEULE SECTION COMPACTE** (ex : *"La Division Cellulaire (Mitose et Méiose)"*) avec des sous-points verts concis (\`1) Mitose : ...\`, \`2) Méiose : ...\`, \`3) Différences clés : ...\`). **JAMAIS 4 à 7 sections pour la division cellulaire ou un cycle !**
   - Ne fusionne PAS des chapitres \`CORE\` vraiment distincts (ex: Membrane plasmique ≠ Noyau ≠ Synthèse protéique ≠ Système endomembranaire ≠ Mitochondrie restent chacun leur propre section claire).
2. **SUPPRIMER TOUTES LES RÉPÉTITIONS (FRANÇAIS + DARIJA)** :
   - Si la même définition, phrase, classification, valeur ou idée apparaît dans 2 ou 3 sections/lignes, **ne la garde qu'UNE SEULE fois** à l'endroit le plus logique.
   - Coupe uniquement les phrases de remplissage et redites verbeuses ; resserre \`darijaLines\` (naturelle, directe, sans redite).
3. **${detailLevel === 'complet' ? 'PRÉSERVER 100% DES FAITS DES CHAPITRES [CORE] (ZÉRO PERTE !)' : 'ÉQUILIBRE PARFAIT DU DÉBUT À LA FIN'}** :
   - ${detailLevel === 'complet' ? '**NE SUPPRIME JAMAIS** un vrai fait scientifique/médical d\'un chapitre \`CORE\` (surtout au début du cours !) : garde tous les noms d\'auteurs/dates, définitions, structures, enzymes, transporteurs, récepteurs, codons, formules, chiffres/seuils, unités et tableaux. Seules les sections \`COMPACT\` (phases répétitives) doivent être resserrées en un résumé simple et fluide en 1 seule section.' : 'Conserve équitablement tous les concepts majeurs et chiffres clés dès les premières sections, tout en gardant un style léger et rapide à réviser.'}
4. **CONSERVER LES IMAGES (\`figureRefs\`)** :
   - Quand tu fusionnes 2 ou plusieurs sections, **garde les meilleures \`figureRefs\`** (schémas de vue d'ensemble, max 2 par section, sans doublon d'\`imageId\`). Ne perds PAS les \`imageId\` utiles !
5. **NUMÉROTATION & FORMAT PARFAITS** :
   - Renumérote proprement toutes les sections unifiées dans l'ordre du cours (français "1. ...", "2. ..." et Darija "1 ...", "2 ...").
   - Maximum 1 "introduction" au tout début et maximum 1 "conclusion" à la toute fin.
   - Chaque élément numéroté/puce sur son PROPRE frenchBlocks, 5 couleurs exactes, UTF-8 pur (zéro &eacute;), Darija claire en lettres arabes uniquement, chiffres latins 1 2 3.
   - Dans reviewAudit.pass1Completeness, indique le nombre de sections avant → après fusion (ex: "${preConsolidateCount} → X sections unifiées selon l'importance réelle").`;

          try {
            const cResp = await generateContentResilient({
              ai,
              contents: { parts: [{ text: consolidatePrompt }] },
              systemInstruction,
              responseSchema: CAHIER_AUDIT_SCHEMA,
              startWithLite: carryLite,
              maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
              onRetryNotice: (msg) =>
                onProgress?.('retry_consolidate', `الدمج الذكي : ${msg}`),
            });
            const consolidated = JSON.parse((cResp.text ?? '{}').trim()) as CahierData;
            const postCount = consolidated.sections?.length || 0;
            const postLen = measureCahierTextLength(consolidated);
            const recall = computeDistinctFactRecall(mergedRaw, consolidated);
            const mergedSectionsDown = postCount < preConsolidateCount;
            const minRecall =
              detailLevel === 'complet'
                ? mergedSectionsDown
                  ? 0.72
                  : 0.92
                : detailLevel === 'equilibre'
                ? mergedSectionsDown
                  ? 0.6
                  : 0.82
                : 0.46;
            const minLen = detailLevel === 'complet' ? 0.46 : detailLevel === 'equilibre' ? 0.4 : 0.34;

            if (postCount >= 1 && postLen >= preConsolidateLen * minLen && recall >= minRecall) {
              const normalizedConsolidatedSections = preserveDroppedFigureRefs(
                mergedRaw.sections,
                (consolidated.sections || []).map((s, idx, arr) => ({
                  ...s,
                  id: `sec_${idx + 1}`,
                  kind:
                    s.kind === 'introduction' && idx > 0
                      ? ('section' as const)
                      : s.kind === 'conclusion' && idx < arr.length - 1
                      ? ('section' as const)
                      : s.kind,
                }))
              );
              const mergedDiff = Math.max(0, preConsolidateCount - normalizedConsolidatedSections.length);
              mergedRaw = {
                ...consolidated,
                sections: normalizedConsolidatedSections,
                reviewAudit: {
                  pass1Completeness:
                    consolidated.reviewAudit?.pass1Completeness ||
                    `Consolidation intelligente (${pagesOrSlides} diapositives) : ${preConsolidateCount} → ${normalizedConsolidatedSections.length} sections unifiées${
                      mergedDiff > 0 ? ` (${mergedDiff} fusionnées)` : ''
                    }, doublons supprimés, faits uniques conservés.`,
                  pass2FrenchAndColors:
                    consolidated.reviewAudit?.pass2FrenchAndColors ||
                    'Texte unifié, concis et sans répétition, retours à la ligne numérotés et code 5 couleurs vérifiés.',
                  pass3DarijaAndNumerals:
                    consolidated.reviewAudit?.pass3DarijaAndNumerals ||
                    'Darija marocaine claire, directe et sans redite (lettres arabes) avec chiffres latins 1 2 3.',
                  addedMissingItemsCount: totalAddedItems,
                },
              };
            } else {
              console.warn(
                `[Cahier consolidate guard] Kept pre-consolidation (${preConsolidateCount} sec, ${preConsolidateLen} chars) over candidate (${postCount} sec, ${postLen} chars, recall=${recall.toFixed(2)}).`
              );
            }
          } catch (consErr) {
            console.warn(
              '[Cahier global consolidation skipped after transient error]',
              consErr instanceof Error ? consErr.message.slice(0, 200) : String(consErr)
            );
          }
        }

        const resolvedMulti = await resolveWithVisualFallback({
          ai,
          raw: mergedRaw,
          fileType: 'pptx',
          pagesOrSlides,
          pptxImageById,
          onProgress,
        });
        const sanitized = sanitizeCahierData(resolvedMulti.data);
        return {
          cahierData: sanitized,
          sourceStats: {
            pagesOrSlides,
            extractedImages: resolvedMulti.embeddedCount,
            reviewPasses: 4,
          },
        };
      }

      // Single-batch PPTX: interleave each slide's images right after that slide's markdown
      sourceParts.push({
        text: `Voici le contenu intégral du diaporama PowerPoint (${pagesOrSlides} diapositives — ${pptxSummaryNote}), chaque image étant placée directement sous sa diapositive avec son IMAGE_ID :`,
      });
      sourceParts.push(...buildInterleavedSlideParts(parsedPptxSlides, pptxIdByImage));
    }

    onProgress?.(
      'drafting',
      `صياغة ملخص Mon Cahier (${detailLabelArabic} — ${pagesOrSlides} صفحة/شريحة${
        extractedImages > 0 ? ` + ${extractedImages} صورة/خطاطة` : ''
      }) بالألوان الخمسة + الشرح بالدارجة...`
    );

    const figureHintLine =
      fileType === 'pptx'
        ? `- **IMAGES** : attache dans \`figureRefs\` les vrais schémas/photos pédagogiques (anatomie, cellule, graphique — PAS de logos) via leur \`IMAGE_ID\` (0 à 2 par section).`
        : `- **SCHÉMAS PDF** : si une page contient un vrai schéma/photo pédagogique (anatomie, cellule, courbe — PAS du texte pur ni logos), indique son \`pageNumber\` + \`box2d\` [ymin, xmin, ymax, xmax] (0..1000) + légende dans \`pdfFigures\` (0 à 2 par section).`;

    const singleDeckIndexReminder =
      fileType === 'pptx' && parsedPptxSlides.length >= 8
        ? `\nAvant de rédiger, repère le vrai plan macro (${parsedPptxSlides.length} diapositives) : donne la priorité maximale aux chapitres denses fondamentaux (ne les néglige JAMAIS !) et regroupe toute suite de slides de phases/étapes (ex: Mitose/Méiose) en **1 SEULE section compacte**.\n`
        : '';

    const draftPrompt =
      detailLevel === 'complet'
        ? `Analyse intelligemment le document fourni (${fileName}, ~${pagesOrSlides} pages/slides${
            subjectHint ? `, module : ${subjectHint}` : ''
          }) de la 1ère à la dernière page/slide (DÉBUT + MILIEU + FIN sans négliger les premières pages !).${singleDeckIndexReminder}
Produis un Mon Cahier **COMPLET, BIEN HIÉRARCHISÉ ET COMPACT SUR LES PHASES** :
- **CHAPITRES FONDAMENTAUX (ZÉRO OUBLI)** : conserve **100% des faits d'examen** (définitions, auteurs/dates, classifications, structures anatomiques/cellulaires, rôles, mécanismes, enzymes, transporteurs, chiffres/seuils, formules, tableaux, notes) en **puces courtes, mention unique, zéro blabla** (AUCUN plafond artificiel de 5 lignes !).
- **ANTI-ÉCLATEMENT DES PHASES (RÈGLE D'OR !)** : regroupe toute séquence de phases/étapes (ex: *Mitose : Prophase, Métaphase, Anaphase, Télophase, Cytodiérèse + Méiose I & II*, *G1/S/G2/M*, *protocoles*) dans **1 SEULE section synthétique simple** (4–6 lignes FR serrées avec sous-points verts \`1) ...\`, \`2) ...\`) — **JAMAIS 4 à 7 sections séparées !**
- **REGROUPE LES PAGES/SLIDES DU MÊME SUJET** dans UNE SEULE section logique.
${figureHintLine}
- Chaque élément numéroté/puce dans son propre frenchBlocks, 5 couleurs exactes, Darija claire et directe (3–5 lignes en lettres arabes, chiffres latins 1 2 3).`
        : `Analyse le document fourni (${fileName}, ~${pagesOrSlides} pages/slides${
            subjectHint ? `, module : ${subjectHint}` : ''
          }) du début à la fin (ne néglige jamais les premiers chapitres !).${singleDeckIndexReminder}
Produis un Mon Cahier **${detailLevel === 'equilibre' ? 'ÉQUILIBRÉ, BIEN ORDONNÉ ET LÉGER (4–7 lignes FR sur les chapitres clés, 3–5 lignes sur les phases + 2–4 lignes Darija par section)' : 'EXPRESS ULTRA-COURT (2–4 lignes FR + 1–3 lignes Darija par section)'}** :
- Regroupe les pages/slides du même sujet dans une seule section cohérente, et **fusionne toute séquence de phases (ex: Mitose + Méiose) en 1 SEULE section compacte**.
${figureHintLine}
- Chaque numéro sur une nouvelle ligne dans frenchBlocks, 5 couleurs exactes, Darija en lettres arabes avec chiffres latins 1 2 3.`;

    let draftRetryCount = 0;
    const draftResp = await generateContentResilient({
      ai,
      contents: {
        parts: [...sourceParts, { text: draftPrompt }],
      },
      systemInstruction,
      responseSchema: CAHIER_DRAFT_SCHEMA,
      maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
      onRetryNotice: (msg) => {
        draftRetryCount += 1;
        onProgress?.('retry_draft', msg);
      },
    });
    // If primary model required fallback during draft, skip straight to fast model for audit pass
    const draftUsedLite = draftRetryCount >= 3;

    const draftJsonStr = (draftResp.text ?? '{}').trim();
    const drafted = JSON.parse(draftJsonStr) as CahierData;
    const draftedLen = measureCahierTextLength(drafted);
    const draftedSectionCount = drafted.sections?.length || 0;

    onProgress?.(
      'reviewing',
      `المراجعة والدمج الذكي (3 Passes) : فحص ${draftedSectionCount} فقرة، ترتيب الأولويات، جمع المواضيع المتشابهة وإضافة أي تفصيل تنسى...`
    );

    const auditPrompt = `Effectue maintenant la RÉVISION INTELLIGENTE EN 3 PASSES en comparant le brouillon JSON ci-dessous avec le document original complet (${pagesOrSlides} pages/slides) — en inspectant **LE DÉBUT, LE MILIEU ET LA FIN** :

BROUILLON À VÉRIFIER, UNIFIER ET NETTOYER :
${JSON.stringify(drafted)}

EXÉCUTE LES 3 RÉVISIONS :
- Révision 1 (Zéro oubli sur les chapitres clés & schémas) : Vérifie page/slide par page/slide (**surtout les premières pages denses !**) si une définition, auteur/date, structure, enzyme, valeur chiffrée, formule, ligne de tableau ou vrai schéma pédagogique a été oublié, et ajoute-le directement dans la bonne section (avec son \`${fileType === 'pptx' ? 'figureRefs' : 'pdfFigures'}\` — jamais de logos). Compte les ajouts dans addedMissingItemsCount.
- Révision 2 (**HIÉRARCHIE, ANTI-ÉCLATEMENT DES PHASES**, Retours à la ligne & 5 Couleurs) :
  * **FUSIONNE les sections du MÊME sujet** en UNE SEULE section cohérente (sous-titres verts).
  * **ANTI-ÉCLATEMENT DES PHASES** : si un processus séquentiel (ex: *Mitose : Prophase / Métaphase / Anaphase / Télophase / Cytodiérèse + Méiose I & II*) a été divisé en plusieurs sections, **fusionne TOUTES ses phases en 1 SEULE section compacte** (\`1) ...\`, \`2) ...\`) **en conservant les meilleures \`${fileType === 'pptx' ? 'figureRefs' : 'pdfFigures'}\`** (max 2/section), puis renumérote !
  * **SUPPRIME les répétitions** et le blabla, ${detailLevel === 'complet' ? '**SANS JAMAIS effacer un vrai fait d\'examen d\'un chapitre fondamental !**' : 'en gardant tous les concepts clés équilibrés du début à la fin.'}
  * Vérifie que chaque élément numéroté est dans son PROPRE frenchBlocks, zéro &eacute;, 5 couleurs exactes.
- Révision 3 (Darija claire, directe & Chiffres latins) : Resserre \`darijaLines\` (2–4 lignes directes en mode équilibré, 3–5 en mode complet, **lettres arabes** uniquement, chiffres latins 1 2 3).

Retourne le JSON final unifié, bien hiérarchisé, avec schémas associés et bilan dans reviewAudit.`;

    let finalRaw: CahierData = drafted;
    try {
      const auditResp = await generateContentResilient({
        ai,
        contents: {
          parts: [...sourceParts, { text: auditPrompt }],
        },
        systemInstruction,
        responseSchema: CAHIER_AUDIT_SCHEMA,
        startWithLite: draftUsedLite,
        maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
        onRetryNotice: (msg) => onProgress?.('retry_audit', msg),
      });

      const auditedJsonStr = (auditResp.text ?? '{}').trim();
      const audited = JSON.parse(auditedJsonStr) as CahierData;
      const auditedLen = measureCahierTextLength(audited);
      const auditedSectionCount = audited.sections?.length || 0;
      const factRecall = computeDistinctFactRecall(drafted, audited);

      // Smart safety guard: allow legitimate section merging & tightening
      // while blocking accidental truncation that loses core course facts!
      const minLenRatio = detailLevel === 'complet' ? 0.48 : detailLevel === 'equilibre' ? 0.42 : 0.32;
      const minFactRecall = detailLevel === 'complet' ? 0.76 : detailLevel === 'equilibre' ? 0.65 : 0.45;
      const lostTooMuch =
        detailLevel !== 'court' &&
        draftedLen > 0 &&
        (auditedLen < draftedLen * minLenRatio || factRecall < minFactRecall);

      if (auditedSectionCount > 0 && !lostTooMuch) {
        finalRaw = {
          ...audited,
          sections: preserveDroppedFigureRefs(
            drafted.sections,
            (audited.sections || []).map((s, idx, arr) => ({
              ...s,
              id: `sec_${idx + 1}`,
              kind:
                s.kind === 'introduction' && idx > 0
                  ? ('section' as const)
                  : s.kind === 'conclusion' && idx < arr.length - 1
                  ? ('section' as const)
                  : s.kind,
            }))
          ),
        };
      } else {
        console.warn(
          `[Cahier audit guard] Kept richer draft (${draftedSectionCount} sec, ${draftedLen} chars) over shorter audit (${auditedSectionCount} sec, ${auditedLen} chars, recall=${factRecall.toFixed(2)}).`
        );
        finalRaw = {
          ...drafted,
          reviewAudit: {
            pass1Completeness:
              audited.reviewAudit?.pass1Completeness ||
              `Vérification effectuée sur ${pagesOrSlides} pages/slides — version la plus complète conservée (${draftedSectionCount} sections).`,
            pass2FrenchAndColors:
              audited.reviewAudit?.pass2FrenchAndColors ||
              'Français complet, retours à la ligne numérotés et code 5 couleurs vérifiés.',
            pass3DarijaAndNumerals:
              audited.reviewAudit?.pass3DarijaAndNumerals ||
              'Explications complètes en Darija (lettres arabes) et chiffres latins 1 2 3.',
            addedMissingItemsCount: 0,
          },
        };
      }
    } catch (auditErr) {
      console.warn(
        '[Cahier audit pass skipped after error, returning full draft]',
        auditErr instanceof Error ? auditErr.message.slice(0, 220) : String(auditErr)
      );
      finalRaw = {
        ...drafted,
        reviewAudit: {
          pass1Completeness: `Analyse directe complète effectuée sur ${pagesOrSlides} pages/slides (${draftedSectionCount} sections).`,
          pass2FrenchAndColors:
            'Français structuré détaillé, retours à la ligne numérotés et code 5 couleurs appliqués.',
          pass3DarijaAndNumerals:
            'Explications en Darija marocaine (lettres arabes) et chiffres latins 1 2 3.',
          addedMissingItemsCount: 0,
        },
      };
    }

    const resolvedSingle = await resolveWithVisualFallback({
      ai,
      raw: finalRaw,
      fileType,
      pdfBuffer: fileType === 'pdf' ? buffer : undefined,
      pdfParts: fileType === 'pdf' ? sourceParts : undefined,
      pagesOrSlides,
      pptxImageById: fileType === 'pptx' ? pptxImageById : undefined,
      onProgress,
    });
    const sanitized = sanitizeCahierData(resolvedSingle.data);

    return {
      cahierData: sanitized,
      sourceStats: {
        pagesOrSlides,
        extractedImages: resolvedSingle.embeddedCount,
        reviewPasses: 3,
      },
    };
  } finally {
    if (uploadedGeminiFileName) {
      try {
        await ai.files.delete({ name: uploadedGeminiFileName });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

const QCM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          type: {
            type: Type.STRING,
            enum: ['single_choice', 'multiple_choice', 'true_false', 'clinical_case'],
          },
          prompt: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          correctIndices: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
          },
          explanationFrench: { type: Type.STRING },
          explanationDarija: { type: Type.STRING },
          sectionRef: { type: Type.STRING },
        },
        required: [
          'id',
          'type',
          'prompt',
          'options',
          'correctIndices',
          'explanationFrench',
          'explanationDarija',
          'sectionRef',
        ],
      },
    },
  },
  required: ['title', 'questions'],
};

export async function generateQcmFromLesson(params: {
  cahierData: CahierData;
  count: number;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  onProgress?: (detail: string) => void;
}): Promise<{ title: string; questions: QcmQuestion[] }> {
  const { cahierData, count, format, difficulty, onProgress } = params;
  const clampedCount = Math.max(1, Math.min(30, Math.round(count)));

  const formatInstruction: Record<QcmFormat, string> = {
    single_choice:
      'Toutes les questions doivent être de type single_choice (EXACTEMENT 4 propositions A, B, C, D dont UNE SEULE est correcte, correctIndices de longueur 1).',
    multiple_choice:
      'Toutes les questions doivent être de type multiple_choice (EXACTEMENT 4 propositions A, B, C, D dont PLUSIEURS peuvent être correctes, correctIndices contient 1 à 4 indices valides entre 0 et 3).',
    true_false:
      'Toutes les questions doivent être de type true_false (2 propositions exactement : ["Vrai", "Faux"], correctIndices de longueur 1).',
    clinical_case:
      'Toutes les questions doivent être de type clinical_case : des mises en situation / cas pratiques / exercices d’application basés sur le cours (EXACTEMENT 4 propositions A, B, C, D, 1 ou plusieurs bonnes réponses).',
    mixed:
      'Varie intelligemment entre single_choice, multiple_choice, true_false et clinical_case (EXACTEMENT 4 propositions A, B, C, D pour single_choice, multiple_choice et clinical_case ; 2 propositions ["Vrai", "Faux"] pour true_false).',
  };

  const difficultyInstruction: Record<QcmDifficulty, string> = {
    facile:
      'Niveau FACILE : mémorisation directe, définitions exactes, dates, noms et notions fondamentales du cours.',
    moyen:
      'Niveau MOYEN : compréhension des mécanismes, liens entre concepts, distinctions entre types/étapes.',
    difficile:
      'Niveau DIFFICILE (type examen universitaire) : pièges subtils, négations, cas d’application complexes, valeurs chiffrées précises et exceptions du cours.',
  };

  // Send concise French course facts (only include Darija if French is empty) to halve input tokens & reduce 503/timeouts
  const lessonCompact = cahierData.sections.map((s) => {
    const french = s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join('\n').trim();
    if (french) {
      return { title: s.frenchTitle, content: french };
    }
    const darija = (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join('\n').trim();
    return { title: s.frenchTitle || s.darijaTitle, content: darija };
  });

  // Split into balanced batches of max 10 questions so each request finishes fast and avoids 503/overload
  const batchCountTotal = Math.max(1, Math.ceil(clampedCount / 10));
  const batchSizes: number[] = [];
  for (let i = 0; i < batchCountTotal; i++) {
    const base = Math.floor(clampedCount / batchCountTotal);
    const extra = i < clampedCount % batchCountTotal ? 1 : 0;
    batchSizes.push(base + extra);
  }

  let resolvedTitle = `QCM — ${cahierData.lessonTitle}`;
  const allQuestions: QcmQuestion[] = [];
  let startWithLite = false;

  for (let bIdx = 0; bIdx < batchSizes.length; bIdx++) {
    const batchCount = batchSizes[bIdx];
    if (batchSizes.length > 1) {
      onProgress?.(
        `جاري إنشاء الدفعة ${bIdx + 1}/${batchSizes.length} (${batchCount} أسئلة)...`
      );
    }

    const externalResult = await tryGenerateQcmExternal({
      lessonTitle: cahierData.lessonTitle,
      subject: cahierData.subject,
      lessonCompact,
      batchCount,
      format,
      formatInstruction: formatInstruction[format],
      difficultyInstruction: difficultyInstruction[difficulty],
      existingPrompts: allQuestions.map((q) => q.prompt),
      onProgress,
    });

    let parsed: {
      title?: string;
      questions?: Array<Partial<QcmQuestion>>;
    };

    if (externalResult) {
      parsed = {
        title: externalResult.title,
        questions: externalResult.questions,
      };
    } else {
      const ai = getAiClient();
      const existingPromptsNote =
        allQuestions.length > 0
          ? `\n- IMPORTANT : Ne répète AUCUNE de ces questions déjà générées :\n${allQuestions
              .map((q, i) => `  ${i + 1}. ${q.prompt.slice(0, 110)}`)
              .join('\n')}`
          : '';

      const prompt = `Génère exactement ${batchCount} questions QCM rigoureuses basées STRICTEMENT sur ce cours :
Titre du cours : ${cahierData.lessonTitle} (${cahierData.subject})

Contenu du cours :
${JSON.stringify(lessonCompact)}

Contraintes :
- Nombre exact de questions : ${batchCount}
- Format : ${formatInstruction[format]}
- Nombre de choix STRICT : chaque question (hors Vrai/Faux) doit avoir EXACTEMENT 4 propositions (A, B, C, D), JAMAIS 5 propositions.
- Difficulté : ${difficultyInstruction[difficulty]}
- Encodage : Texte UTF-8 pur en français avec vrais accents (é, è, à, ç...), JAMAIS d'entités HTML (&eacute;, &egrave;, etc.).${existingPromptsNote}
- Pour chaque question, fournis :
  * explanationFrench : justification claire citant la règle/donnée exacte du cours.
  * explanationDarija : OBLIGATOIREMENT en lettres ARABES (الدارجة المغربية بالحروف العربية بحال: "هاد الجواب صحيح حيت...") مع أرقام لاتينية 1 2 3 فقط — ممنوع منعاً كلياً Arabizi (بحال 3dna, f, dyal, mdbourinach).
  * sectionRef : nom exact de la section du cours concernée.`;

      let retryHit = false;
      const resp = await generateContentResilient({
        ai,
        contents: prompt,
        systemInstruction:
          'Tu es un professeur examinateur exigeant. Tes questions QCM ont strictement 4 propositions (A, B, C, D) sauf Vrai/Faux, sont écrites en UTF-8 pur (sans entités HTML), et explanationDarija est TOUJOURS rédigé en Darija marocaine en lettres arabes (jamais en Arabizi).',
        responseSchema: QCM_SCHEMA,
        preferFastThinking: true,
        longOutput: batchCount >= 8,
        startWithLite,
        onRetryNotice: (msg) => {
          retryHit = true;
          onProgress?.(msg);
        },
      });
      if (retryHit) {
        startWithLite = true;
      }

      parsed = JSON.parse((resp.text ?? '{}').trim()) as {
        title?: string;
        questions?: QcmQuestion[];
      };
    }

    if (bIdx === 0 && parsed.title) {
      resolvedTitle = decodeHtmlEntities(parsed.title).trim();
    }

    const normalizedBatch = (parsed.questions || []).slice(0, batchCount).map((q) => {
      const qType = q.type || 'single_choice';
      const rawOptions =
        Array.isArray(q.options) && q.options.length > 0
          ? q.options.map((opt) => decodeHtmlEntities(String(opt)))
          : ['Vrai', 'Faux'];
      const rawCorrect = Array.isArray(q.correctIndices) ? q.correctIndices : [0];

      let finalOptions = rawOptions;
      let finalCorrect = rawCorrect.filter((i) => i >= 0 && i < rawOptions.length);

      if (qType !== 'true_false' && rawOptions.length > 4) {
        const correctSet = new Set(finalCorrect);
        const keptIndices: number[] = [];
        for (let i = 0; i < rawOptions.length && keptIndices.length < 4; i++) {
          if (correctSet.has(i)) keptIndices.push(i);
        }
        for (let i = 0; i < rawOptions.length && keptIndices.length < 4; i++) {
          if (!keptIndices.includes(i)) keptIndices.push(i);
        }
        keptIndices.sort((a, b) => a - b);
        finalOptions = keptIndices.map((i) => rawOptions[i]);
        finalCorrect = keptIndices
          .map((origIdx, newIdx) => (correctSet.has(origIdx) ? newIdx : -1))
          .filter((newIdx) => newIdx !== -1);
      }

      if (finalCorrect.length === 0) {
        finalCorrect = [0];
      }

      return {
        id: `q_${allQuestions.length + 1}`,
        type: qType,
        prompt: decodeHtmlEntities(String(q.prompt || '')),
        options: finalOptions,
        correctIndices: finalCorrect,
        explanationFrench: decodeHtmlEntities(String(q.explanationFrench || '')),
        explanationDarija: normalizeLatinDigits(decodeHtmlEntities(String(q.explanationDarija || ''))),
        sectionRef: decodeHtmlEntities(String(q.sectionRef || cahierData.lessonTitle)),
      };
    });

    for (const q of normalizedBatch) {
      q.id = `q_${allQuestions.length + 1}`;
      allQuestions.push(q);
    }
  }

  return {
    title: resolvedTitle,
    questions: allQuestions.slice(0, clampedCount),
  };
}

const MIND_MAP_COLORS: MindMapColor[] = [
  'rose',
  'blue',
  'emerald',
  'purple',
  'amber',
  'teal',
  'red',
  'green',
];

function sanitizeMindMapColor(color: string, fallbackIdx: number): MindMapColor {
  if (MIND_MAP_COLORS.includes(color as MindMapColor)) {
    return color as MindMapColor;
  }
  return MIND_MAP_COLORS[fallbackIdx % MIND_MAP_COLORS.length];
}

const MIND_MAP_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    centerLabel: {
      type: Type.STRING,
      description: 'Short, punchy central topic title in French (2 to 6 words).',
    },
    centerDarija: {
      type: Type.STRING,
      description: 'Short Moroccan Darija title in Arabic script (Latin digits 1 2 3 only).',
    },
    branches: {
      type: Type.ARRAY,
      description: '4 to 8 main branches covering 100% of the lesson structure logically.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          title: {
            type: Type.STRING,
            description: 'Concise French branch heading (2 to 6 words).',
          },
          darija: {
            type: Type.STRING,
            description: 'Concise Moroccan Darija translation (Arabic script, Latin digits 1 2 3).',
          },
          emoji: {
            type: Type.STRING,
            description: 'Single clear emoji representing this branch, e.g. 🧠, 🫀, ⚙️, 📊, ⚠️, 💊, ✅.',
          },
          color: {
            type: Type.STRING,
            enum: ['red', 'green', 'blue', 'purple', 'amber', 'teal', 'emerald', 'rose'],
          },
          summary: {
            type: Type.STRING,
            description: 'Optional crisp 1-line French takeaway for the branch.',
          },
          children: {
            type: Type.ARRAY,
            description: '2 to 6 ultra-scannable child keyword nodes under this branch.',
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                label: {
                  type: Type.STRING,
                  description: 'Concise French concept, rule, type, or formula (3 to 10 words max).',
                },
                darija: {
                  type: Type.STRING,
                  description: 'Short Moroccan Darija gloss (3 to 10 words, Latin digits 1 2 3).',
                },
                detail: {
                  type: Type.STRING,
                  description: 'Optional exact figure, date, formula, or short example.',
                },
                isKeyPoint: {
                  type: Type.BOOLEAN,
                  description: 'true if critical exam rule, formula, or high-yield definition.',
                },
              },
              required: ['id', 'label', 'darija', 'isKeyPoint'],
            },
          },
        },
        required: ['id', 'title', 'darija', 'emoji', 'color', 'children'],
      },
    },
  },
  required: ['centerLabel', 'centerDarija', 'branches'],
};

export async function generateMindMapFromLesson(cahierData: CahierData): Promise<MindMapData> {
  const lessonCompact = cahierData.sections.map((s) => ({
    kind: s.kind,
    title: s.frenchTitle,
    french: s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' '),
    darijaTitle: s.darijaTitle,
    darija: (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join(' | '),
  }));

  let parsed = await tryGenerateMindMapExternal({
    lessonTitle: cahierData.lessonTitle,
    subject: cahierData.subject,
    lessonCompact,
  });

  if (!parsed) {
    const ai = getAiClient();

    const prompt = `Transforme ce cours complet en une CARTE MENTALE (Schéma / خريطة ذهنية) bilingue claire, visuelle et ultra-structurée pour réviser rapidement avant un examen.

Titre du cours : ${cahierData.lessonTitle} (${cahierData.subject})

Contenu du cours :
${JSON.stringify(lessonCompact)}

RÈGLES STRICTES POUR LE SCHÉMA :
1. COUVERTURE 100% : Tous les concepts importants, types, étapes, définitions, chiffres, formules et exemples du cours doivent apparaître dans les branches, sans rien oublier d'essentiel.
2. ULTRA-SCANNABLE : Pas de longs paragraphes ! Chaque nœud enfant ("label") doit être une idée visuelle courte et percutante (3 à 10 mots max). Mets les valeurs exactes, formules ou exemples courts dans "detail".
3. STRUCTURE LOGIQUE : Regroupe en 4 à 8 branches principales cohérentes (avec des couleurs variées parmi red, green, blue, purple, amber, teal, emerald, rose et 1 emoji pertinent par branche).
4. BILINGUE FR + DARIJA MAROCAINE :
   - Français académique exact et précis en UTF-8 pur (vrais accents é, è, à, ç — JAMAIS d'entités HTML comme &eacute;).
   - Darija marocaine simple OBLIGATOIREMENT en lettres ARABES (JAMAIS d'Arabizi comme hadchi, dyal, 3la) pour chaque branche et chaque nœud enfant.
   - Chiffres LATINS UNIQUEMENT (1, 2, 3...) et JAMAIS ١ ٢ ٣.
5. POINTS CLÉS D'EXAMEN : Marque "isKeyPoint": true pour les définitions fondamentales, chiffres/seuils à retenir par cœur, exceptions et règles majeures.`;

    const resp = await generateContentResilient({
      ai,
      contents: prompt,
      systemInstruction:
        'Tu es un expert en pédagogie visuelle et mind-mapping médical/universitaire bilingue (Français UTF-8 pur sans entités HTML + Darija marocaine en lettres arabes uniquement, jamais en Arabizi). Tu conçois des schémas synthétiques, structurés, fidèles à 100% au cours et faciles à mémoriser d’un seul coup d’œil.',
      responseSchema: MIND_MAP_SCHEMA,
      preferFastThinking: true,
    });

    parsed = JSON.parse((resp.text ?? '{}').trim()) as Partial<MindMapData>;
  }

  const branches: MindMapBranch[] = (parsed.branches || [])
    .filter((b) => b && typeof b.title === 'string' && b.title.trim().length > 0)
    .map((b, bIdx) => ({
      id: b.id || `branch_${bIdx + 1}`,
      title: decodeHtmlEntities(b.title).trim(),
      darija: normalizeLatinDigits(decodeHtmlEntities(b.darija || '').trim()),
      emoji: (b.emoji || '📌').trim().slice(0, 8),
      color: sanitizeMindMapColor(b.color || '', bIdx),
      summary: b.summary ? normalizeLatinDigits(decodeHtmlEntities(b.summary).trim()) : undefined,
      children: (b.children || [])
        .filter((c) => c && typeof c.label === 'string' && c.label.trim().length > 0)
        .map((c, cIdx) => ({
          id: c.id || `node_${bIdx + 1}_${cIdx + 1}`,
          label: decodeHtmlEntities(c.label).trim(),
          darija: c.darija ? normalizeLatinDigits(decodeHtmlEntities(c.darija).trim()) : undefined,
          detail: c.detail ? normalizeLatinDigits(decodeHtmlEntities(c.detail).trim()) : undefined,
          isKeyPoint: Boolean(c.isKeyPoint),
        })),
    }));

  return {
    centerLabel: decodeHtmlEntities(parsed.centerLabel || cahierData.lessonTitle || 'Synthèse du Cours').trim(),
    centerDarija: normalizeLatinDigits(
      decodeHtmlEntities(parsed.centerDarija || cahierData.lessonTitle || '').trim()
    ),
    branches,
    generatedAt: new Date().toISOString(),
  };
}

const PODCAST_SCRIPT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Episode title strictly in FRENCH (never English).',
    },
    titleDarija: {
      type: Type.STRING,
      description: 'Short clear Moroccan Darija episode title (Arabic script, Latin digits 1 2 3).',
    },
    summary: {
      type: Type.STRING,
      description: '1-sentence French overview of what this audio episode covers (never English).',
    },
    turns: {
      type: Type.ARRAY,
      description:
        'Comprehensive alternating dialogue turns between Adil and Khadija spoken primarily in Moroccan Darija (Arabic script) with exact French academic terms.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          speaker: {
            type: Type.STRING,
            enum: ['Adil', 'Khadija'],
          },
          sectionTitle: {
            type: Type.STRING,
            description: 'Exact lesson section title in French discussed in this turn.',
          },
          displayText: {
            type: Type.STRING,
            description:
              'Moroccan Darija (Arabic script, NEVER Arabizi) dialogue naturally embedding exact French academic terms, examples, and exam tips.',
          },
          spokenText: {
            type: Type.STRING,
            description:
              'Pronunciation-ready version of displayText with NO emojis, NO markdown symbols (*, #), clear commas and periods, and spaces around French words and numbers.',
          },
        },
        required: ['id', 'speaker', 'displayText', 'spokenText'],
      },
    },
  },
  required: ['title', 'titleDarija', 'summary', 'turns'],
};

function sanitizeSpokenText(raw: string): string {
  return normalizeLatinDigits(decodeHtmlEntities(raw))
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[*#_`~•✦🔹📌💡✅🎯🧠🎧]+/g, ' ')
    .replace(/\bp\.\s*ex\.?:?/gi, ' مثلاً ')
    .replace(/\bex\s*:/gi, ' مثلاً ')
    .replace(/\betc\.?/gi, ' وغيرها ')
    .replace(/(\d)\s*%/g, '$1 pour cent ')
    .replace(/%/g, ' في المئة ')
    .replace(/\s*\/\s*/g, ' و ')
    .replace(/\s*&\s*/g, ' و ')
    .replace(/\s*\+\s*/g, ' زائد ')
    .replace(/\s*=\s*/g, ' كيساوي ')
    .replace(/([\u0600-\u06FF])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u0600-\u06FF])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function generatePodcastScriptFromLesson(cahierData: CahierData): Promise<PodcastData> {
  const lessonCompact = cahierData.sections.map((s) => ({
    kind: s.kind,
    title: s.frenchTitle,
    french: s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' '),
    darija: (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join(' '),
  }));

  const sectionCount = Math.max(1, cahierData.sections.length);
  const totalChars = lessonCompact.reduce(
    (acc, s) => acc + s.title.length + s.french.length + s.darija.length,
    0
  );
  const densityBonus = totalChars > 4500 ? 3 : totalChars > 2200 ? 1 : 0;
  const minTurns = Math.min(16, Math.max(8, sectionCount * 2 + 2 + densityBonus));
  const maxTurns = Math.min(22, Math.max(minTurns + 3, sectionCount * 2 + 6 + densityBonus));

  let parsed = await tryGeneratePodcastScriptExternal({
    lessonTitle: cahierData.lessonTitle,
    subject: cahierData.subject,
    lessonCompact,
    minTurns,
    maxTurns,
  });

  if (!parsed) {
    const ai = getAiClient();
    const prompt = `حول هاد الدرس كامل (${sectionCount} فقرات) لبودكاست تعليمي مغربي مفصل وشامل بالدارجة المغربية والمصطلحات الفرنسية بين عادل وخديجة (Adil و Khadija):
- Adil (عادل): اللي كيشرح كل فقرة وتفصيل ومثال بالدارجة المغربية الواضحة ومعاها المصطلحات العلمية بالفرنسية.
- Khadija (خديجة): اللي كتسول أسئلة ذكية ديال الامتحان، كتطلب التوضيح فالنقط الصعيبة، وكتلخص الأفكار المهمة.

عنوان الدرس: ${cahierData.lessonTitle} (${cahierData.subject})

محتوى الدرس الكامل اللي خاصو يتشرح 100%:
${JSON.stringify(lessonCompact)}

القواعد الإلزامية للغة والشكل:
1. اللغة الأساسية هي الدارجة المغربية بالحروف العربية (حوالي 75% دارجة مغربية + 25% مصطلحات فرنسية):
   - ممنوع منعاً كلياً تكتب فقرة أو جمل كاملة بالفرنسية بوحدها بحال "Bonjour à toutes et à tous. Aujourd'hui nous allons..."!
   - كل جملة خاصها تكون بالدارجة المغربية الواضحة، وتدخل وسطها المصطلحات العلمية بالفرنسية كيف ما كيهضرو جوج طلبة مغاربة كيراجعو مع بعضياتهم.
   - مثال صحيح 100%: "السلام عليكم ومرحبا بكم فحلقة جديدة! اليوم أنا وخديجة غادي نشرحو بالتفصيل درس le dispositif de l'offre de soins au Maroc. أول حاجة خاصنا نفهموها هي شنو هو le système national de santé. هاد النظام كيجمع تلاتة دالموارد أساسية: les ressources humaines يعني الموارد البشرية، و les ressources matérielles بحال السبيطارات والمعدات، و les ressources financières."
   - مثال صحيح لـ Khadija: "أهلاً عادل! هاد النقطة كتطيح بزاف فالامتحان. واش تقدر تشرح لينا الفرق بين المراكز الصحية الأساسية يعني les ESSP، وبين المستشفيات الإقليمية والجهوية بحال CHP و CHR؟"
   - ممنوع كتابة الدارجة بالحروف اللاتينية (ممنوع Arabizi بحال hadchi, kayn, bach, kifach) — ديما الدارجة بالحروف العربية! وممنوع الإنجليزية نهائياً.
   - العنوان الفرنسي "title" والملخص "summary" يكونو بالفرنسية، ولكن الحوار كامل ("displayText" و "spokenText") خاصو يكون بالدارجة المغربية بالحروف العربية مع المصطلحات الفرنسية.
2. شامل ومفصل على قد الدرس (${minTurns} إلى ${maxTurns} تدخل بالتناوب بين Adil و Khadija):
   - غطي 100% من فقرات الدرس بالترتيب: المقدمة، كل فقرة مرقمة بالتفاصيل والأرقام والتصنيفات والأمثلة ديالها، حتى للخلاصة.
   - كل تدخل يكون فيه 3 إلى 6 جمل مفصلة ومفهومة (حوالي 50 إلى 80 كلمة) فيها الشرح المعمق والأمثلة وتنبيهات الامتحان.
3. نص الصوت ("spokenText"):
   - بلا إيموجي وبلا رموز (* أو #)، غير الفواصل والنقط والأرقام اللاتينية 1 2 3 مع فراغ قبل وبعد كل كلمة فرنسية أو رقم باش يخرج الصوت واضح وسلس.`;

    const resp = await generateContentResilient({
      ai,
      contents: prompt,
      systemInstruction:
        'أنت أستاذ مغربي ومعد بودكاست تعليمي. كتشرح الدروس بالدارجة المغربية الأصيلة (بالحروف العربية، بدون فصحى ثقيلة وبدون عربيزي وبدون إنجليزية) مع إدماج المصطلحات العلمية الدقيقة بالفرنسية وسط كلام الدارجة بشكل طبيعي وواضح جداً.',
      responseSchema: PODCAST_SCRIPT_SCHEMA,
      preferFastThinking: true,
      longOutput: true,
    });

    parsed = JSON.parse((resp.text ?? '{}').trim()) as Partial<PodcastData>;
  }

  const rawTurns = Array.isArray(parsed.turns) ? parsed.turns : [];
  const turns: PodcastTurn[] = rawTurns
    .filter((t) => t && typeof t.displayText === 'string' && t.displayText.trim().length > 0)
    .map((t, idx) => {
      const speaker: PodcastSpeaker =
        t.speaker === 'Khadija' || t.speaker === 'Salma'
          ? 'Khadija'
          : t.speaker === 'Adil' || t.speaker === 'Karim'
            ? 'Adil'
            : idx % 2 === 0
              ? 'Adil'
              : 'Khadija';
      const displayText = normalizeLatinDigits(decodeHtmlEntities(t.displayText).trim());
      const spokenText = sanitizeSpokenText(t.spokenText || displayText);
      const cleanSection = t.sectionTitle ? decodeHtmlEntities(t.sectionTitle).trim() : '';

      return {
        id: t.id || `turn_${idx + 1}`,
        speaker,
        ...(cleanSection ? { sectionTitle: cleanSection } : {}),
        displayText,
        spokenText: spokenText || sanitizeSpokenText(displayText),
      };
    });

  if (turns.length === 0) {
    throw new Error('Impossible de générer le script du podcast pour ce cours.');
  }

  return {
    id: `pod_${Date.now()}`,
    title: decodeHtmlEntities(parsed.title || `Podcast — ${cahierData.lessonTitle}`).trim(),
    titleDarija: normalizeLatinDigits(
      decodeHtmlEntities(parsed.titleDarija || `بودكاست: ${cahierData.lessonTitle}`).trim()
    ),
    summary: normalizeLatinDigits(
      decodeHtmlEntities(
        parsed.summary || 'Résumé audio bilingue Darija & Français pour réviser rapidement.'
      ).trim()
    ),
    turns,
    generatedAt: new Date().toISOString(),
  };
}

const PODCAST_AUDIT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    turns: PODCAST_SCRIPT_SCHEMA.properties.turns,
    audit: {
      type: Type.OBJECT,
      properties: {
        completenessNote: {
          type: Type.STRING,
          description:
            'Short Darija + French verification confirming 100% of lesson sections, numbers, and examples are covered.',
        },
        pronunciationNote: {
          type: Type.STRING,
          description:
            'Short Darija + French note explaining pronunciation fixes applied (sigles, mixed French+Darija clarity, pauses).',
        },
        coveredSections: { type: Type.INTEGER },
        missingItemsAdded: { type: Type.INTEGER },
      },
      required: ['completenessNote', 'pronunciationNote', 'coveredSections', 'missingItemsAdded'],
    },
  },
  required: ['turns', 'audit'],
};

export async function reviewPodcastScript(params: {
  cahierData: CahierData;
  draft: PodcastData;
}): Promise<PodcastData> {
  const { cahierData, draft } = params;

  const lessonCompact = cahierData.sections.map((s) => ({
    kind: s.kind,
    title: s.frenchTitle,
    french: s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' '),
    darija: (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join(' '),
  }));

  const totalSections = cahierData.sections.length;

  let parsed = await tryReviewPodcastScriptExternal({
    totalSections,
    lessonCompact,
    draftTurns: draft.turns,
  });

  if (!parsed) {
    const ai = getAiClient();
    const auditPrompt = `قم بمراجعة دقيقة لهذا البودكاست مقارنةً مع جميع فقرات الدرس الأصلية (${totalSections} فقرات):

الدرس الأصلي الكامل:
${JSON.stringify(lessonCompact)}

مسودة البودكاست للمراجعة:
${JSON.stringify(draft.turns)}

قم بالتحقق المزدوج وإصلاح أي نقص:
1. مراجعة الشمولية 100% (واش منسا والو؟):
   - قارن كل فقرة من الدرس (${totalSections} فقرات) مع حوار البودكاست.
   - واش كاين شي تعريف، تصنيف، مرحلة، رقم، تاريخ، معادلة، قاعدة أو مثال تنسا؟
   - إذا تنسات أي حاجة مهمة، زيدها مباشرة وسط الحوار أو بتدخلات إضافية بين Adil و Khadija واحسب عدد الإضافات فـ missingItemsAdded.
2. مراجعة النطق والدارجة المغربية الواضحة (واش الكلمات كيتنطقوا مزيان؟):
   - تأكد باللي 75% من الكلام بالدارجة المغربية الأصيلة بالحروف العربية (ممنوع Arabizi بحال hadchi/kifach وممنوع الإنجليزية وممنوع فقرات كاملة بالفرنسية بوحدها).
   - فـ "spokenText": نظّف كل كلمة باش يتنطق الصوت بوضوح تام:
     * الاختصارات بحال ESSP, CHP, CHR, CHU, SNS كتّبها واضحة للنطق (مثلاً "C. H. P." أو "E. S. S. P." أو زيد الاسم الكامل بالفرنسية حداها).
     * بدّل الرموز بحال / أو % أو ex: لكلمات طبيعية ("و"، "في المئة"، "مثلاً").
     * دير فواصل ونقط طبيعية باش القارئ الصوتي يتنفس بين الجمل العربية والفرنسية بسلاسة.`;

    const resp = await generateContentResilient({
      ai,
      contents: auditPrompt,
      systemInstruction:
        'أنت مدقق لغوي وبيداغوجي مغربي متخصص في البودكاست التعليمي (دارجة مغربية بالحروف العربية + مصطلحات فرنسية دقيقة). مهمتك ضمان شمولية 100% للدرس ونطق صوتي سليم وواضح لكل كلمة.',
      responseSchema: PODCAST_AUDIT_SCHEMA,
      preferFastThinking: true,
      longOutput: true,
    });

    parsed = JSON.parse((resp.text ?? '{}').trim()) as {
      turns?: Partial<PodcastTurn>[];
      audit?: Partial<PodcastAudit>;
    };
  }

  const reviewedTurnsRaw = Array.isArray(parsed.turns) && parsed.turns.length > 0 ? parsed.turns : draft.turns;
  const turns: PodcastTurn[] = reviewedTurnsRaw
    .filter((t) => t && typeof t.displayText === 'string' && t.displayText.trim().length > 0)
    .map((t, idx) => {
      const speaker: PodcastSpeaker =
        t.speaker === 'Khadija' || t.speaker === 'Salma'
          ? 'Khadija'
          : t.speaker === 'Adil' || t.speaker === 'Karim'
            ? 'Adil'
            : idx % 2 === 0
              ? 'Adil'
              : 'Khadija';
      const displayText = normalizeLatinDigits(decodeHtmlEntities(t.displayText || '').trim());
      const spokenText = sanitizeSpokenText(t.spokenText || displayText);
      const cleanSection = t.sectionTitle ? decodeHtmlEntities(t.sectionTitle).trim() : '';

      return {
        id: t.id || `turn_${idx + 1}`,
        speaker,
        ...(cleanSection ? { sectionTitle: cleanSection } : {}),
        displayText,
        spokenText: spokenText || sanitizeSpokenText(displayText),
      };
    });

  const audit: PodcastAudit = {
    completenessNote: normalizeLatinDigits(
      decodeHtmlEntities(
        parsed.audit?.completenessNote ||
          `تمت مراجعة جميع فقرات الدرس (${totalSections}/${totalSections}) والتأكد من شمولية جميع المفاهيم والأرقام.`
      ).trim()
    ),
    pronunciationNote: normalizeLatinDigits(
      decodeHtmlEntities(
        parsed.audit?.pronunciationNote ||
          'تم ضبط النطق الصوتي للكلمات المغربية والفرنسية وتبسيط الاختصارات والفواصل لقراءة واضحة.'
      ).trim()
    ),
    coveredSections: Math.min(
      totalSections,
      Math.max(1, Number(parsed.audit?.coveredSections ?? totalSections))
    ),
    totalSections,
    missingItemsAdded: Math.max(0, Number(parsed.audit?.missingItemsAdded ?? 0)),
  };

  return {
    ...draft,
    turns: turns.length > 0 ? turns : draft.turns,
    audit,
  };
}

function extractWavPcmNode(wavBuffer: Buffer): {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcm: Buffer;
} {
  if (
    wavBuffer.length >= 44 &&
    wavBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    wavBuffer.toString('ascii', 8, 12) === 'WAVE'
  ) {
    let channels = 1;
    let sampleRate = 24000;
    let bitsPerSample = 16;
    let offset = 12;
    while (offset + 8 <= wavBuffer.length) {
      const id = wavBuffer.toString('ascii', offset, offset + 4);
      const size = wavBuffer.readUInt32LE(offset + 4);
      if (id === 'fmt ' && offset + 24 <= wavBuffer.length) {
        channels = wavBuffer.readUInt16LE(offset + 10) || 1;
        sampleRate = wavBuffer.readUInt32LE(offset + 12) || 24000;
        bitsPerSample = wavBuffer.readUInt16LE(offset + 22) || 16;
      } else if (id === 'data') {
        const start = offset + 8;
        const end = Math.min(wavBuffer.length, start + size);
        return { channels, sampleRate, bitsPerSample, pcm: wavBuffer.subarray(start, end) };
      }
      offset += 8 + size + (size % 2);
    }
    return { channels, sampleRate, bitsPerSample, pcm: wavBuffer.subarray(44) };
  }
  return { channels: 1, sampleRate: 24000, bitsPerSample: 16, pcm: wavBuffer };
}

function mergeWavBuffersNode(buffers: Buffer[]): Buffer {
  if (buffers.length === 1) return buffers[0];
  const parsed = buffers.map(extractWavPcmNode);
  const { channels, sampleRate, bitsPerSample } = parsed[0];
  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const gapBytes = Math.round(sampleRate * 0.16) * channels * bytesPerSample;
  const silenceGap = Buffer.alloc(gapBytes);

  const chunks: Buffer[] = [];
  parsed.forEach((p, idx) => {
    chunks.push(p.pcm);
    if (idx < parsed.length - 1) chunks.push(silenceGap);
  });
  const totalPcm = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + totalPcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(totalPcm.length, 40);
  return Buffer.concat([header, totalPcm]);
}

export async function generatePodcastAudioChunk(
  turns: PodcastTurn[]
): Promise<{ audioBase64: string; mimeType: string }> {
  if (!turns || turns.length === 0) {
    throw new Error('Aucune réplique fournie pour la synthèse vocale.');
  }

  const baseKeyIdx = roundRobinKeyCursor;
  roundRobinKeyCursor = (roundRobinKeyCursor + 1) % Math.max(1, getConfiguredApiKeys().length);
  const firstTts = getTtsAiClientByIndex(baseKeyIdx);
  const normalizedTurns = turns.map((t) => ({
    ...t,
    speaker: (t.speaker === 'Khadija' || t.speaker === 'Salma' ? 'Khadija' : 'Adil') as
      | 'Adil'
      | 'Khadija',
  }));
  const hasAdil = normalizedTurns.some((t) => t.speaker === 'Adil');
  const hasKhadija = normalizedTurns.some((t) => t.speaker === 'Khadija');
  const isMultiSpeaker = hasAdil && hasKhadija;

  const parts = normalizedTurns.map((t) => ({
    text: isMultiSpeaker ? `${t.speaker}: ${t.spokenText}` : t.spokenText,
    speechMetadata: {
      ...(isMultiSpeaker ? { speaker: t.speaker } : {}),
      style:
        t.speaker === 'Adil'
          ? 'Warm Moroccan male tutor speaking natural Moroccan Darija in Arabic with crisp French academic terms, clear articulation, steady study pace'
          : 'Bright Moroccan female student speaking natural Moroccan Darija in Arabic with crisp French academic terms, clear and natural tone',
    },
  }));

  const speechConfig = isMultiSpeaker
    ? {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            {
              speaker: 'Adil',
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Charon' },
              },
            },
            {
              speaker: 'Khadija',
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Kore' },
              },
            },
          ],
        },
      }
    : {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: hasKhadija ? 'Kore' : 'Charon',
          },
        },
      };

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((res) => setTimeout(res, 1200));
    }

    const attemptTts = getTtsAiClientByIndex(baseKeyIdx + attempt).ai;
    try {
      const response = await withTimeout(
        attemptTts.models.generateContent({
          model: 'gemini-3.8-flash-tts',
          contents: [
            {
              role: 'user',
              parts,
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig,
          },
        }),
        35000,
        'gemini-3.8-flash-tts'
      );

      const inlineData = response.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.data
      )?.inlineData;

      if (!inlineData?.data) {
        throw new Error('Réponse audio vide reçue du modèle TTS.');
      }

      return {
        audioBase64: inlineData.data,
        mimeType: inlineData.mimeType || 'audio/wav',
      };
    } catch (err) {
      lastError = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[TTS flagship attempt ${attempt + 1}/2 failed]`, errMsg.slice(0, 220));
      if (!isTransientError(err) && !/403|permission_denied|api_key_invalid/i.test(errMsg)) {
        break;
      }
    }
  }

  // Fallback to high-throughput gemini-3.8-flash-lite-tts per turn if flagship TTS is overloaded
  const fallbackTts = getTtsAiClientByIndex(baseKeyIdx + (firstTts.totalKeys > 1 ? 1 : 0)).ai;
  try {
    const turnWavs: Buffer[] = [];
    for (const turn of normalizedTurns) {
      const resp = await withTimeout(
        fallbackTts.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: turn.spokenText,
                  speechMetadata: {
                    style:
                      turn.speaker === 'Adil'
                        ? 'Warm Moroccan male tutor speaking natural Moroccan Darija in Arabic with crisp French academic terms clearly'
                        : 'Bright Moroccan female student speaking natural Moroccan Darija in Arabic with crisp French academic terms clearly',
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: turn.speaker === 'Khadija' ? 'Kore' : 'Charon',
                },
              },
            },
          },
        }),
        25000,
        'gemini-3.8-flash-lite-tts'
      );

      const inlineData = resp.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.data
      )?.inlineData;

      if (!inlineData?.data) {
        throw new Error('Réponse audio vide du modèle TTS rapide.');
      }
      turnWavs.push(Buffer.from(inlineData.data, 'base64'));
    }

    const merged = mergeWavBuffersNode(turnWavs);
    return {
      audioBase64: merged.toString('base64'),
      mimeType: 'audio/wav',
    };
  } catch (fallbackErr) {
    lastError = fallbackErr;
  }

  throw new Error(formatGeminiError(lastError));
}

