import type {
  MindMapData,
  PodcastAudit,
  PodcastData,
  PodcastTurn,
  QcmFormat,
  QcmQuestion,
} from '../src/types/cahier.ts';

interface OpenAiCompatMessage {
  content?: string | Array<{ type?: string; text?: string }>;
}

interface OpenAiCompatResponse {
  choices?: Array<{
    message?: OpenAiCompatMessage;
  }>;
  error?: {
    message?: string;
    code?: string | number;
  };
}

export interface ExternalQcmBatchParams {
  lessonTitle: string;
  subject: string;
  lessonCompact: Array<{ title: string; content: string }>;
  batchCount: number;
  format: QcmFormat;
  formatInstruction: string;
  difficultyInstruction: string;
  existingPrompts: string[];
  onProgress?: (detail: string) => void;
}

export interface ExternalQcmBatchResult {
  provider: 'groq' | 'openrouter';
  model: string;
  title: string;
  questions: Array<{
    type: QcmQuestion['type'];
    prompt: string;
    options: string[];
    correctIndices: number[];
    explanationFrench: string;
    explanationDarija: string;
    sectionRef: string;
  }>;
}

function parseKeyList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function hasExternalQcmProviderConfigured(): boolean {
  return (
    parseKeyList(process.env.GROQ_API_KEY).length > 0 ||
    parseKeyList(process.env.OPENROUTER_API_KEY).length > 0
  );
}

function extractMessageText(msg: OpenAiCompatMessage | undefined): string {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function extractJsonObject(raw: string): Record<string, unknown> {
  // Strip optional reasoning blocks (<think>...</think>) and markdown code fences
  let cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    }
    throw new Error('Réponse JSON invalide reçue du modèle externe.');
  }
}

function normalizeQuestionType(rawType: unknown, fallbackFormat: QcmFormat): QcmQuestion['type'] {
  if (
    rawType === 'single_choice' ||
    rawType === 'multiple_choice' ||
    rawType === 'true_false' ||
    rawType === 'clinical_case'
  ) {
    return rawType;
  }
  if (fallbackFormat === 'mixed') return 'single_choice';
  return fallbackFormat;
}

function validateAndNormalizeExternalQcm(
  parsed: Record<string, unknown>,
  fallbackTitle: string,
  format: QcmFormat,
  batchCount: number
): { title: string; questions: ExternalQcmBatchResult['questions'] } {
  const title =
    typeof parsed.title === 'string' && parsed.title.trim()
      ? parsed.title.trim()
      : fallbackTitle;

  const rawQuestions = Array.isArray(parsed.questions) ? parsed.questions : [];
  const normalized: ExternalQcmBatchResult['questions'] = [];

  for (const item of rawQuestions) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    const qType = normalizeQuestionType(q.type, format);
    const prompt = typeof q.prompt === 'string' ? q.prompt.trim() : '';
    if (!prompt) continue;

    let options = Array.isArray(q.options)
      ? q.options.map((o) => String(o ?? '').trim()).filter(Boolean)
      : [];

    if (qType === 'true_false') {
      options = ['Vrai', 'Faux'];
    } else if (options.length < 2) {
      continue;
    } else if (options.length > 4) {
      options = options.slice(0, 4);
    }

    const rawCorrect = Array.isArray(q.correctIndices) ? q.correctIndices : [];
    let correctIndices = rawCorrect
      .map((n) => Math.floor(Number(n)))
      .filter((n) => Number.isFinite(n) && n >= 0 && n < options.length);
    correctIndices = Array.from(new Set(correctIndices)).sort((a, b) => a - b);

    if (qType === 'single_choice' || qType === 'true_false') {
      correctIndices = [correctIndices[0] ?? 0];
    } else if (correctIndices.length === 0) {
      correctIndices = [0];
    }

    const explanationFrench =
      typeof q.explanationFrench === 'string' && q.explanationFrench.trim()
        ? q.explanationFrench.trim()
        : 'Voir la règle correspondante dans le cours.';

    const explanationDarija =
      typeof q.explanationDarija === 'string' && q.explanationDarija.trim()
        ? q.explanationDarija.trim()
        : 'هاد الجواب هو الصحيح حسب القاعدة المذكورة فالدرس.';

    const sectionRef =
      typeof q.sectionRef === 'string' && q.sectionRef.trim()
        ? q.sectionRef.trim()
        : fallbackTitle;

    normalized.push({
      type: qType,
      prompt,
      options,
      correctIndices,
      explanationFrench,
      explanationDarija,
      sectionRef,
    });
  }

  const minAcceptable = batchCount >= 4 ? Math.max(2, Math.floor(batchCount * 0.6)) : 1;
  if (normalized.length < minAcceptable) {
    throw new Error(
      `Nombre de questions insuffisant (${normalized.length}/${batchCount}) depuis le modèle externe.`
    );
  }

  return {
    title,
    questions: normalized.slice(0, batchCount),
  };
}

async function callOpenAiCompatibleJson(params: {
  endpoint: string;
  apiKey: string;
  model: string;
  extraHeaders?: Record<string, string>;
  systemPrompt: string;
  userPrompt: string;
  useJsonMode: boolean;
  timeoutMs: number;
  maxTokens?: number;
  temperature?: number;
}): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const body: Record<string, unknown> = {
      model: params.model,
      messages: [
        { role: 'system', content: params.systemPrompt },
        { role: 'user', content: params.userPrompt },
      ],
      temperature: params.temperature ?? 0.35,
      max_tokens: params.maxTokens ?? 7000,
    };
    if (params.useJsonMode) {
      body.response_format = { type: 'json_object' };
    }

    const response = await fetch(params.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
        ...(params.extraHeaders || {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let payload: OpenAiCompatResponse = {};
    try {
      payload = JSON.parse(rawText) as OpenAiCompatResponse;
    } catch {
      throw new Error(`HTTP ${response.status}: ${rawText.slice(0, 180)}`);
    }

    if (!response.ok) {
      const errMsg = payload?.error?.message || `HTTP ${response.status}`;
      throw new Error(`HTTP ${response.status}: ${errMsg}`);
    }

    const content = extractMessageText(payload.choices?.[0]?.message);
    if (!content.trim()) {
      throw new Error('Réponse vide du modèle externe.');
    }

    return extractJsonObject(content);
  } finally {
    clearTimeout(timer);
  }
}

async function tryExternalJsonCompletion<T>(params: {
  taskLabel: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  openRouterTitle: string;
  validate: (parsed: Record<string, unknown>) => T;
  onAttempt?: (provider: 'groq' | 'openrouter', model: string, kIdx: number, mIdx: number) => void;
}): Promise<{ provider: 'groq' | 'openrouter'; model: string; data: T } | null> {
  const groqKeys = parseKeyList(process.env.GROQ_API_KEY);
  const openRouterKeys = parseKeyList(process.env.OPENROUTER_API_KEY);

  if (groqKeys.length === 0 && openRouterKeys.length === 0) {
    return null;
  }

  const groqModels = ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
  for (let kIdx = 0; kIdx < groqKeys.length; kIdx++) {
    const apiKey = groqKeys[kIdx];
    for (let mIdx = 0; mIdx < groqModels.length; mIdx++) {
      const model = groqModels[mIdx];
      try {
        params.onAttempt?.('groq', model, kIdx, mIdx);
        const parsed = await callOpenAiCompatibleJson({
          endpoint: 'https://api.groq.com/openai/v1/chat/completions',
          apiKey,
          model,
          systemPrompt: params.systemPrompt,
          userPrompt: params.userPrompt,
          useJsonMode: true,
          timeoutMs: params.timeoutMs ?? 40000,
          maxTokens: params.maxTokens ?? 7000,
          temperature: params.temperature ?? 0.35,
        });
        const validated = params.validate(parsed);
        return { provider: 'groq', model, data: validated };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[External ${params.taskLabel} Groq ${model} key #${kIdx + 1} failed]`, msg.slice(0, 200));
        if (/401|403|invalid api key|unauthorized/i.test(msg)) {
          break;
        }
      }
    }
  }

  for (let kIdx = 0; kIdx < openRouterKeys.length; kIdx++) {
    const apiKey = openRouterKeys[kIdx];
    for (const useJsonMode of [true, false]) {
      try {
        params.onAttempt?.('openrouter', 'openrouter/free', kIdx, useJsonMode ? 0 : 1);
        const parsed = await callOpenAiCompatibleJson({
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey,
          model: 'openrouter/free',
          extraHeaders: {
            'X-Title': params.openRouterTitle,
          },
          systemPrompt: params.systemPrompt,
          userPrompt: params.userPrompt,
          useJsonMode,
          timeoutMs: (params.timeoutMs ?? 40000) + 5000,
          maxTokens: params.maxTokens ?? 7000,
          temperature: params.temperature ?? 0.35,
        });
        const validated = params.validate(parsed);
        return { provider: 'openrouter', model: 'openrouter/free', data: validated };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[External ${params.taskLabel} OpenRouter jsonMode=${useJsonMode} key #${kIdx + 1} failed]`,
          msg.slice(0, 200)
        );
        if (/401|403|invalid|unauthorized/i.test(msg)) {
          break;
        }
        if (useJsonMode && !/response_format|json_object|400/i.test(msg)) {
          break;
        }
      }
    }
  }

  return null;
}

function trimLessonCompactJson(items: unknown, maxChars = 28000): string {
  let raw = JSON.stringify(items);
  if (raw.length > maxChars) {
    raw = raw.slice(0, maxChars);
  }
  return raw;
}

function buildExternalQcmPrompts(params: ExternalQcmBatchParams): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt =
    'Tu es un professeur examinateur universitaire rigoureux. Tu réponds EXCLUSIVEMENT par un objet JSON valide sans aucun texte avant ou après. Toutes les explications en Darija ("explanationDarija") doivent OBLIGATOIREMENT être écrites en lettres ARABES (الدارجة المغربية بالحروف العربية، مثل: "هاد الجواب صحيح حيت...") avec des chiffres latins 1 2 3, JAMAIS en Arabizi (jamais 3dna, dyal, bach). Le français doit être en UTF-8 pur avec vrais accents (é, è, à, ç), JAMAIS d’entités HTML.';

  const existingNote =
    params.existingPrompts.length > 0
      ? `\n- IMPORTANT : Ne répète AUCUNE de ces questions déjà générées :\n${params.existingPrompts
          .map((p, idx) => `  ${idx + 1}. ${p.slice(0, 110)}`)
          .join('\n')}`
      : '';

  const compactJson = trimLessonCompactJson(params.lessonCompact, 28000);

  const userPrompt = `Génère exactement ${params.batchCount} questions QCM rigoureuses basées STRICTEMENT sur ce cours :
Titre du cours : ${params.lessonTitle} (${params.subject})

Contenu du cours :
${compactJson}

Contraintes :
- Nombre exact de questions : ${params.batchCount}
- Format : ${params.formatInstruction}
- Nombre de choix STRICT : chaque question (hors Vrai/Faux) doit avoir EXACTEMENT 4 propositions (A, B, C, D), JAMAIS 5.
- Difficulté : ${params.difficultyInstruction}${existingNote}

Retourne STRICTEMENT un objet JSON avec cette structure exacte :
{
  "title": "QCM — ${params.lessonTitle}",
  "questions": [
    {
      "id": "q_1",
      "type": "single_choice",
      "prompt": "Question claire en français ?",
      "options": ["Choix A", "Choix B", "Choix C", "Choix D"],
      "correctIndices": [0],
      "explanationFrench": "Justification précise citant la règle du cours.",
      "explanationDarija": "هاد الجواب صحيح حيت ...",
      "sectionRef": "Nom de la section concernée"
    }
  ]
}`;

  return { systemPrompt, userPrompt };
}

/**
 * Generates a QCM batch using dedicated free external providers (Groq, OpenRouter)
 * when configured in server Secrets, preserving Gemini's quota for lessons/TTS.
 * Returns null if no external key is configured or all external attempts fail (triggering Gemini fallback).
 */
export async function tryGenerateQcmExternal(
  params: ExternalQcmBatchParams
): Promise<ExternalQcmBatchResult | null> {
  const { systemPrompt, userPrompt } = buildExternalQcmPrompts(params);
  const fallbackTitle = `QCM — ${params.lessonTitle}`;

  const res = await tryExternalJsonCompletion({
    taskLabel: 'QCM',
    systemPrompt,
    userPrompt,
    openRouterTitle: 'Mon Cahier QCM',
    timeoutMs: 40000,
    maxTokens: 7000,
    temperature: 0.35,
    onAttempt: (provider, _model, kIdx, mIdx) => {
      if (provider === 'groq') {
        if (mIdx === 0 && kIdx === 0) {
          params.onProgress?.(
            'إنشاء الأسئلة عبر الخادم السريع المخصص للـ QCM (بدون استهلاك رصيد الدروس)...'
          );
        } else {
          params.onProgress?.('متابعة إنشاء الأسئلة بنموذج QCM احتياطي...');
        }
      } else {
        params.onProgress?.(
          'إنشاء الأسئلة عبر نموذج OpenRouter المجاني (بدون استهلاك رصيد الدروس)...'
        );
      }
    },
    validate: (parsed) =>
      validateAndNormalizeExternalQcm(parsed, fallbackTitle, params.format, params.batchCount),
  });

  if (!res) return null;
  return {
    provider: res.provider,
    model: res.model,
    title: res.data.title,
    questions: res.data.questions,
  };
}

/**
 * Generates a structured bilingual Mind Map via Groq / OpenRouter to keep Gemini quota for PDF/PPTX & TTS.
 */
export async function tryGenerateMindMapExternal(params: {
  lessonTitle: string;
  subject: string;
  lessonCompact: Array<Record<string, unknown>>;
}): Promise<Partial<MindMapData> | null> {
  const compactJson = trimLessonCompactJson(params.lessonCompact, 28000);

  const systemPrompt =
    'Tu es un expert en pédagogie visuelle et mind-mapping universitaire bilingue (Français UTF-8 pur sans entités HTML + Darija marocaine OBLIGATOIREMENT en lettres ARABES, jamais en Arabizi). Tu réponds EXCLUSIVEMENT par un objet JSON valide sans aucun texte avant ou après.';

  const userPrompt = `Transforme ce cours complet en une CARTE MENTALE (Schéma / خريطة ذهنية) bilingue claire, visuelle et ultra-structurée pour réviser rapidement avant un examen.

Titre du cours : ${params.lessonTitle} (${params.subject})

Contenu du cours :
${compactJson}

RÈGLES STRICTES :
1. COUVERTURE 100% : Tous les concepts importants, types, étapes, définitions, chiffres, formules et exemples doivent apparaître.
2. ULTRA-SCANNABLE : Pas de longs paragraphes ! Chaque nœud enfant ("label") doit faire 3 à 10 mots max. Valeurs exactes/exemples courts dans "detail".
3. STRUCTURE LOGIQUE : 4 à 8 branches principales avec des couleurs variées parmi : "red", "green", "blue", "purple", "amber", "teal", "emerald", "rose", et 1 emoji pertinent par branche.
4. BILINGUE : Français UTF-8 pur + Darija marocaine en lettres ARABES (chiffres latins 1 2 3 uniquement, JAMAIS ١ ٢ ٣, JAMAIS d'Arabizi).
5. POINTS CLÉS : "isKeyPoint": true pour les définitions fondamentales, seuils/chiffres à retenir et exceptions.

Retourne STRICTEMENT un objet JSON avec cette structure exacte :
{
  "centerLabel": "Titre central court (2 à 6 mots)",
  "centerDarija": "العنوان بالدارجة بالحروف العربية",
  "branches": [
    {
      "id": "branch_1",
      "title": "Titre de la branche (2 à 6 mots)",
      "darija": "ترجمة قصيرة بالدارجة",
      "emoji": "🧠",
      "color": "blue",
      "summary": "Résumé court en 1 ligne",
      "children": [
        {
          "id": "node_1_1",
          "label": "Concept clé court (3 à 10 mots)",
          "darija": "شرح قصير بالدارجة",
          "detail": "Chiffre, formule ou exemple court optionnel",
          "isKeyPoint": true
        }
      ]
    }
  ]
}`;

  const res = await tryExternalJsonCompletion<Partial<MindMapData>>({
    taskLabel: 'MindMap',
    systemPrompt,
    userPrompt,
    openRouterTitle: 'Mon Cahier MindMap',
    timeoutMs: 42000,
    maxTokens: 7500,
    temperature: 0.35,
    validate: (parsed) => {
      const rawBranches = Array.isArray(parsed.branches) ? parsed.branches : [];
      const validBranches = rawBranches.filter(
        (b): b is Record<string, unknown> =>
          Boolean(b) &&
          typeof b === 'object' &&
          typeof (b as Record<string, unknown>).title === 'string' &&
          String((b as Record<string, unknown>).title).trim().length > 0 &&
          Array.isArray((b as Record<string, unknown>).children) &&
          ((b as Record<string, unknown>).children as unknown[]).length > 0
      );
      if (validBranches.length < 2) {
        throw new Error('Carte mentale incomplète reçue du modèle externe.');
      }
      return parsed as Partial<MindMapData>;
    },
  });

  return res ? res.data : null;
}

/**
 * Generates a Darija + French educational podcast dialogue script via Groq / OpenRouter.
 */
export async function tryGeneratePodcastScriptExternal(params: {
  lessonTitle: string;
  subject: string;
  lessonCompact: Array<Record<string, unknown>>;
  minTurns: number;
  maxTurns: number;
}): Promise<Partial<PodcastData> | null> {
  const compactJson = trimLessonCompactJson(params.lessonCompact, 28000);

  const systemPrompt =
    'أنت أستاذ مغربي ومعد بودكاست تعليمي. كتشرح الدروس بالدارجة المغربية الأصيلة (بالحروف العربية فقط، بدون عربيزي وبدون إنجليزية) مع إدماج المصطلحات العلمية الدقيقة بالفرنسية وسط كلام الدارجة بشكل طبيعي وواضح جداً. كترد حصرياً بملف JSON صالح فقط بدون أي نص زائد قبله أو بعده.';

  const userPrompt = `حول هاد الدرس كامل لبودكاست تعليمي مغربي مفصل وشامل بالدارجة المغربية والمصطلحات الفرنسية بين Adil و Khadija:
- Adil : كيشرح كل فقرة وتفصيل ومثال بالدارجة المغربية الواضحة ومعاها المصطلحات العلمية بالفرنسية.
- Khadija : كتسول أسئلة ذكية ديال الامتحان، كتطلب التوضيح فالنقط الصعيبة، وكتلخص الأفكار المهمة.

عنوان الدرس: ${params.lessonTitle} (${params.subject})

محتوى الدرس:
${compactJson}

القواعد الإلزامية:
1. اللغة الأساسية هي الدارجة المغربية بالحروف العربية (حوالي 75% دارجة مغربية + 25% مصطلحات فرنسية):
   - ممنوع جمل كاملة بالفرنسية بوحدها، وممنوع Arabizi (بحال hadchi, kayn, bach)، وممنوع الإنجليزية نهائياً.
   - العنوان الفرنسي "title" والملخص "summary" بالفرنسية فقط، والحوار ("displayText" و "spokenText") بالدارجة المغربية بالحروف العربية + المصطلحات الفرنسية.
2. عدد التدخلات بالتناوب بين Adil و Khadija: ما بين ${params.minTurns} و ${params.maxTurns} تدخل، يغطي 100% من فقرات الدرس بالترتيب مع أمثلة وتنبيهات الامتحان (3 إلى 6 جمل فكل تدخل).
3. نص الصوت ("spokenText"): بلا إيموجي وبلا رموز (* أو #)، غير الفواصل والنقط والأرقام اللاتينية 1 2 3 مع فراغ قبل وبعد كل كلمة فرنسية أو رقم.

أرجع فقط JSON بهذه البنية الدقيقة:
{
  "title": "Titre de l'épisode en français",
  "titleDarija": "عنوان الحلقة بالدارجة المغربية",
  "summary": "Résumé court de l'épisode en français (1 phrase).",
  "turns": [
    {
      "id": "turn_1",
      "speaker": "Adil",
      "sectionTitle": "Nom exact de la section en français",
      "displayText": "الحوار بالدارجة المغربية بالحروف العربية مع les termes scientifiques بالفرنسية...",
      "spokenText": "الحوار منقي للنطق بلا رموز ومع فراغ حول المصطلحات الفرنسية والأرقام 1 2 3"
    }
  ]
}`;

  const res = await tryExternalJsonCompletion<Partial<PodcastData>>({
    taskLabel: 'PodcastScript',
    systemPrompt,
    userPrompt,
    openRouterTitle: 'Mon Cahier Podcast',
    timeoutMs: 45000,
    maxTokens: 7800,
    temperature: 0.4,
    validate: (parsed) => {
      const rawTurns = Array.isArray(parsed.turns) ? parsed.turns : [];
      const validTurns = rawTurns.filter(
        (t): t is Record<string, unknown> =>
          Boolean(t) &&
          typeof t === 'object' &&
          typeof (t as Record<string, unknown>).displayText === 'string' &&
          String((t as Record<string, unknown>).displayText).trim().length > 10
      );
      if (validTurns.length < 4) {
        throw new Error('Script podcast trop court reçu du modèle externe.');
      }
      // Verify output actually contains Arabic script (Darija) rather than pure French
      const combinedText = validTurns
        .map((t) => String(t.displayText || ''))
        .join(' ');
      if (!/[\u0600-\u06FF]{8,}/.test(combinedText)) {
        throw new Error('Script podcast sans DARIJA en caractères arabes.');
      }
      return parsed as Partial<PodcastData>;
    },
  });

  return res ? res.data : null;
}

/**
 * Reviews and refines podcast completeness + TTS pronunciation via Groq / OpenRouter.
 */
export async function tryReviewPodcastScriptExternal(params: {
  totalSections: number;
  lessonCompact: Array<Record<string, unknown>>;
  draftTurns: PodcastTurn[];
}): Promise<{ turns?: Partial<PodcastTurn>[]; audit?: Partial<PodcastAudit> } | null> {
  const compactJson = trimLessonCompactJson(params.lessonCompact, 18000);
  let draftJson = JSON.stringify(params.draftTurns);
  if (draftJson.length > 18000) {
    draftJson = draftJson.slice(0, 18000);
  }

  const systemPrompt =
    'أنت مدقق لغوي وبيداغوجي مغربي متخصص في البودكاست التعليمي (دارجة مغربية بالحروف العربية + مصطلحات فرنسية دقيقة). مهمتك ضمان شمولية 100% للدرس ونطق صوتي سليم وواضح لكل كلمة. كترد حصرياً بملف JSON صالح فقط.';

  const userPrompt = `قم بمراجعة دقيقة لهذا البودكاست مقارنةً مع جميع فقرات الدرس الأصلية (${params.totalSections} فقرات):

الدرس الأصلي:
${compactJson}

مسودة البودكاست للمراجعة:
${draftJson}

قم بالتحقق وإصلاح أي نقص:
1. مراجعة الشمولية 100%: تأكد أن كل فقرة، تعريف، رقم، قاعدة، ومثال مهم موجود. إذا تنسات أي حاجة مهمة زيدها وسط الحوار واحسب عدد الإضافات في missingItemsAdded.
2. مراجعة النطق والدارجة المغربية بالحروف العربية (ممنوع Arabizi وممنوع الإنجليزية):
   - في "spokenText": الاختصارات بحال ESSP, CHP, CHR, CHU كتّبها واضحة للنطق (مثلاً "C. H. P.") وبدّل الرموز بحال / أو % لكلمات طبيعية ("و"، "في المئة") وزيد فواصل ونقط طبيعية.

أرجع فقط JSON بهذه البنية الدقيقة:
{
  "turns": [
    {
      "id": "turn_1",
      "speaker": "Adil",
      "sectionTitle": "Nom de section",
      "displayText": "...",
      "spokenText": "..."
    }
  ],
  "audit": {
    "completenessNote": "ملاحظة قصيرة حول شمولية الدرس",
    "pronunciationNote": "ملاحظة قصيرة حول تصحيح النطق",
    "coveredSections": ${params.totalSections},
    "missingItemsAdded": 0
  }
}`;

  const res = await tryExternalJsonCompletion<{
    turns?: Partial<PodcastTurn>[];
    audit?: Partial<PodcastAudit>;
  }>({
    taskLabel: 'PodcastReview',
    systemPrompt,
    userPrompt,
    openRouterTitle: 'Mon Cahier Podcast Audit',
    timeoutMs: 42000,
    maxTokens: 7800,
    temperature: 0.25,
    validate: (parsed) => {
      const rawTurns = Array.isArray(parsed.turns) ? parsed.turns : [];
      if (rawTurns.length < 4) {
        throw new Error('Révision podcast incomplète reçue du modèle externe.');
      }
      return parsed as { turns?: Partial<PodcastTurn>[]; audit?: Partial<PodcastAudit> };
    },
  });

  return res ? res.data : null;
}

