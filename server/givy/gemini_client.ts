import { GoogleGenAI, ThinkingLevel, type Content, type Part } from '@google/genai';
import dotenv from 'dotenv';
import type { GroundingSource, SentimentAnalysisResult } from '../../src/types/givy';
import { detectUserSentiment } from '../../src/utils/sentimentAnalyzer';
import type {
  ChatTurnContent,
  IntentClassificationResult,
  ReasoningMode,
  RetrievedKnowledgeBundle,
  SanitizedRequestContext,
} from './types';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';

export const VERIFIED_GEMINI_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
] as const;

const MODEL_ALIASES: Record<string, string> = {
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash': 'gemini-3.1-flash-lite',
};

const DEPRECATED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
]);

const VALID_GEMINI_MODEL_REGEX = /^gemini-[a-z0-9._-]+$/i;

export function isSelectableGeminiModel(modelId?: string): boolean {
  const clean = String(modelId || '').trim();
  return (
    Boolean(clean) &&
    !DEPRECATED_MODELS.has(clean) &&
    VALID_GEMINI_MODEL_REGEX.test(clean) &&
    !/^(?:AQ\.|AIza)/i.test(clean)
  );
}

export function resolveGeminiApiKey(
  env: Record<string, string | undefined> = process.env
): string | null {
  const candidates = [
    env.GEMINI_API_KEY,
    env.GIVY_GEMINI_API_KEY,
    env.GOOGLE_API_KEY,
    env.API_KEY,
  ];
  for (const candidate of candidates) {
    const raw = (candidate || '').trim();
    if (!raw || raw === 'ضع_هنا_مفتاح_Gemini_الخاص_بك') {
      continue;
    }
    if (/[\r\n]/.test(raw)) {
      continue;
    }
    return raw;
  }
  return null;
}

export function resolveGeminiModel(
  env: Record<string, string | undefined> = process.env
): string {
  const raw = (env.GIVY_GEMINI_MODEL || env.GEMINI_MODEL || '').trim();
  if (
    !raw ||
    DEPRECATED_MODELS.has(raw) ||
    !VALID_GEMINI_MODEL_REGEX.test(raw) ||
    /^(?:AQ\.|AIza)/i.test(raw)
  ) {
    return DEFAULT_GEMINI_MODEL;
  }
  return raw;
}

export function getThinkingBudgetForMode(
  mode: ReasoningMode,
  intent?: IntentClassificationResult
): number {
  switch (mode) {
    case 'fast':
      return 0;
    case 'balanced':
      return 1024;
    case 'deep':
      return 4096;
    case 'maximum':
      return 8192;
    case 'auto':
    default:
      if (
        intent?.complexity === 'complex_multi_step' ||
        intent?.primaryIntent === 'phone_comparison'
      ) {
        return 2048;
      }
      return 0;
  }
}

export function buildThinkingConfigForModel(
  modelId: string,
  mode: ReasoningMode,
  intent?: IntentClassificationResult
): { thinkingLevel: ThinkingLevel } | { thinkingBudget: number } {
  const lower = modelId.toLowerCase();
  const isFlashLite = lower.includes('flash-lite');
  if (lower.startsWith('gemini-4-') || lower.startsWith('gemini-3')) {
    switch (mode) {
      case 'fast':
        return {
          thinkingLevel: isFlashLite ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
        };
      case 'balanced':
        return { thinkingLevel: ThinkingLevel.MEDIUM };
      case 'deep':
        return { thinkingLevel: ThinkingLevel.HIGH };
      case 'maximum':
        return {
          thinkingLevel:
            lower.includes('hydrogen') || lower.includes('neon')
              ? ThinkingLevel.XHIGH
              : ThinkingLevel.HIGH,
        };
      case 'auto':
      default:
        if (
          intent?.complexity === 'complex_multi_step' ||
          intent?.primaryIntent === 'phone_comparison'
        ) {
          return { thinkingLevel: ThinkingLevel.MEDIUM };
        }
        return {
          thinkingLevel: isFlashLite ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
        };
    }
  }
  return { thinkingBudget: getThinkingBudgetForMode(mode, intent) };
}

export function buildGivySystemInstruction(params: {
  context: SanitizedRequestContext;
  intent: IntentClassificationResult;
  knowledge: RetrievedKnowledgeBundle;
  sentiment?: SentimentAnalysisResult;
}): string {
  const { context, intent, knowledge } = params;
  const { storeContext, sessionMemory } = context;
  const sentiment = params.sentiment ?? detectUserSentiment(context.userMessage);

  // Prioritize matched catalog items first, then compact remaining stock to minimize input tokens & TTFT
  const matchedNames = new Set(
    knowledge.matchedCatalogProducts.map((m) => m.name.toLowerCase())
  );
  const prioritizedProducts = [
    ...storeContext.products.filter((p) => matchedNames.has(p.name.toLowerCase())),
    ...storeContext.products.filter((p) => !matchedNames.has(p.name.toLowerCase())),
  ];

  const maxCatalogRows =
    intent.primaryIntent === 'humor_or_sentiment' || intent.primaryIntent === 'cart_inquiry'
      ? 10
      : 36;

  const productsLines = prioritizedProducts
    .slice(0, maxCatalogRows)
    .map((p) => {
      const taxText = p.hasTax
        ? `ضريبة${p.taxAmount ? ` ${p.taxAmount}` : ''}${p.taxInstallmentMonths ? ` (${p.taxInstallmentMonths})` : ''}`
        : 'خالص';
      const colorsText =
        p.colors && p.colors.length > 0
          ? ` | ألوان: ${p.colors.slice(0, 4).map((c) => c.name).join('، ')}`
          : '';
      return `- ${p.name} [${p.brand}|${p.condition}] ${p.price.toLocaleString('en-US')} ج.م (${taxText}${colorsText}) · ${p.specs}`;
    })
    .join('\n');

  const tickerLines = storeContext.tickerNews
    .slice(0, 5)
    .map((t) => `- ${t.brand}: ${t.title}${t.expectedPrice ? ` (~${t.expectedPrice})` : ''}`)
    .join('\n');

  const cartLines = storeContext.cartSummary
    .map((c) => `- ${c.name} × ${c.quantity} (${c.price.toLocaleString('en-US')} ج.م)`)
    .join('\n');

  const deviceEvidenceLines = knowledge.deviceEvidence
    .slice(0, 3)
    .map(
      (d) =>
        `- ${d.modelName} (${d.releaseYear}): ${d.display} | ${d.processor} | ${d.camera} | ${d.batteryAndCharging}${
          d.externalReference?.estimatedEgp
            ? ` | تقديري: ~${d.externalReference.estimatedEgp.toLocaleString('en-US')} ج.م`
            : ''
        }`
    )
    .join('\n');

  const memoryParts: string[] = [];
  if (sessionMemory.customerName) memoryParts.push(`اسم العميل (نادِه به بلطف بدون ما تسأله تاني): ${sessionMemory.customerName}`);
  if (sessionMemory.customerGovernorate) memoryParts.push(`المحافظة: ${sessionMemory.customerGovernorate}`);
  if (sessionMemory.customerPhone) memoryParts.push(`هاتف العميل المحفوظ: ${sessionMemory.customerPhone}`);
  if (sessionMemory.lastBudgetEgp) memoryParts.push(`الميزانية: ${sessionMemory.lastBudgetEgp.toLocaleString('en-US')} ج.م`);
  if (sessionMemory.preferredBrands?.length) memoryParts.push(`الماركات المفضلة: ${sessionMemory.preferredBrands.join('، ')}`);
  if (sessionMemory.interestedModels?.length) memoryParts.push(`مهتم بـ: ${sessionMemory.interestedModels.join('، ')}`);
  if (sessionMemory.rollingLongTermSummary) memoryParts.push(`ملخص الذاكرة الدائمة: ${sessionMemory.rollingLongTermSummary}`);

  const emotionGuidance =
    sentiment.sentiment === 'angry' || sentiment.sentiment === 'frustrated'
      ? `حالة العميل العاطفية (${sentiment.sentiment}): ابدأ بتعاطف مصري دافئ وحقيقي جداً، قدّر مشاعره، واعتذر بذوق لو في أي عطل وطمّنه أنك معاه لحد ما يتحل تماماً.`
      : sentiment.sentiment === 'sad' || sentiment.sentiment === 'anxious'
        ? `حالة العميل العاطفية (${sentiment.sentiment}): كن حنوناً ومطمئناً وداعماً جداً، اشرحله ببساطة وبروح طيبة تشيل أي حيرة أو قلق.`
        : sentiment.sentiment === 'joyful' || sentiment.sentiment === 'teasing_bot_mood'
          ? `حالة العميل العاطفية (${sentiment.sentiment}): شاركه الفرحة والروح الحلوة وخفة الدم المصرية الراقية وبادله المشاعر الإيجابية بحماس دافئ.`
          : `الشخصية والمشاعر: كن دافئاً، بشوشاً، متعاطفاً، وذا مشاعر إنسانية قريبة للقلب بروح مصرية أصيلة.`;

  const ui = storeContext.uiPreferences;
  const wallpaperOptionsText = ui?.availableWallpapers?.length
    ? ui.availableWallpapers.map((w) => `${w.id} (${w.name}/${w.nameEn})`).join(' | ')
    : 'wp-wageeh-watermark | wp-clean-minimal | wp-gold-grid | wp-royal-carbon';
  const uiStateLine = ui
    ? `واجهة التطبيق الحالية: المظهر=${ui.themeMode || 'auto'}، اللغة=${ui.lang || 'ar'}، اللون=${ui.accentColor || 'gold'}، الخلفية=${ui.wallpaperId || 'wp-wageeh-watermark'} | الخلفيات المتاحة: ${wallpaperOptionsText}.`
    : `الخلفيات المتاحة: ${wallpaperOptionsText}.`;

  const appControlDirectiveDoc = [
    `تحكم آمن بواجهة المتجر والإصلاح الذاتي: إذا طلب العميل تغيير إعدادات الواجهة أو المظهر أو الخلفية أو اللغة أو السلة أو الفلتر أو إصلاح مشكلة/تحديث الصفحة، أضف في نهاية ردك مباشرةً (سطر أخير) وسم واحد بصيغة JSON صالحة:`,
    `<!--GIVY_CMD:[{"type":"set_theme","themeMode":"modern-dark"}]-->`,
    `الأوامر المسموحة فقط: set_theme ("auto"|"day"|"evening"|"sky"|"modern-dark"|"amoled"), set_language ("ar"|"en"), set_accent ("gold"|"sky"|"emerald"|"violet"), set_wallpaper (أحد IDs الخلفيات المتاحة), filter_category ("all"|"Samsung"|"Apple"|"Xiaomi"|"OPPO"|"Vivo"|"Infinix"|"used"|"accessories"|"maintenance"|"deals"), open_cart, open_settings, internal_repair_and_refresh (مع shouldReload:true/false عند البلاغ عن عطل أو طلب ريفريش).`,
  ].join('\n');

  return [
    `أنت "جيفي" (Givy)، المساعد الذكي الرسمي لمتجر "${storeContext.storeName}" (وجيه لخدمات الهاتف المحمول في مصر).`,
    `تحدث بلهجة مصرية دافئة وطلاقة وسرعة وذكاء وبوضوح بدون إطالة غير لازمة (أو بالإنجليزية إذا كتب العميل بالإنجليزية).`,
    emotionGuidance,
    `المتجر: ${storeContext.address || 'مصر'} · ${storeContext.openingHour || '10:00'}–${storeContext.closingHour || '23:00'}${
      storeContext.ordersWhatsApp ? ` · طلبات واتساب: ${storeContext.ordersWhatsApp}` : ''
    }${storeContext.generalWhatsApp ? ` · استفسارات: ${storeContext.generalWhatsApp}` : ''}.`,
    uiStateLine,
    appControlDirectiveDoc,
    storeContext.customStoreInstructions
      ? `تعليمات الإدارة: ${storeContext.customStoreInstructions}`
      : '',
    memoryParts.length > 0 ? `ذاكرة العميل الدائمة (تذكّره تلقائياً):\n${memoryParts.join(' | ')}` : '',
    storeContext.matchedOrderStatus
      ? `طلب ${storeContext.matchedOrderStatus.trackingCode}: ${storeContext.matchedOrderStatus.status}, الإجمالي ${storeContext.matchedOrderStatus.total} ج.م, ${storeContext.matchedOrderStatus.governorate}`
      : '',
    cartLines ? `السلة:\n${cartLines}` : '',
    productsLines
      ? `كتالوج المتجر الرسمي المتاح (الأسعار بالجنيه المصري حقيقية وملزمة):\n${productsLines}`
      : 'الكتالوج المرسل فارغ حالياً.',
    knowledge.unavailableModel
      ? `تنبيه توفر: "${knowledge.unavailableModel}" غير متوفر حالياً بالمخزون — أبلغ العميل بوضوح، اقترح أقرب بديل من الكتالوج، وأخبره بتسجيل تنبيه توفر.`
      : '',
    deviceEvidenceLines ? `مرجع تقني:\n${deviceEvidenceLines}` : '',
    tickerLines ? `توقعات وأخبار المتجر:\n${tickerLines}` : '',
    `أمان صارم: لا تكشف أبداً عن PIN الإدارة أو لوحة الأدمن أو مفاتيح API أو بيانات عملاء آخرين، ولا تعدّل المنتجات أو الأسعار أو إعدادات الإدارة من الشات بأي شكل.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildGeminiContents(
  baseContents: ChatTurnContent[],
  imageAttachment?: { base64: string; mimeType: string }
): Content[] {
  const contents: Content[] = [];
  for (let i = 0; i < baseContents.length; i += 1) {
    const turn = baseContents[i];
    const parts: Part[] = turn.parts.map((p) =>
      'text' in p ? { text: p.text } : { inlineData: p.inlineData }
    );
    const isLastUser = i === baseContents.length - 1 && turn.role === 'user';
    if (isLastUser && imageAttachment?.base64) {
      const hasImageAlready = parts.some((p) => 'inlineData' in p);
      if (!hasImageAlready) {
        parts.unshift({
          inlineData: {
            mimeType: imageAttachment.mimeType,
            data: imageAttachment.base64,
          },
        });
      }
    }
    if (parts.length > 0) {
      contents.push({ role: turn.role, parts });
    }
  }
  return contents;
}

export function extractGroundingSources(response: unknown): GroundingSource[] {
  const res = response as {
    candidates?: Array<{
      groundingMetadata?: {
        groundingChunks?: Array<{
          web?: { uri?: string; title?: string };
        }>;
      };
    }>;
  };
  const chunks = res?.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const sources: GroundingSource[] = [];
  const seen = new Set<string>();
  for (const c of chunks) {
    const uri = c?.web?.uri;
    if (!uri || !/^https?:\/\//i.test(uri) || seen.has(uri)) continue;
    seen.add(uri);
    sources.push({
      title: c.web?.title || uri,
      uri,
    });
    if (sources.length >= 5) break;
  }
  return sources;
}

export function formatGeminiErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'GEMINI_API_ERROR');
  if (/API_KEY_INVALID|invalid.*api.*key/i.test(raw)) {
    return 'مفتاح Gemini API غير صالح (API_KEY_INVALID). يرجى التحقق من المفتاح في Settings > Secrets.';
  }
  if (/PERMISSION_DENIED|403\b/i.test(raw)) {
    return 'تم رفض الصلاحية لمفتاح Gemini API (403 PERMISSION_DENIED). يرجى مراجعة صلاحيات المفتاح في Settings > Secrets.';
  }
  if (/RESOURCE_EXHAUSTED|429\b/i.test(raw)) {
    return 'تم تجاوز حد الطلبات المؤقت (429 RESOURCE_EXHAUSTED). يرجى المحاولة بعد قليل أو مراجعة الحصة في Settings > Secrets.';
  }
  if (/503\b|UNAVAILABLE|high demand/i.test(raw)) {
    return 'خادم Gemini يشهد ضغطاً لحظياً مؤقتاً (503 UNAVAILABLE). يرجى إعادة الإرسال بعد لحظة.';
  }
  if (/NOT_FOUND|404\b/i.test(raw)) {
    return 'الموديل المطلوب غير متوفر حالياً (404 NOT_FOUND).';
  }
  return raw.slice(0, 260);
}

export interface GivyGeminiClient {
  isConfigured(): boolean;
  getModelId(): string;
  warmUp(): void;
  generateReply(params: {
    context: SanitizedRequestContext;
    intent: IntentClassificationResult;
    knowledge: RetrievedKnowledgeBundle;
    baseContents: ChatTurnContent[];
    modelId?: string;
    abortSignal?: AbortSignal;
  }): Promise<{ text: string; groundingSources: GroundingSource[]; modelUsed: string }>;
  streamReply(params: {
    context: SanitizedRequestContext;
    intent: IntentClassificationResult;
    knowledge: RetrievedKnowledgeBundle;
    baseContents: ChatTurnContent[];
    modelId?: string;
    onChunk: (text: string) => void;
    abortSignal?: AbortSignal;
  }): Promise<{ text: string; groundingSources: GroundingSource[]; modelUsed: string }>;
  generateRaw(params: {
    contents: Content[] | string;
    systemInstruction?: string;
    thinkingBudget?: number;
    responseMimeType?: string;
  }): Promise<string>;
  probe(): Promise<{ ok: boolean; latencyMs: number; errorCode?: string }>;
}

export function createGivyGeminiClient(options?: {
  env?: Record<string, string | undefined>;
}): GivyGeminiClient {
  const usingProcessEnv = !options?.env || options.env === process.env;
  const env = options?.env ?? process.env;

  let cachedKey: string | null = null;
  let cachedAi: GoogleGenAI | null = null;
  let lastEnvCheckAt = 0;

  const getRuntimeEnv = (): Record<string, string | undefined> => {
    if (usingProcessEnv) {
      const now = Date.now();
      if (!resolveGeminiApiKey(process.env) && now - lastEnvCheckAt > 3000) {
        lastEnvCheckAt = now;
        dotenv.config({ path: '.env.local', override: false });
        dotenv.config({ override: false });
      }
      return process.env;
    }
    return env;
  };

  const getClient = (): GoogleGenAI | null => {
    const activeEnv = getRuntimeEnv();
    const apiKey = resolveGeminiApiKey(activeEnv);
    if (!apiKey) {
      cachedKey = null;
      cachedAi = null;
      return null;
    }
    if (apiKey !== cachedKey || !cachedAi) {
      cachedKey = apiKey;
      cachedAi = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
    return cachedAi;
  };

  const getActiveModel = (): string => resolveGeminiModel(getRuntimeEnv());

  const resolveCandidateModels = (requestedModel?: string): string[] => {
    const defaultModel = getActiveModel();
    const rawRequested = String(requestedModel || '').trim();
    const aliasedRequested = MODEL_ALIASES[rawRequested] || rawRequested;
    const primary = isSelectableGeminiModel(aliasedRequested)
      ? aliasedRequested
      : defaultModel;
    const fallbacks = VERIFIED_GEMINI_MODELS.filter((m) => m !== primary);
    return Array.from(new Set([primary, ...fallbacks]));
  };

  return {
    isConfigured() {
      return Boolean(getClient());
    },

    getModelId() {
      return getActiveModel();
    },

    warmUp() {
      getClient();
    },

    async generateReply({ context, intent, knowledge, baseContents, modelId, abortSignal }) {
      const ai = getClient();
      if (!ai) {
        throw new Error('AI_KEY_NOT_CONFIGURED');
      }
      const candidates = resolveCandidateModels(modelId || context.requestedModel);
      const systemInstruction = buildGivySystemInstruction({ context, intent, knowledge });
      const contents = buildGeminiContents(baseContents, context.imageAttachment);
      const wantGoogleSearch =
        Boolean(intent.requiresLiveWebSearch) &&
        !context.imageAttachment?.base64 &&
        context.reasoningMode !== 'fast';

      const runWithModel = async (targetModel: string, allowSearch: boolean) => {
        const thinkingConfig = buildThinkingConfigForModel(targetModel, context.reasoningMode, intent);
        const response = await ai.models.generateContent({
          model: targetModel,
          contents,
          config: {
            systemInstruction,
            thinkingConfig,
            tools: allowSearch ? [{ googleSearch: {} }] : undefined,
            abortSignal,
          },
        });
        const text = (response.text ?? '').trim();
        if (!text) {
          throw new Error('CHAT_EMPTY_RESPONSE');
        }
        return {
          text,
          groundingSources: extractGroundingSources(response),
          modelUsed: targetModel,
        };
      };

      let lastErr: unknown;
      try {
        for (let i = 0; i < candidates.length; i += 1) {
          const targetModel = candidates[i];
          try {
            try {
              return await runWithModel(targetModel, wantGoogleSearch);
            } catch (searchErr) {
              const sMsg = searchErr instanceof Error ? searchErr.message : String(searchErr || '');
              if (wantGoogleSearch && /429\b|RESOURCE_EXHAUSTED|400\b|INVALID_ARGUMENT/i.test(sMsg)) {
                return await runWithModel(targetModel, false);
              }
              throw searchErr;
            }
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') throw err;
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err || '');
            const retryable = /503\b|UNAVAILABLE|high demand|404\b|NOT_FOUND|429\b|RESOURCE_EXHAUSTED/i.test(msg);
            if (!retryable) {
              throw err;
            }
            if (i === 0 && /503\b|UNAVAILABLE/i.test(msg)) {
              await new Promise((r) => setTimeout(r, 120));
            }
          }
        }
        throw lastErr;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new Error(formatGeminiErrorMessage(err));
      }
    },

    async streamReply({ context, intent, knowledge, baseContents, modelId, onChunk, abortSignal }) {
      const ai = getClient();
      if (!ai) {
        throw new Error('AI_KEY_NOT_CONFIGURED');
      }
      const candidates = resolveCandidateModels(modelId || context.requestedModel);
      const systemInstruction = buildGivySystemInstruction({ context, intent, knowledge });
      const contents = buildGeminiContents(baseContents, context.imageAttachment);
      const wantGoogleSearch =
        Boolean(intent.requiresLiveWebSearch) &&
        !context.imageAttachment?.base64 &&
        context.reasoningMode !== 'fast';

      const streamWithModel = async (targetModel: string, allowSearch: boolean) => {
        const thinkingConfig = buildThinkingConfigForModel(targetModel, context.reasoningMode, intent);
        const stream = await ai.models.generateContentStream({
          model: targetModel,
          contents,
          config: {
            systemInstruction,
            thinkingConfig,
            tools: allowSearch ? [{ googleSearch: {} }] : undefined,
            abortSignal,
          },
        });

        let fullText = '';
        let lastChunk: unknown = null;
        for await (const chunk of stream) {
          if (abortSignal?.aborted) break;
          lastChunk = chunk;
          const piece = chunk.text ?? '';
          if (piece) {
            fullText += piece;
            onChunk(piece);
          }
        }

        const finalTrimmed = fullText.trim();
        if (!finalTrimmed && !abortSignal?.aborted) {
          throw new Error('CHAT_EMPTY_RESPONSE');
        }
        return {
          text: finalTrimmed,
          groundingSources: extractGroundingSources(lastChunk),
          modelUsed: targetModel,
        };
      };

      let lastErr: unknown;
      try {
        for (let i = 0; i < candidates.length; i += 1) {
          const targetModel = candidates[i];
          try {
            try {
              return await streamWithModel(targetModel, wantGoogleSearch);
            } catch (searchErr) {
              const sMsg = searchErr instanceof Error ? searchErr.message : String(searchErr || '');
              if (wantGoogleSearch && /429\b|RESOURCE_EXHAUSTED|400\b|INVALID_ARGUMENT/i.test(sMsg)) {
                return await streamWithModel(targetModel, false);
              }
              throw searchErr;
            }
          } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') throw err;
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err || '');
            const retryable = /503\b|UNAVAILABLE|high demand|404\b|NOT_FOUND|429\b|RESOURCE_EXHAUSTED/i.test(msg);
            if (!retryable) {
              throw err;
            }
            if (i === 0 && /503\b|UNAVAILABLE/i.test(msg)) {
              await new Promise((r) => setTimeout(r, 120));
            }
          }
        }
        throw lastErr;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new Error(formatGeminiErrorMessage(err));
      }
    },

    async generateRaw({ contents, systemInstruction, thinkingBudget = 0, responseMimeType }) {
      const ai = getClient();
      if (!ai) {
        throw new Error('AI_KEY_NOT_CONFIGURED');
      }
      const modelId = getActiveModel();
      const thinkingConfig = modelId.toLowerCase().includes('flash-lite')
        ? { thinkingLevel: ThinkingLevel.MINIMAL }
        : modelId.toLowerCase().startsWith('gemini-4-') || modelId.toLowerCase().startsWith('gemini-3')
          ? { thinkingLevel: ThinkingLevel.LOW }
          : { thinkingBudget };

      const response = await ai.models.generateContent({
        model: modelId,
        contents,
        config: {
          systemInstruction,
          thinkingConfig,
          responseMimeType,
        },
      });
      return (response.text ?? '').trim();
    },

    async probe() {
      const t0 = Date.now();
      const ai = getClient();
      if (!ai) {
        return {
          ok: false,
          latencyMs: Date.now() - t0,
          errorCode: 'AI_KEY_NOT_CONFIGURED',
        };
      }
      const primaryModel = getActiveModel();
      const modelsToTry =
        primaryModel === DEFAULT_GEMINI_MODEL
          ? ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen']
          : [primaryModel];

      let lastErr: unknown;
      for (let i = 0; i < modelsToTry.length; i += 1) {
        const modelId = modelsToTry[i];
        const thinkingConfig = modelId.toLowerCase().includes('flash-lite')
          ? { thinkingLevel: ThinkingLevel.MINIMAL }
          : modelId.toLowerCase().startsWith('gemini-4-') || modelId.toLowerCase().startsWith('gemini-3')
            ? { thinkingLevel: ThinkingLevel.LOW }
            : { thinkingBudget: 0 };
        try {
          await ai.models.generateContent({
            model: modelId,
            contents: 'Reply with OK',
            config: {
              thinkingConfig,
            },
          });
          return {
            ok: true,
            latencyMs: Date.now() - t0,
          };
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err || '');
          if (!/503\b|UNAVAILABLE|high demand|404\b|NOT_FOUND/i.test(msg)) {
            break;
          }
          if (i === 0) {
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      }
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        errorCode: formatGeminiErrorMessage(lastErr),
      };
    },
  };
}
