import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  processLessonToCahier,
  extractFiguresForExistingLesson,
  suggestSmartWebFiguresForSections,
  generateQcmFromLesson,
  generateMindMapFromLesson,
  generatePodcastScriptFromLesson,
  reviewPodcastScript,
  generatePodcastAudioChunk,
  formatGeminiError,
  type CahierDetailLevel,
  type SectionSummaryForFigures,
} from './server/geminiService.ts';
import { requireFirebaseAuth } from './server/firebaseAuth.ts';
import type { CahierData, PodcastData, PodcastTurn, QcmDifficulty, QcmFormat } from './src/types/cahier.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
const PORT =
  process.env.NODE_ENV === 'production' && !process.env.NGINX_PORT && process.env.PORT
    ? Number(process.env.PORT) || 3000
    : 3000;

app.use(express.json({ limit: '15mb' }));

// Baseline iframe-compatible HTTP security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

const VALID_QCM_FORMATS = new Set<QcmFormat>([
  'single_choice',
  'multiple_choice',
  'true_false',
  'clinical_case',
  'mixed',
]);
const VALID_QCM_DIFFICULTIES = new Set<QcmDifficulty>(['facile', 'moyen', 'difficile']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 40 * 1024 * 1024, // 40MB max
  },
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

function decodeUploadFilename(raw: string): string {
  if (!raw) return 'cours';
  try {
    // Multer parses multipart header filenames as latin1; recover UTF-8 accents (e.g., séance)
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    if (!decoded.includes('\uFFFD') && decoded !== raw && /[\u00C0-\u024F\u0600-\u06FF]/.test(decoded)) {
      return decoded;
    }
  } catch {
    // ignore
  }
  return raw;
}

app.post('/api/cahier/process', requireFirebaseAuth, (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);

  upload.single('file')(req, res, async (uploadErr: unknown) => {
    // Set SSE headers only after multer drains the multipart body (avoids HTTP/2 proxy stalls)
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let responseClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        responseClosed = true;
      }
    });

    const keepAliveTimer = setInterval(() => {
      if (!responseClosed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 8000);

    const sendEvent = (event: string, data: unknown) => {
      if (!responseClosed && !res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      if (uploadErr) {
        const code = (uploadErr as { code?: string })?.code;
        if (code === 'LIMIT_FILE_SIZE') {
          sendEvent('error', {
            message: 'حجم الملف فات الحد الأقصى (40 MB). صغّرو أو قسمو وعاود رفعو.',
          });
          return;
        }
        sendEvent('error', {
          message: 'وقع مشكل فـ استلام الملف. عاود اختار الملف وجرب من جديد.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        sendEvent('error', { message: 'Aucun fichier PDF ou PPTX reçu.' });
        return;
      }

      const originalName = decodeUploadFilename(file.originalname || 'cours');
      const lower = originalName.toLowerCase();
      const isPdf = lower.endsWith('.pdf') || file.mimetype === 'application/pdf';
      const isPptx =
        lower.endsWith('.pptx') ||
        file.mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

      if (!isPdf && !isPptx) {
        if (lower.endsWith('.ppt') || file.mimetype === 'application/vnd.ms-powerpoint') {
          sendEvent('error', {
            message:
              'هاد الملف بصيغة PowerPoint قديمة (.ppt). افتحو فـ PowerPoint أو Google Slides وحفظو كـ .pptx أو .pdf وعاود رفعو. (Ancien format .ppt non supporté — enregistrez en .pptx ou .pdf.)',
          });
          return;
        }
        sendEvent('error', { message: 'Format non supporté. Veuillez envoyer un fichier PDF ou PPTX.' });
        return;
      }

      const customRules =
        typeof req.body.customRules === 'string' ? req.body.customRules.slice(0, 15000) : '';
      const subjectHint =
        typeof req.body.subjectHint === 'string' ? req.body.subjectHint.slice(0, 160) : '';
      const rawDetail = typeof req.body.detailLevel === 'string' ? req.body.detailLevel : 'equilibre';
      const detailLevel: CahierDetailLevel =
        rawDetail === 'court' || rawDetail === 'equilibre' || rawDetail === 'complet'
          ? rawDetail
          : 'equilibre';

      const sizeLabel =
        file.size >= 1_000_000
          ? `${(file.size / 1_000_000).toFixed(2)} MB`
          : `${Math.max(1, Math.round(file.size / 1_000))} KB`;

      sendEvent('progress', {
        step: 'upload',
        detail: `استلام الملف كاملاً "${originalName}" (${sizeLabel})...`,
      });

      const result = await processLessonToCahier({
        buffer: file.buffer,
        fileName: originalName,
        fileType: isPdf ? 'pdf' : 'pptx',
        customRules,
        subjectHint,
        detailLevel,
        onProgress: (step, detail) => {
          sendEvent('progress', { step, detail });
        },
      });

      sendEvent('complete', result);
    } catch (error) {
      const message = formatGeminiError(error);
      sendEvent('error', { message });
    } finally {
      clearInterval(keepAliveTimer);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });
});

app.post('/api/cahier/extract-figures', requireFirebaseAuth, (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);

  upload.single('file')(req, res, async (uploadErr: unknown) => {
    try {
      if (uploadErr) {
        const code = (uploadErr as { code?: string })?.code;
        res.status(400).json({
          error:
            code === 'LIMIT_FILE_SIZE'
              ? 'حجم الملف فات الحد الأقصى (40 MB).'
              : 'وقع مشكل فاستلام الملف. عاود جرب.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'ختار ملف PDF أو PPTX ديال هاد الدرس.' });
        return;
      }

      const originalName = decodeUploadFilename(file.originalname || 'cours');
      const lower = originalName.toLowerCase();
      const isPdf = lower.endsWith('.pdf') || file.mimetype === 'application/pdf';
      const isPptx =
        lower.endsWith('.pptx') ||
        file.mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

      if (!isPdf && !isPptx) {
        res.status(400).json({ error: 'ختار ملف بصيغة PDF أو PPTX فقط.' });
        return;
      }

      const rawSectionsStr =
        typeof req.body.sectionsJson === 'string' ? req.body.sectionsJson.slice(0, 60_000) : '[]';
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(rawSectionsStr);
      } catch {
        res.status(400).json({ error: 'بيانات فقرات الدرس غير صالحة.' });
        return;
      }

      if (!Array.isArray(parsedRaw) || parsedRaw.length === 0) {
        res.status(400).json({ error: 'ما كاينينش فقرات فهاد الدرس.' });
        return;
      }

      const sections: SectionSummaryForFigures[] = parsedRaw.slice(0, 80).map((item, i) => {
        const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return {
          index: i,
          title: String(rec.title || `Section ${i + 1}`).trim().slice(0, 100),
          preview: String(rec.preview || '').trim().slice(0, 180),
        };
      });

      const result = await extractFiguresForExistingLesson({
        buffer: file.buffer,
        fileName: originalName,
        fileType: isPdf ? 'pdf' : 'pptx',
        sections,
      });

      res.json(result);
    } catch (error) {
      const message = formatGeminiError(error);
      res.status(500).json({ error: message });
    }
  });
});

app.post('/api/cahier/smart-figures', requireFirebaseAuth, async (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      lessonTitle?: unknown;
      subject?: unknown;
      sections?: unknown;
      singleSection?: unknown;
      maxTotal?: unknown;
    };

    if (!Array.isArray(body.sections) || body.sections.length === 0) {
      res.status(400).json({ error: 'ما كاينينش فقرات فهاد الدرس.' });
      return;
    }

    const lessonTitle = String(body.lessonTitle || 'Cours').trim().slice(0, 180);
    const subject = String(body.subject || '').trim().slice(0, 120);
    const singleSection = Boolean(body.singleSection) && body.sections.length === 1;

    const sections: SectionSummaryForFigures[] = body.sections.slice(0, 80).map((item, i) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const rawIdx = Math.floor(Number(rec.index));
      const safeIdx = Number.isFinite(rawIdx) && rawIdx >= 0 && rawIdx < 120 ? rawIdx : i;
      return {
        index: safeIdx,
        title: String(rec.title || `Section ${safeIdx + 1}`).trim().slice(0, 140),
        preview: String(rec.preview || '').trim().slice(0, 1000),
      };
    });

    const requestedMax = Number(body.maxTotal);
    const maxTotal = singleSection
      ? 1
      : Number.isFinite(requestedMax)
      ? Math.min(10, Math.max(1, Math.floor(requestedMax)))
      : 6;

    const result = await suggestSmartWebFiguresForSections({
      lessonTitle,
      subject,
      sections,
      maxTotal,
      forceIncludeSingle: singleSection,
    });

    res.json(result);
  } catch (error) {
    const message = formatGeminiError(error);
    res.status(500).json({ error: message });
  }
});

app.post('/api/qcm/generate', requireFirebaseAuth, async (req, res) => {
  const wantsSse =
    req.query.stream === '1' ||
    (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/event-stream'));

  const { cahierData, count, format, difficulty } = req.body as {
    cahierData?: CahierData;
    count?: number;
    format?: QcmFormat;
    difficulty?: QcmDifficulty;
  };

  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    res.status(400).json({ error: 'Données du cours manquantes pour générer le QCM.' });
    return;
  }

  const safeCount = Math.min(30, Math.max(1, Math.round(Number(count) || 10)));
  const safeFormat: QcmFormat =
    typeof format === 'string' && VALID_QCM_FORMATS.has(format as QcmFormat)
      ? (format as QcmFormat)
      : 'single_choice';
  const safeDifficulty: QcmDifficulty =
    typeof difficulty === 'string' && VALID_QCM_DIFFICULTIES.has(difficulty as QcmDifficulty)
      ? (difficulty as QcmDifficulty)
      : 'moyen';

  if (!wantsSse) {
    try {
      const result = await generateQcmFromLesson({
        cahierData,
        count: safeCount,
        format: safeFormat,
        difficulty: safeDifficulty,
      });
      res.json(result);
    } catch (error) {
      const message = formatGeminiError(error);
      res.status(500).json({ error: message });
    }
    return;
  }

  req.setTimeout(0);
  res.setTimeout(0);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let responseClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      responseClosed = true;
    }
  });

  const keepAliveTimer = setInterval(() => {
    if (!responseClosed && !res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 8000);

  const sendEvent = (event: string, data: unknown) => {
    if (!responseClosed && !res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const result = await generateQcmFromLesson({
      cahierData,
      count: safeCount,
      format: safeFormat,
      difficulty: safeDifficulty,
      onProgress: (detail) => {
        sendEvent('progress', { detail });
      },
    });
    sendEvent('complete', result);
  } catch (error) {
    const message = formatGeminiError(error);
    sendEvent('error', { message });
  } finally {
    clearInterval(keepAliveTimer);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/mindmap/generate', requireFirebaseAuth, async (req, res) => {
  try {
    const { cahierData } = req.body as { cahierData?: CahierData };

    if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
      res.status(400).json({ error: 'Données du cours manquantes pour générer le schéma.' });
      return;
    }

    const mindMap = await generateMindMapFromLesson(cahierData);
    res.json({ mindMap });
  } catch (error) {
    const message = formatGeminiError(error);
    res.status(500).json({ error: message });
  }
});

app.post('/api/podcast/script', requireFirebaseAuth, async (req, res) => {
  try {
    const { cahierData } = req.body as { cahierData?: CahierData };

    if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
      res.status(400).json({ error: 'Données du cours manquantes pour créer le podcast.' });
      return;
    }

    const podcast = await generatePodcastScriptFromLesson(cahierData);
    res.json({ podcast });
  } catch (error) {
    const message = formatGeminiError(error);
    res.status(500).json({ error: message });
  }
});

app.post('/api/podcast/review', requireFirebaseAuth, async (req, res) => {
  try {
    const { cahierData, podcast } = req.body as {
      cahierData?: CahierData;
      podcast?: PodcastData;
    };

    if (!cahierData || !Array.isArray(cahierData.sections) || !podcast || !Array.isArray(podcast.turns)) {
      res.status(400).json({ error: 'Données du podcast manquantes pour la vérification.' });
      return;
    }

    const reviewed = await reviewPodcastScript({ cahierData, draft: podcast });
    res.json({ podcast: reviewed });
  } catch (error) {
    const message = formatGeminiError(error);
    res.status(500).json({ error: message });
  }
});

app.post('/api/podcast/audio-chunk', requireFirebaseAuth, async (req, res) => {
  try {
    const { turns } = req.body as { turns?: PodcastTurn[] };

    if (!Array.isArray(turns) || turns.length === 0 || turns.length > 6) {
      res.status(400).json({ error: 'Segment de dialogue invalide pour la synthèse vocale.' });
      return;
    }

    const sanitizedTurns = turns
      .filter(
        (t): t is PodcastTurn =>
          Boolean(t) &&
          typeof t === 'object' &&
          (t.speaker === 'Adil' ||
            t.speaker === 'Khadija' ||
            t.speaker === 'Karim' ||
            t.speaker === 'Salma') &&
          typeof (t.spokenText || t.displayText) === 'string' &&
          (t.spokenText || t.displayText).trim().length > 0
      )
      .map((t) => ({
        ...t,
        speaker: (t.speaker === 'Khadija' || t.speaker === 'Salma' ? 'Khadija' : 'Adil') as PodcastTurn['speaker'],
        displayText: String(t.displayText || '').slice(0, 2000),
        spokenText: String(t.spokenText || t.displayText || '').slice(0, 2000),
      }));

    if (sanitizedTurns.length === 0) {
      res.status(400).json({ error: 'Texte de dialogue manquant pour la synthèse vocale.' });
      return;
    }

    const audio = await generatePodcastAudioChunk(sanitizedTurns);
    res.json(audio);
  } catch (error) {
    const message = formatGeminiError(error);
    res.status(500).json({ error: message });
  }
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Point d’API introuvable.' });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    if (process.env.DISABLE_HMR === 'true') {
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const transformed = await vite.transformRequest('/@vite/client');
          if (!transformed?.code) {
            next();
            return;
          }
          const code = transformed.code.replace(
            'transport.connect(createHMRHandler(handleMessage));',
            'transport.send = async () => {}; transport.invoke = async () => undefined; hmrClient.send = () => {}; /* HMR WebSocket disabled via DISABLE_HMR=true */'
          );
          res.type('application/javascript; charset=utf-8').send(code);
        } catch {
          next();
        }
      });
    }
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Mon Cahier server listening on http://localhost:${PORT}`);
  });
}

startServer();
