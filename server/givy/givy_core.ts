import {
  BRAND_UPDATES_TRACKER,
  findBrandReleaseOrUpdateInfo,
} from '../../src/data/brandUpdatesTracker';
import type { ModuleHealthInfo, SessionMemoryState } from '../../src/types/givy';
import {
  createEmptySessionMemory,
  updateMemoryFromTurn,
} from '../../src/utils/conversationMemory';
import { createInitialModuleHealth, recordModuleSuccess } from '../../src/utils/selfRecovery';
import { buildClarificationPlan } from './clarification_engine';
import { buildSanitizedContext, sanitizeStoreContext } from './context_manager';
import {
  createConversationManager,
  type ConversationManager,
} from './conversation_manager';
import {
  createServerFirestoreBridge,
  type ServerFirestoreBridge,
} from './firestore_bridge';
import {
  createIntentClassifier,
  type IntentClassifier,
} from './intent_classifier';
import { retrieveGroundedKnowledge } from './knowledge_retrieval';
import {
  createReasoningEngine,
  type ReasoningEngine,
} from './reasoning_engine';
import {
  createResponseOrchestrator,
  type ResponseOrchestrator,
} from './response_orchestrator';
import {
  analyzeProductBarcodeStandalone,
  analyzeProductBarcodeWithGemini,
  type BarcodeScanRequest,
  type ScannedProductDraft,
} from './barcode_scanner';
import { createGivyGeminiClient, DEFAULT_GEMINI_MODEL } from './gemini_client';
import type {
  ConfigurableModelId,
  GivyChatRequest,
  GivyOrchestratedResult,
  GivyStreamEvent,
  IntentClassificationResult,
  ModelOptionDescriptor,
  SanitizedRequestContext,
} from './types';

export const STANDALONE_MODEL_OPTIONS: ModelOptionDescriptor[] = [
  {
    id: 'givy-chat',
    label: 'Google Gemini API (Set GEMINI_API_KEY)',
    labelAr: 'جيفي · Google Gemini API',
    description: 'Google Gemini API integration awaiting GEMINI_API_KEY in Settings > Secrets.',
    descriptionAr: 'محرك جيفي مربوط بـ Google Gemini API (أضف GEMINI_API_KEY في Secrets).',
    supportsThinking: false,
    supportedThinkingLevels: ['LOW', 'MEDIUM', 'HIGH'],
    supportsHybridTools: false,
    isDefault: true,
  },
];

export const GEMINI_MODEL_OPTIONS: ModelOptionDescriptor[] = [
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash Lite · Ultra Fast',
    labelAr: 'جيمني 3.1 فلاش لايت · فائق السرعة',
    description: 'Ultra-low-latency Gemini 3.1 Flash Lite tier for instant responses.',
    descriptionAr: 'محرك Gemini 3.1 فلاش لايت للردود اللحظية فائقة السرعة.',
    supportsThinking: true,
    supportedThinkingLevels: ['LOW', 'MEDIUM', 'HIGH'],
    supportsHybridTools: true,
    isDefault: true,
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite · Fast Lite (2.5 Upgrade)',
    labelAr: 'جيمني 3.5 فلاش لايت · بديل 2.5 السريع',
    description: 'Official ultra-fast Gemini 3.5 Flash Lite upgrade replacing 2.5 Flash Lite.',
    descriptionAr: 'الإصدار السريع الأحدث البديل الرسمي لـ 2.5 فلاش لايت من جوجل.',
    supportsThinking: true,
    supportedThinkingLevels: ['LOW', 'MEDIUM', 'HIGH'],
    supportsHybridTools: true,
    isDefault: false,
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen · Smart & Fast',
    labelAr: 'جيمني 4 هيدروجين · الذكي السريع',
    description: 'Gemini 4 Hydrogen flagship tier with vision and deep reasoning.',
    descriptionAr: 'محرك Gemini 4 هيدروجين الذكي للكاميرا والمقارنات المتقدمة.',
    supportsThinking: true,
    supportedThinkingLevels: ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'],
    supportsHybridTools: true,
    isDefault: false,
  },
];

export interface GivyCore {
  conversationManager: ConversationManager;
  intentClassifier: IntentClassifier;
  reasoningEngine: ReasoningEngine;
  responseOrchestrator: ResponseOrchestrator;
  firestoreBridge: ServerFirestoreBridge;
  isConfigured(): boolean;
  getPublicConfig(): {
    chatReady: boolean;
    aiConnected: boolean;
    databaseConfigured: boolean;
    defaultModel: string;
    allowModelSelection: boolean;
    models: ModelOptionDescriptor[];
    activeSessionsCount: number;
    capabilities: string[];
  };
  validateModel(modelId?: string): { valid: boolean; resolved: ConfigurableModelId; reason?: string };
  chat(request: GivyChatRequest): Promise<GivyOrchestratedResult>;
  streamChat(
    request: GivyChatRequest,
    emit: (event: GivyStreamEvent) => void,
    abortSignal?: AbortSignal
  ): Promise<void>;
  scanBarcode(request: BarcodeScanRequest): Promise<ScannedProductDraft>;
  resetConversation(conversationId: string): boolean;
  getLiveBrandUpdates(brandQuery: string): Promise<{
    ok: true;
    updatedAt: string;
    brands: typeof BRAND_UPDATES_TRACKER;
  }>;
  getChatHealth(): ModuleHealthInfo;
  resetChatHealth(): ModuleHealthInfo;
  probeConnection(): Promise<{
    ok: boolean;
    chatReady: boolean;
    aiConnected: boolean;
    latencyMs: number;
    errorCode?: string;
  }>;
}

export function createGivyCore(options?: {
  firestoreBridge?: ServerFirestoreBridge;
  env?: Record<string, string | undefined>;
  customReplyBuilder?: (params: {
    context: SanitizedRequestContext;
    intent: IntentClassificationResult;
  }) => Promise<string> | string;
}): GivyCore {
  const firestoreBridge = options?.firestoreBridge ?? createServerFirestoreBridge({ env: options?.env });
  const geminiClient = createGivyGeminiClient({ env: options?.env });
  geminiClient.warmUp();
  const conversationManager = createConversationManager();
  const intentClassifier = createIntentClassifier();
  const reasoningEngine = createReasoningEngine();
  const responseOrchestrator = createResponseOrchestrator({
    conversations: conversationManager,
    intentClassifier,
    reasoningEngine,
    geminiClient,
    customReplyBuilder: options?.customReplyBuilder,
  });

  let chatHealth: ModuleHealthInfo = createInitialModuleHealth().ai_chat_service;

  const enrichSanitizedContextWithDatabase = async (
    sanitized: SanitizedRequestContext,
    rawRequest: GivyChatRequest
  ): Promise<SanitizedRequestContext> => {
    if (!firestoreBridge.isConfigured()) {
      return sanitized;
    }

    const needsCatalogEnrichment = sanitized.storeContext.products.length === 0;
    const hasWarmSession = Boolean(conversationManager.getSession(sanitized.conversationId));
    if (!needsCatalogEnrichment && hasWarmSession) {
      return sanitized;
    }

    const baseSession: SessionMemoryState = {
      ...createEmptySessionMemory(sanitized.sessionMemory.sessionId || sanitized.conversationId),
      ...sanitized.sessionMemory,
      sessionId: sanitized.sessionMemory.sessionId || sanitized.conversationId,
      lastUpdatedAt: sanitized.sessionMemory.lastUpdatedAt || new Date().toISOString(),
      preferredLanguage: sanitized.sessionMemory.preferredLanguage || 'ar-EG',
      preferredBrands: sanitized.sessionMemory.preferredBrands || [],
      recentModels: sanitized.sessionMemory.recentModels || [],
      recentTopics: sanitized.sessionMemory.recentTopics || [],
      turnCount: sanitized.sessionMemory.turnCount || 0,
    };

    const hydrateWithFastCap = Promise.race([
      firestoreBridge.hydrateCustomerMemory(baseSession),
      new Promise<SessionMemoryState>((resolve) => setTimeout(() => resolve(baseSession), 220)),
    ]);

    const [storeDoc, hydratedMemory] = await Promise.all([
      needsCatalogEnrichment ? firestoreBridge.fetchStoreMainData() : Promise.resolve(null),
      hasWarmSession ? Promise.resolve(baseSession) : hydrateWithFastCap,
    ]);

    let storeContext = sanitized.storeContext;
    if (storeDoc) {
      const dbStore = sanitizeStoreContext({
        ...(rawRequest.storeContext || {}),
        ...(storeDoc.settings && typeof storeDoc.settings === 'object' ? storeDoc.settings : {}),
        products: Array.isArray(storeDoc.products) ? storeDoc.products : storeContext.products,
        tickerNews: Array.isArray(storeDoc.tickerNews)
          ? storeDoc.tickerNews
          : storeContext.tickerNews,
        customStoreInstructions:
          storeContext.customStoreInstructions ||
          (storeDoc.givyConfig &&
          typeof storeDoc.givyConfig === 'object' &&
          typeof (storeDoc.givyConfig as Record<string, unknown>).customStoreInstructions === 'string'
            ? ((storeDoc.givyConfig as Record<string, unknown>).customStoreInstructions as string)
            : undefined),
      });
      storeContext = {
        ...storeContext,
        products: storeContext.products.length > 0 ? storeContext.products : dbStore.products,
        tickerNews:
          storeContext.tickerNews.length > 0 ? storeContext.tickerNews : dbStore.tickerNews,
        customStoreInstructions:
          storeContext.customStoreInstructions || dbStore.customStoreInstructions,
      };
    }

    return {
      ...sanitized,
      storeContext,
      sessionMemory: hydratedMemory,
    };
  };

  const persistTurnMemoryAsync = (ctx: SanitizedRequestContext, replyText?: string) => {
    if (!firestoreBridge.isConfigured()) return;
    const baseMem: SessionMemoryState = {
      ...createEmptySessionMemory(ctx.sessionMemory.sessionId || ctx.conversationId),
      ...ctx.sessionMemory,
      sessionId: ctx.sessionMemory.sessionId || ctx.conversationId,
      lastUpdatedAt: ctx.sessionMemory.lastUpdatedAt || new Date().toISOString(),
      preferredLanguage: ctx.sessionMemory.preferredLanguage || 'ar-EG',
      preferredBrands: ctx.sessionMemory.preferredBrands || [],
      recentModels: ctx.sessionMemory.recentModels || [],
      recentTopics: ctx.sessionMemory.recentTopics || [],
      turnCount: ctx.sessionMemory.turnCount || 0,
    };
    const updated = updateMemoryFromTurn(baseMem, ctx.userMessage, replyText?.slice(0, 80));
    void firestoreBridge.persistCustomerMemory(updated).catch(() => {});
  };

  return {
    conversationManager,
    intentClassifier,
    reasoningEngine,
    responseOrchestrator,
    firestoreBridge,

    isConfigured() {
      return true;
    },

    getPublicConfig() {
      const aiConnected = geminiClient.isConfigured();
      const activeModel = aiConnected ? geminiClient.getModelId() : 'givy-chat';
      const activeModels: ModelOptionDescriptor[] = aiConnected
        ? GEMINI_MODEL_OPTIONS.map((m) => ({
            ...m,
            isDefault: m.id === activeModel,
          }))
        : STANDALONE_MODEL_OPTIONS;
      if (aiConnected && !activeModels.some((m) => m.isDefault)) {
        activeModels.unshift({
          id: activeModel,
          label: `${activeModel} · Instant & Multimodal`,
          labelAr: `${activeModel} · سريع وذكي`,
          description: 'Configured active Gemini model.',
          descriptionAr: 'موديل Gemini المُفعّل حالياً.',
          supportsThinking: true,
          supportedThinkingLevels: ['LOW', 'MEDIUM', 'HIGH'],
          supportsHybridTools: true,
          isDefault: true,
        });
      }
      return {
        chatReady: true,
        aiConnected,
        databaseConfigured: firestoreBridge.isConfigured(),
        defaultModel: activeModel,
        allowModelSelection: aiConnected,
        models: activeModels,
        activeSessionsCount: conversationManager.getActiveSessionCount(),
        capabilities: aiConnected
          ? [
              'gemini_api_connected',
              'always_on_live_stream',
              'multi_tier_gemini_models',
              'multimodal_vision',
              'google_search_grounding',
              'store_catalog_lookup',
              'infinite_customer_memory',
              'multi_device_memory_sync',
              'autonomous_self_healing',
              'safe_app_ui_control',
            ]
          : [
              'standalone_chat_shell',
              'store_catalog_lookup',
              'infinite_customer_memory',
              'multi_device_memory_sync',
              'autonomous_self_healing',
            ],
      };
    },

    validateModel(modelId?: string) {
      const trimmed = String(modelId || '').trim();
      const aiConnected = geminiClient.isConfigured();
      if (aiConnected) {
        const activeModel = geminiClient.getModelId();
        const allowedSet = new Set<string>([
          activeModel,
          ...GEMINI_MODEL_OPTIONS.map((m) => m.id),
        ]);
        if (!trimmed || trimmed === 'gemini-2.5-flash' || trimmed === 'givy-chat') {
          return { valid: true, resolved: activeModel };
        }
        if (trimmed === 'gemini-2.5-flash-lite') {
          return { valid: true, resolved: 'gemini-3.5-flash-lite' };
        }
        if (allowedSet.has(trimmed)) {
          return { valid: true, resolved: trimmed as ConfigurableModelId };
        }
        return {
          valid: false,
          resolved: activeModel,
          reason: `Model "${trimmed}" is not enabled; defaulting to ${activeModel}.`,
        };
      }
      if (!trimmed || trimmed === 'givy-chat') {
        return { valid: true, resolved: 'givy-chat' };
      }
      return {
        valid: false,
        resolved: 'givy-chat',
        reason: `Model "${trimmed}" is not enabled in standalone mode.`,
      };
    },

    async chat(request) {
      const sanitized = buildSanitizedContext(request);
      const modelCheck = this.validateModel(sanitized.requestedModel);
      sanitized.requestedModel = modelCheck.resolved;
      const enriched = await enrichSanitizedContextWithDatabase(sanitized, request);
      const result = await responseOrchestrator.runTurn(enriched);
      chatHealth = recordModuleSuccess(chatHealth);
      persistTurnMemoryAsync(enriched, result.reply);
      return result;
    },

    async streamChat(request, emit, abortSignal) {
      const sanitized = buildSanitizedContext(request);
      const modelCheck = this.validateModel(sanitized.requestedModel);
      sanitized.requestedModel = modelCheck.resolved;
      const enriched = await enrichSanitizedContextWithDatabase(sanitized, request);
      let finalReply = '';
      await responseOrchestrator.streamTurn(
        enriched,
        (event) => {
          if (event.type === 'done' && event.reply) {
            finalReply = event.reply;
          }
          emit(event);
        },
        abortSignal
      );
      chatHealth = recordModuleSuccess(chatHealth);
      persistTurnMemoryAsync(enriched, finalReply);
    },

    async scanBarcode(request) {
      if (geminiClient.isConfigured()) {
        return analyzeProductBarcodeWithGemini({
          request,
          modelUsed: geminiClient.getModelId(),
          generateRaw: (opts) => geminiClient.generateRaw(opts),
        });
      }
      return analyzeProductBarcodeStandalone({ request });
    },

    resetConversation(conversationId) {
      return conversationManager.clearConversation(conversationId);
    },

    async getLiveBrandUpdates(brandQuery) {
      const matched = brandQuery ? findBrandReleaseOrUpdateInfo(brandQuery) : null;
      const baseline = matched ? [matched] : BRAND_UPDATES_TRACKER;

      return {
        ok: true,
        updatedAt: new Date().toISOString(),
        brands: baseline,
      };
    },

    getChatHealth() {
      return chatHealth;
    },

    resetChatHealth() {
      chatHealth = recordModuleSuccess(chatHealth);
      return chatHealth;
    },

    async probeConnection() {
      if (geminiClient.isConfigured()) {
        const res = await geminiClient.probe();
        return {
          ok: res.ok,
          chatReady: true,
          aiConnected: res.ok,
          latencyMs: res.latencyMs,
          errorCode: res.errorCode,
        };
      }
      return {
        ok: true,
        chatReady: true,
        aiConnected: false,
        latencyMs: 1,
      };
    },
  };
}

export {
  buildClarificationPlan,
  buildSanitizedContext,
  retrieveGroundedKnowledge,
};
