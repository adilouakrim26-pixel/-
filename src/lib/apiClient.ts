import { auth } from './firebase';
import type { CahierData } from '../types/cahier';

/** Safe UTF-8 serialized budget under Firestore's 1,048,576-byte document limit */
export const MAX_FIRESTORE_CAHIER_BYTES = 910_000;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function getUtf8ByteLength(value: unknown): number {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (!str) return 0;
  return utf8Encoder ? utf8Encoder.encode(str).length : str.length * 2;
}

/**
 * Ensures a CahierData payload fits comfortably inside Firestore's 1 MiB document cap.
 * If embedded base64 figures push the document over budget, trims the largest figures first
 * so the full course text is always preserved.
 */
export function trimCahierFiguresToFit(
  cahierData: CahierData,
  maxBytes = MAX_FIRESTORE_CAHIER_BYTES
): { cahierData: CahierData; trimmedCount: number; fits: boolean } {
  if (getUtf8ByteLength(cahierData) <= maxBytes) {
    return { cahierData, trimmedCount: 0, fits: true };
  }

  const sections = cahierData.sections.map((s) =>
    s.figures ? { ...s, figures: [...s.figures] } : { ...s }
  );
  let candidate: CahierData = { ...cahierData, sections };
  let trimmedCount = 0;

  while (getUtf8ByteLength(candidate) > maxBytes) {
    let largestSecIdx = -1;
    let largestFigIdx = -1;
    let largestLen = 0;

    for (let si = 0; si < sections.length; si++) {
      const figs = sections[si].figures;
      if (!figs || figs.length === 0) continue;
      for (let fi = 0; fi < figs.length; fi++) {
        const len = (figs[fi].dataUrl || '').length;
        if (len > largestLen) {
          largestLen = len;
          largestSecIdx = si;
          largestFigIdx = fi;
        }
      }
    }

    if (largestSecIdx < 0 || largestFigIdx < 0) {
      break;
    }

    const targetFigs = sections[largestSecIdx].figures!;
    targetFigs.splice(largestFigIdx, 1);
    if (targetFigs.length === 0) {
      delete sections[largestSecIdx].figures;
    }
    trimmedCount += 1;
    candidate = { ...cahierData, sections };
  }

  return {
    cahierData: candidate,
    trimmedCount,
    fits: getUtf8ByteLength(candidate) <= maxBytes,
  };
}

export class ApiFetchError extends Error {
  needsReload: boolean;
  status?: number;

  constructor(message: string, opts?: { needsReload?: boolean; status?: number }) {
    super(message);
    this.name = 'ApiFetchError';
    this.needsReload = Boolean(opts?.needsReload);
    this.status = opts?.status;
  }
}

export function isNetworkFetchError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /failed to fetch|load failed|networkerror|network request failed/i.test(m);
}

/**
 * Strips embedded base64 figures and derived views (mindMap/podcast) before sending
 * CahierData to text-only AI endpoints (QCM, Mind Map, Podcast) so mobile/tablet payloads stay tiny.
 */
export function stripCahierForTextApi(cahierData: CahierData): CahierData {
  const { mindMap: _mm, podcast: _pod, ...rest } = cahierData;
  return {
    ...rest,
    sections: (cahierData.sections || []).map((sec) => {
      if (!sec.figures || sec.figures.length === 0) return sec;
      const { figures: _figs, ...secRest } = sec;
      return secRest;
    }),
  };
}

export function errorNeedsReload(err: unknown): boolean {
  if (err instanceof ApiFetchError) return err.needsReload;
  const m = err instanceof Error ? err.message : String(err);
  return /تحديث\s+ل?لصفحة|recharger|جلسة|سكون|HTTP\s*404|failed to fetch|load failed|networkerror/i.test(
    m
  );
}

/**
 * Triggers a clean reload inside both normal tabs and installed standalone PWAs.
 */
export async function reloadAppFresh(): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        await Promise.race([reg.update().catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
      }
    }
  } catch {
    // Non-fatal
  }
  window.location.reload();
}

async function getFirebaseIdToken(forceRefresh = false): Promise<string> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new ApiFetchError(
      'يجب تسجيل الدخول بحساب Google أولاً. اضغط على "تحديث الصفحة" وعاود جرب.',
      { needsReload: true, status: 401 }
    );
  }
  try {
    return await currentUser.getIdToken(forceRefresh);
  } catch {
    throw new ApiFetchError(
      'انتهت جلسة تسجيل الدخول. اضغط على "تحديث الصفحة" وعاود جرب.',
      { needsReload: true, status: 401 }
    );
  }
}

export type HealthWakeResult = 'ok' | 'auth_expired' | 'unreachable';

export async function wakeUpApiServer(): Promise<HealthWakeResult> {
  try {
    const health = await fetch(`/api/health?t=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'manual',
    });
    if (
      health.type === 'opaqueredirect' ||
      health.status === 401 ||
      health.status === 403 ||
      (health.status >= 300 && health.status < 400)
    ) {
      return 'auth_expired';
    }
    const ct = (health.headers.get('content-type') || '').toLowerCase();
    if (health.ok && ct.includes('application/json')) {
      return 'ok';
    }
    if (health.ok && ct.includes('text/html')) {
      return 'auth_expired';
    }
    return 'unreachable';
  } catch {
    return 'unreachable';
  }
}

function isNonApiProxyResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const isApiBody = ct.includes('application/json') || ct.includes('text/event-stream');
  if (res.ok && ct.includes('text/html')) return true;
  if ((res.status === 404 || res.status === 502 || res.status === 503 || res.status === 504) && !isApiBody) {
    return true;
  }
  return false;
}

/**
 * Authenticated same-origin fetch helper with:
 * - Automatic Firebase ID token header (+ 1 automatic refresh retry on 401)
 * - Automatic wake-up ping (/api/health) + retry on Failed to fetch AND on non-JSON proxy 404/502/503/504/HTML
 * - Clear Darija session-expiry / sleeping-server errors flagged with `needsReload: true`
 */
export async function fetchApiAuthenticated(
  url: string,
  buildInit: () => RequestInit,
  options?: { onReconnect?: () => void }
): Promise<Response> {
  const execute = async (forceRefreshToken: boolean): Promise<Response> => {
    const token = await getFirebaseIdToken(forceRefreshToken);
    const base = buildInit();
    const headers = new Headers(base.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, {
      ...base,
      headers,
      credentials: 'same-origin',
    });
  };

  let response: Response;
  try {
    response = await execute(false);
  } catch (firstErr) {
    if (!isNetworkFetchError(firstErr)) throw firstErr;

    options?.onReconnect?.();
    const wake = await wakeUpApiServer();
    if (wake === 'auth_expired') {
      throw new ApiFetchError(
        'انتهت جلسة الاتصال بالتطبيق (بقى محلول بزاف). اضغط على "تحديث الصفحة" وعاود جرب وغادي يخدم مباشرة.',
        { needsReload: true, status: 401 }
      );
    }

    await new Promise<void>((r) => setTimeout(r, 1200));
    try {
      response = await execute(false);
    } catch (retryErr) {
      if (isNetworkFetchError(retryErr)) {
        throw new ApiFetchError(
          'تعذّر الاتصال بالخادم (إما الخادم كان فـ وضع السكون، أو الجلسة قديمة، أو الأنترنيت تقطع). اضغط على "تحديث الصفحة" وعاود جرب.',
          { needsReload: true }
        );
      }
      throw retryErr;
    }
  }

  // Handle sleeping-container HTML 404/502/503/504 or proxy HTML interstitials transparently
  if (!response.redirected && isNonApiProxyResponse(response)) {
    const initialStatus = response.status;
    options?.onReconnect?.();

    const delays = [1200, 2200];
    let recovered = false;
    for (const delayMs of delays) {
      const wake = await wakeUpApiServer();
      if (wake === 'auth_expired') {
        throw new ApiFetchError(
          'انتهت جلسة الاتصال بالتطبيق (بقى محلول بزاف). اضغط على "تحديث الصفحة" وعاود جرب وغادي يخدم مباشرة.',
          { needsReload: true, status: 401 }
        );
      }
      if (wake === 'ok') {
        try {
          const retried = await execute(false);
          if (!isNonApiProxyResponse(retried)) {
            response = retried;
            recovered = true;
            break;
          }
        } catch {
          // Continue to next wake attempt
        }
      }
      await new Promise<void>((r) => setTimeout(r, delayMs));
    }

    if (!recovered && isNonApiProxyResponse(response)) {
      const code = response.status || initialStatus;
      if (code === 404) {
        throw new ApiFetchError(
          'الخادم دخل فـ وضع السكون (HTTP 404) حيث التطبيق بقى محلول بلا استعمال. اضغط على "تحديث الصفحة" باش يعاود يفيق الخادم، وإلا بقى نفس المشكل عاود حلّ التطبيق من رابط المشاركة وعاود جرب.',
          { needsReload: true, status: 404 }
        );
      }
      throw new ApiFetchError(
        `الخادم كيعاود يفيق أو عليه ضغط مؤقت (HTTP ${code}). اضغط على "تحديث الصفحة" أو عاود المحاولة بعد ثواني.`,
        { needsReload: true, status: code }
      );
    }
  }

  // Refresh Firebase ID token once automatically if server returned 401 (not a proxy redirect)
  if (response.status === 401 && !response.redirected) {
    try {
      response = await execute(true);
    } catch (refreshErr) {
      if (isNetworkFetchError(refreshErr)) {
        throw new ApiFetchError(
          'تعذّر الاتصال بالخادم. اضغط على "تحديث الصفحة" وعاود جرب.',
          { needsReload: true }
        );
      }
      throw refreshErr;
    }
  }

  if (response.redirected || response.status === 401 || response.status === 403) {
    throw new ApiFetchError(
      'انتهت جلسة الاتصال بالخادم. اضغط على "تحديث الصفحة" وعاود جرب.',
      { needsReload: true, status: response.status }
    );
  }

  return response;
}
