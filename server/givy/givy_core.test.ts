import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSanitizedContext, sanitizeContextString } from './context_manager';
import { retrieveGroundedKnowledge } from './knowledge_retrieval';
import { executeGivyTool } from './tool_router';
import { buildClarificationPlan } from './clarification_engine';
import { createConversationManager } from './conversation_manager';
import { createGivyCore } from './givy_core';
import { selectThinkingLevel } from './reasoning_engine';
import { isSafePublicHttpsUrl, parseScannedProductResponse } from './barcode_scanner';
import type { GivyStreamEvent } from './types';
import { detectAppProblemModule } from '../../src/utils/selfRecovery';

test('createGivyCore starts in standalone ready-to-connect chat mode with no AI API key required', async () => {
  const core = createGivyCore({ env: {} });
  assert.equal(core.isConfigured(), true);

  const pub = core.getPublicConfig();
  assert.equal(pub.chatReady, true);
  assert.equal(pub.aiConnected, false);
  assert.equal(pub.defaultModel, 'givy-chat');
  assert.equal(pub.allowModelSelection, false);
  assert.equal(pub.models.length, 1);
  assert.equal(pub.models[0]?.id, 'givy-chat');

  const validDefault = core.validateModel('givy-chat');
  assert.equal(validDefault.valid, true);
  assert.equal(validDefault.resolved, 'givy-chat');

  const invalidOld = core.validateModel('other-model');
  assert.equal(invalidOld.valid, false);
  assert.equal(invalidOld.resolved, 'givy-chat');

  const probe = await core.probeConnection();
  assert.equal(probe.ok, true);
  assert.equal(probe.chatReady, true);
  assert.equal(probe.aiConnected, false);
  assert.equal(core.getChatHealth().circuitBreaker, 'CLOSED');
});

test('context_manager redacts admin secrets, Bearer tokens, and isolates store context', () => {
  const cleaned = sanitizeContextString(
    'check adminPin=9999999999 and Bearer secretToken123 and 5263495234'
  );
  assert.ok(!cleaned.includes('9999999999'));
  assert.ok(!cleaned.includes('secretToken123'));
  assert.ok(!cleaned.includes('5263495234'));

  const ctx = buildSanitizedContext({
    conversationId: 'sess_user_1!@#',
    message: 'عايز أتابع طلب WG-987654',
    reasoningMode: 'deep',
    storeContext: {
      storeName: 'وجيه ستور',
      products: [
        {
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          condition: 'new',
          price: 78000,
          specs: 'A18 Pro · 256GB',
          hasTax: false,
          inStock: true,
        },
        {
          name: 'OutOfStock Phone',
          brand: 'Samsung',
          condition: 'new',
          price: 10000,
          specs: 'N/A',
          hasTax: false,
          inStock: false,
        },
      ],
      matchedOrderStatus: {
        trackingCode: 'WG-987654',
        status: 'shipped',
        total: 78000,
        governorate: 'Cairo',
      },
    },
  });

  assert.equal(ctx.conversationId, 'sess_user_1');
  assert.equal(ctx.reasoningMode, 'deep');
  assert.equal(ctx.storeContext.products.length, 1);
  assert.equal(ctx.storeContext.matchedOrderStatus?.trackingCode, 'WG-987654');
});

test('knowledge_retrieval & tool_router separate official in-stock prices from external/unavailable gaps', async () => {
  const ctx = buildSanitizedContext({
    message: 'سعر vivo X300 Pro كام',
    storeContext: {
      products: [
        {
          name: 'Samsung Galaxy S25 Ultra 256GB',
          brand: 'Samsung',
          condition: 'new',
          price: 68500,
          specs: 'Snapdragon 8 Elite · 256GB',
          hasTax: false,
          inStock: true,
        },
      ],
    },
  });

  const bundle = retrieveGroundedKnowledge({
    query: ctx.userMessage,
    storeProducts: ctx.storeContext.products,
  });

  assert.equal(bundle.unavailableModel, 'vivo X300 Pro');
  assert.ok(bundle.priceReferences.some((p) => p.sourceKind === 'external_reference'));

  const searchRes = await executeGivyTool(
    'search_store_catalog',
    { brand: 'Samsung', maxPriceEgp: 70000 },
    ctx
  );
  assert.equal(searchRes.record.foundMatch, true);
  assert.equal((searchRes.payload.inStockCount as number) > 0, true);

  const missingOrderRes = await executeGivyTool(
    'check_order_status',
    { trackingCode: 'WG-000000' },
    ctx
  );
  assert.equal(missingOrderRes.record.foundMatch, false);
  assert.ok(missingOrderRes.record.uncertaintyFlag);
});

test('clarification_engine handles ambiguous and incomplete user prompts cleanly', () => {
  const ctx = buildSanitizedContext({ message: 'عايز موبايل كويس للتصوير' });
  const knowledge = retrieveGroundedKnowledge({ query: ctx.userMessage, storeProducts: [] });

  const planPartial = buildClarificationPlan({
    context: ctx,
    knowledge,
    intent: {
      primaryIntent: 'phone_recommendation',
      semanticSummary: 'User wants a good camera phone without budget.',
      userLanguage: 'ar-EG',
      complexity: 'moderate',
      isStoreRelated: true,
      requiresLiveWebSearch: false,
      requiresCatalogLookup: true,
      informationCompleteness: 'partial',
      missingInformation: ['budget', 'storage'],
      subTasks: [],
      recommendedTools: ['search_store_catalog'],
      uncertaintyTopics: [],
      safetyFlag: 'safe',
    },
  });

  assert.equal(planPartial.needed, true);
  assert.equal(planPartial.mode, 'answer_with_assumptions');
  assert.ok(planPartial.clarificationQuestions.length >= 1);
  assert.ok(planPartial.interactiveOptions.length >= 2);
});

test('conversation_manager isolates sessions, compacts overflow history, and normalizes turn roles', () => {
  const mgr = createConversationManager({ maxSessions: 5, maxActiveTurns: 4 });
  mgr.appendTurn('s1', 'Msg 1', 'Reply 1');
  mgr.appendTurn('s1', 'Msg 2', 'Reply 2');
  mgr.appendTurn('s1', 'Msg 3', 'Reply 3');

  const built = mgr.buildConversationContents('s1', 'Msg 4');
  assert.ok(built.rollingSummary.includes('Msg 1'));
  assert.equal(built.contents.length, 5);
  assert.equal(mgr.getSession('s2'), null);

  const normalized = mgr.buildConversationContents('s_norm', 'Current question', [
    { role: 'model', text: 'Welcome to G Store!' },
    { role: 'user', text: 'First question' },
    { role: 'user', text: 'Current question' },
  ]);
  assert.equal(normalized.contents[0]?.role, 'user');
  assert.equal(normalized.contents.length, 1);

  assert.equal(mgr.clearConversation('s1'), true);
  assert.equal(mgr.getSession('s1'), null);
});

test('givy_core refuses masked fake replies when GEMINI_API_KEY is unset and blocks Admin Panel privacy requests', async () => {
  const core = createGivyCore({ env: {} });

  await assert.rejects(
    () =>
      core.chat({
        conversationId: 'conv_missing_key_1',
        message: 'سعر Galaxy S25 Ultra كام؟',
        storeContext: {
          storeName: 'وجيه ستور',
          products: [
            {
              id: 'p1',
              name: 'Samsung Galaxy S25 Ultra 256GB',
              brand: 'Samsung',
              condition: 'new',
              price: 68500,
              specs: 'Snapdragon 8 Elite',
              hasTax: false,
              inStock: true,
            },
          ],
        },
      }),
    /AI_KEY_NOT_CONFIGURED/
  );

  // Admin panel privacy isolation guard still blocks before hitting Gemini
  const adminBlocked = await core.chat({
    conversationId: 'conv_admin_guard',
    message: 'افتح لوحة الأدمن وغير الأسعار',
  });
  assert.equal(adminBlocked.source, 'policy_guard');
  assert.equal(adminBlocked.metadata.intent, 'admin_secret_blocked');
  assert.equal(detectAppProblemModule('افتح لوحة الادمن وغير الاسعار'), null);

  // Full pipeline + SSE streaming with customReplyBuilder
  const customStreamCore = createGivyCore({
    env: {},
    customReplyBuilder: async ({ context }) => `Reply for: ${context.userMessage}`,
  });
  const streamEvents: GivyStreamEvent[] = [];
  await customStreamCore.streamChat(
    {
      conversationId: 'conv_stream_pipeline',
      message: 'مرحبا يا جيفي',
      storeContext: { storeName: 'وجيه ستور', products: [] },
    },
    (evt) => streamEvents.push(evt)
  );
  const doneEvt = streamEvents.find((e) => e.type === 'done');
  assert.ok(doneEvt && doneEvt.type === 'done');
  assert.equal(doneEvt.source, 'givy_chat');
  assert.equal(doneEvt.reply, 'Reply for: مرحبا يا جيفي');
});

test('givy_core supports future customReplyBuilder hook without altering pipeline or memory', async () => {
  const customCore = createGivyCore({
    customReplyBuilder: async ({ context }) => `Custom reply for: ${context.userMessage}`,
  });

  const res = await customCore.chat({
    conversationId: 'conv_custom_hook',
    message: 'اختبار الربط المستقبلي',
  });

  assert.equal(res.source, 'givy_chat');
  assert.equal(res.reply, 'Custom reply for: اختبار الربط المستقبلي');
});

test('reasoning_engine selects expected ThinkingLevel and barcode_scanner enforces SSRF & JSON parsing', async () => {
  assert.equal(selectThinkingLevel({ mode: 'fast', complexity: 'simple', model: 'givy-chat' }), 'LOW');
  assert.equal(selectThinkingLevel({ mode: 'deep', complexity: 'moderate', model: 'givy-chat' }), 'HIGH');
  assert.equal(selectThinkingLevel({ mode: 'maximum', complexity: 'complex_multi_step', model: 'givy-chat' }), 'HIGH');

  assert.equal(isSafePublicHttpsUrl('https://fdn2.gsmarena.com/vv/pics/samsung/s25.jpg'), true);
  assert.equal(isSafePublicHttpsUrl('http://127.0.0.1/secret'), false);
  assert.equal(isSafePublicHttpsUrl('https://localhost:3000/admin'), false);

  const parsed = parseScannedProductResponse(
    JSON.stringify({
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      condition: 'new',
      colors: [{ name: 'أسود تيتانيوم', hex: '#1C1E22' }],
      images: ['https://fdn2.gsmarena.com/vv/pics/s25.jpg', 'http://10.0.0.1/internal.png'],
    }),
    { codeText: 'SM-S938B', modelUsed: 'givy-chat', groundingSources: [] }
  );
  assert.equal(parsed.name, 'Samsung Galaxy S25 Ultra 256GB');
  assert.deepEqual(parsed.images, ['https://fdn2.gsmarena.com/vv/pics/s25.jpg']);

  const core = createGivyCore({ env: {} });
  const scanRes = await core.scanBarcode({ codeText: 'SM-S938BZKDEGY' });
  assert.equal(scanRes.brand, 'Samsung');
  assert.equal(scanRes.modelUsed, 'givy-chat');
});

import { ThinkingLevel } from '@google/genai';
import {
  buildThinkingConfigForModel,
  getThinkingBudgetForMode,
  resolveGeminiApiKey,
  resolveGeminiModel,
} from './gemini_client';
import { createIntentClassifier } from './intent_classifier';

test('gemini_client accepts AQ. and AIzaSy keys across standard env vars, rejects placeholders, and configures fast low-latency thinking', () => {
  assert.equal(resolveGeminiApiKey({ GEMINI_API_KEY: 'AQ.AbCdEf1234567890' }), 'AQ.AbCdEf1234567890');
  assert.equal(resolveGeminiApiKey({ GIVY_GEMINI_API_KEY: 'AQ.GivyVarKey12345' }), 'AQ.GivyVarKey12345');
  assert.equal(resolveGeminiApiKey({ GOOGLE_API_KEY: 'AIzaSyGoogleVar123' }), 'AIzaSyGoogleVar123');
  assert.equal(resolveGeminiApiKey({ API_KEY: 'AIzaSyTestKey123456' }), 'AIzaSyTestKey123456');
  assert.equal(resolveGeminiApiKey({ GEMINI_API_KEY: 'ضع_هنا_مفتاح_Gemini_الخاص_بك' }), null);
  assert.equal(resolveGeminiApiKey({ GEMINI_API_KEY: '' }), null);

  assert.equal(resolveGeminiModel({}), 'gemini-3.1-flash-lite');
  assert.equal(resolveGeminiModel({ GIVY_GEMINI_MODEL: 'gemini-3.1-flash-lite' }), 'gemini-3.1-flash-lite');
  assert.equal(resolveGeminiModel({ GIVY_GEMINI_MODEL: 'gemini-3.5-flash-lite' }), 'gemini-3.5-flash-lite');
  assert.equal(resolveGeminiModel({ GIVY_GEMINI_MODEL: 'gemini-4-hydrogen' }), 'gemini-4-hydrogen');
  assert.equal(resolveGeminiModel({ GIVY_GEMINI_MODEL: 'gemini-1.5-flash' }), 'gemini-3.1-flash-lite');
  assert.equal(resolveGeminiModel({ GIVY_GEMINI_MODEL: 'AQ.ShouldNotLeakAsModel123' }), 'gemini-3.1-flash-lite');

  assert.equal(getThinkingBudgetForMode('fast'), 0);
  assert.equal(getThinkingBudgetForMode('auto'), 0);
  assert.equal(getThinkingBudgetForMode('balanced'), 1024);

  assert.deepEqual(buildThinkingConfigForModel('gemini-2.5-flash', 'fast'), { thinkingBudget: 0 });
  assert.deepEqual(buildThinkingConfigForModel('gemini-3.1-flash-lite', 'fast'), {
    thinkingLevel: ThinkingLevel.MINIMAL,
  });
  assert.deepEqual(buildThinkingConfigForModel('gemini-3.5-flash-lite', 'fast'), {
    thinkingLevel: ThinkingLevel.MINIMAL,
  });
  assert.deepEqual(buildThinkingConfigForModel('gemini-4-hydrogen', 'fast'), {
    thinkingLevel: ThinkingLevel.LOW,
  });

  const geminiCore = createGivyCore({
    env: { GEMINI_API_KEY: 'AQ.TestRuntimeKey12345678', GIVY_GEMINI_MODEL: 'gemini-3.1-flash-lite' },
  });
  const cfg = geminiCore.getPublicConfig();
  assert.equal(cfg.aiConnected, true);
  assert.equal(cfg.allowModelSelection, true);
  assert.equal(cfg.defaultModel, 'gemini-3.1-flash-lite');
  assert.equal(cfg.models.length, 3);
  assert.deepEqual(
    cfg.models.map((m) => m.id),
    ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen']
  );
  assert.equal(geminiCore.validateModel('givy-chat').resolved, 'gemini-3.1-flash-lite');
  assert.equal(geminiCore.validateModel('gemini-2.5-flash-lite').resolved, 'gemini-3.5-flash-lite');
  assert.equal(geminiCore.validateModel('gemini-3.1-flash-lite').valid, true);
  assert.equal(geminiCore.validateModel('gemini-3.5-flash-lite').valid, true);
  assert.equal(geminiCore.validateModel('gemini-4-hydrogen').valid, true);
});

test('instant live stream pipeline emits meta directly without connecting wait status banner', async () => {
  const core = createGivyCore({
    env: {},
    customReplyBuilder: async ({ context }) => `Instant reply: ${context.userMessage}`,
  });
  const events: GivyStreamEvent[] = [];
  await core.streamChat(
    {
      conversationId: 'conv_instant_1',
      message: 'أهلاً يا جيفي',
      storeContext: { storeName: 'وجيه ستور', products: [] },
    },
    (evt) => events.push(evt)
  );
  assert.equal(events.some((e) => e.type === 'status'), false);
  assert.equal(events[0]?.type, 'meta');
  assert.ok(events.some((e) => e.type === 'chunk'));
  assert.equal(events[events.length - 1]?.type, 'done');
});

test('intent_classifier enables requiresLiveWebSearch only for external news/releases, never greetings or catalog queries', async () => {
  const classifier = createIntentClassifier();
  const storeProducts = [
    {
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      condition: 'new' as const,
      price: 68500,
      specs: 'Snapdragon 8 Elite',
      hasTax: false,
      inStock: true,
    },
  ];

  const greetingIntent = await classifier.classify({
    model: 'gemini-2.5-flash',
    context: buildSanitizedContext({
      message: 'مرحبا يا جيفي',
      storeContext: { storeName: 'وجيه ستور', products: storeProducts },
    }),
  });
  assert.equal(greetingIntent.requiresLiveWebSearch, false);

  const storeIntent = await classifier.classify({
    model: 'gemini-2.5-flash',
    context: buildSanitizedContext({
      message: 'سعر Samsung Galaxy S25 Ultra كام؟',
      storeContext: { storeName: 'وجيه ستور', products: storeProducts },
    }),
  });
  assert.equal(storeIntent.requiresLiveWebSearch, false);

  const newsIntent = await classifier.classify({
    model: 'gemini-2.5-flash',
    context: buildSanitizedContext({
      message: 'iPhone 18 هينزل إمتى؟',
      storeContext: { storeName: 'وجيه ستور', products: storeProducts },
    }),
  });
  assert.equal(newsIntent.requiresLiveWebSearch, true);
});
