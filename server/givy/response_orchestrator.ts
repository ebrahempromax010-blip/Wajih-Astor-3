import { buildClarificationPlan } from './clarification_engine';
import type { ConversationManager } from './conversation_manager';
import { isSelectableGeminiModel, type GivyGeminiClient } from './gemini_client';
import type { IntentClassifier } from './intent_classifier';
import { retrieveGroundedKnowledge } from './knowledge_retrieval';
import { detectUserSentiment } from '../../src/utils/sentimentAnalyzer';
import type { ReasoningEngine } from './reasoning_engine';
import type {
  ChatTurnContent,
  ConfigurableModelId,
  GivyOrchestratedResult,
  GivyStreamEvent,
  IntentClassificationResult,
  SanitizedRequestContext,
} from './types';

function buildSecurityPolicyRefusal(language: IntentClassificationResult['userLanguage']): string {
  if (language === 'en') {
    return 'I have permission to test and reset public store features for you, but I cannot access or control the private Admin Panel, PIN codes, API keys, or other customers’ private order records. How can I help you with devices or store checks?';
  }
  return 'عذراً، صلاحياتي تشمل تجربة وفحص وإعادة ضبط أقسام المتجر العامة لخدمتك، لكن لا يمكنني الدخول إلى لوحة الأدمن الخصوصية أو التحكم فيها أو كشف أكواد الـ PIN ومفاتيح الـ API أو بيانات عملاء آخرين. أقدر أساعدك إزاي في المتجر؟ 😊';
}

function buildMissingApiKeyMessage(language: IntentClassificationResult['userLanguage']): string {
  if (language === 'en') {
    return 'AI_KEY_NOT_CONFIGURED: Givy is connected to Google Gemini API on the server, but GEMINI_API_KEY is not set yet. Please add GEMINI_API_KEY in Settings > Secrets so Gemini can answer every message.';
  }
  return 'AI_KEY_NOT_CONFIGURED: شات جيفي مربوط بمحرك Google Gemini API على الخادم، لكن متغير GEMINI_API_KEY غير مُضاف بعد. أضف مفتاح Gemini في Settings > Secrets ليرد Gemini على جميع الرسائل فوراً.';
}

export interface ResponseOrchestrator {
  runTurn(context: SanitizedRequestContext): Promise<GivyOrchestratedResult>;
  streamTurn(
    context: SanitizedRequestContext,
    emit: (event: GivyStreamEvent) => void,
    abortSignal?: AbortSignal
  ): Promise<void>;
}

export function createResponseOrchestrator(deps: {
  conversations: ConversationManager;
  intentClassifier: IntentClassifier;
  reasoningEngine: ReasoningEngine;
  geminiClient?: GivyGeminiClient;
  customReplyBuilder?: (params: {
    context: SanitizedRequestContext;
    intent: IntentClassificationResult;
  }) => Promise<string> | string;
}): ResponseOrchestrator {
  const { conversations, intentClassifier, reasoningEngine, geminiClient, customReplyBuilder } = deps;

  const resolveTurnModel = (context: SanitizedRequestContext): ConfigurableModelId => {
    if (!geminiClient?.isConfigured()) {
      return 'givy-chat';
    }
    if (isSelectableGeminiModel(context.requestedModel)) {
      return String(context.requestedModel).trim() as ConfigurableModelId;
    }
    return geminiClient.getModelId();
  };

  const preparePipeline = async (context: SanitizedRequestContext) => {
    const model: ConfigurableModelId = resolveTurnModel(context);

    const intent = await intentClassifier.classify({ context, model });

    if (intent.safetyFlag === 'admin_secret_request') {
      const refusal = buildSecurityPolicyRefusal(intent.userLanguage);
      conversations.appendTurn(context.conversationId, context.userMessage, refusal);
      return {
        blocked: true as const,
        model,
        intent,
        refusal,
      };
    }

    const knowledge = retrieveGroundedKnowledge({
      query: context.userMessage,
      storeProducts: context.storeContext.products,
      unavailableModelHint: context.unavailableModelHint,
    });

    const sentiment = detectUserSentiment(context.userMessage);
    const clarification = buildClarificationPlan({ context, intent, knowledge });

    const { contents } = conversations.buildConversationContents(
      context.conversationId,
      context.userMessage,
      context.history,
      context.replaceHistory,
      context.imageAttachment
    );

    const reasoning = await reasoningEngine.executeReasoningAndTools({
      model,
      context,
      intent,
      knowledge,
      baseContents: contents,
    });

    return {
      blocked: false as const,
      model,
      intent,
      knowledge,
      sentiment,
      clarification,
      reasoning,
      contents,
    };
  };

  return {
    async runTurn(context) {
      const prep = await preparePipeline(context);
      const nowIso = new Date().toISOString();

      if (prep.blocked) {
        return {
          conversationId: context.conversationId,
          reply: prep.refusal,
          source: 'policy_guard',
          metadata: {
            intent: 'admin_secret_blocked',
            modelUsed: prep.model,
            reasoningMode: context.reasoningMode,
            thinkingLevel: 'LOW',
            complexity: 'simple',
            toolsUsed: [],
            verificationTimestamp: nowIso,
          },
        };
      }

      let finalText = '';
      let modelUsed = prep.model;
      let groundingSources = prep.reasoning.groundingSources;

      if (customReplyBuilder) {
        finalText = await customReplyBuilder({ context, intent: prep.intent });
      } else if (geminiClient?.isConfigured()) {
        const aiRes = await geminiClient.generateReply({
          context,
          intent: prep.intent,
          knowledge: prep.knowledge,
          baseContents: prep.contents as ChatTurnContent[],
          modelId: prep.model,
        });
        finalText = aiRes.text;
        modelUsed = aiRes.modelUsed || prep.model;
        if (aiRes.groundingSources.length > 0) {
          groundingSources = aiRes.groundingSources;
        }
      } else {
        throw new Error(buildMissingApiKeyMessage(prep.intent.userLanguage));
      }

      if (finalText) {
        conversations.appendTurn(context.conversationId, context.userMessage, finalText);
      }

      return {
        conversationId: context.conversationId,
        reply: finalText,
        source: 'givy_chat',
        metadata: {
          intent: prep.intent.primaryIntent,
          sentiment: prep.sentiment,
          modelUsed,
          reasoningMode: context.reasoningMode,
          thinkingLevel: prep.reasoning.thinkingLevel,
          complexity: prep.intent.complexity,
          toolsUsed: prep.reasoning.toolsUsed.map((t) => t.toolName),
          subTasks: prep.reasoning.subSteps,
          clarificationQuestions: prep.clarification.clarificationQuestions.length
            ? prep.clarification.clarificationQuestions
            : undefined,
          interactiveOptions: prep.clarification.interactiveOptions.length
            ? prep.clarification.interactiveOptions
            : undefined,
          groundingSources: groundingSources.length ? groundingSources : undefined,
          priceReferences: prep.reasoning.priceReferences.length
            ? prep.reasoning.priceReferences
            : undefined,
          unavailableModel: prep.knowledge.unavailableModel,
          verificationTimestamp: nowIso,
          confidenceLevel: prep.reasoning.confidenceLevel,
        },
      };
    },

    async streamTurn(context, emit, abortSignal) {
      const prep = await preparePipeline(context);
      const nowIso = new Date().toISOString();

      if (prep.blocked) {
        const blockedMeta: GivyOrchestratedResult['metadata'] = {
          intent: 'admin_secret_blocked',
          modelUsed: prep.model,
          reasoningMode: context.reasoningMode,
          thinkingLevel: 'LOW',
          complexity: 'simple',
          toolsUsed: [],
          verificationTimestamp: nowIso,
        };
        emit({ type: 'meta', source: 'policy_guard', metadata: blockedMeta });
        emit({ type: 'chunk', text: prep.refusal });
        emit({ type: 'done', reply: prep.refusal, source: 'policy_guard', metadata: blockedMeta });
        return;
      }

      if (abortSignal?.aborted) return;

      const baseMeta: GivyOrchestratedResult['metadata'] = {
        intent: prep.intent.primaryIntent,
        sentiment: prep.sentiment,
        modelUsed: prep.model,
        reasoningMode: context.reasoningMode,
        thinkingLevel: prep.reasoning.thinkingLevel,
        complexity: prep.intent.complexity,
        toolsUsed: prep.reasoning.toolsUsed.map((t) => t.toolName),
        subTasks: prep.reasoning.subSteps,
        clarificationQuestions: prep.clarification.clarificationQuestions.length
          ? prep.clarification.clarificationQuestions
          : undefined,
        interactiveOptions: prep.clarification.interactiveOptions.length
          ? prep.clarification.interactiveOptions
          : undefined,
        priceReferences: prep.reasoning.priceReferences.length
          ? prep.reasoning.priceReferences
          : undefined,
        unavailableModel: prep.knowledge.unavailableModel,
        verificationTimestamp: nowIso,
        confidenceLevel: prep.reasoning.confidenceLevel,
      };

      emit({ type: 'meta', source: 'givy_chat', metadata: baseMeta });

      let finalText = '';
      let finalMeta = baseMeta;

      if (customReplyBuilder) {
        finalText = await customReplyBuilder({ context, intent: prep.intent });
        emit({ type: 'chunk', text: finalText });
      } else if (geminiClient?.isConfigured()) {
        const aiStreamRes = await geminiClient.streamReply({
          context,
          intent: prep.intent,
          knowledge: prep.knowledge,
          baseContents: prep.contents as ChatTurnContent[],
          modelId: prep.model,
          abortSignal,
          onChunk: (piece) => emit({ type: 'chunk', text: piece }),
        });
        finalText = aiStreamRes.text;
        finalMeta = {
          ...baseMeta,
          modelUsed: aiStreamRes.modelUsed || prep.model,
          ...(aiStreamRes.groundingSources.length > 0
            ? { groundingSources: aiStreamRes.groundingSources }
            : {}),
        };
      } else {
        throw new Error(buildMissingApiKeyMessage(prep.intent.userLanguage));
      }

      if (finalText) {
        conversations.appendTurn(context.conversationId, context.userMessage, finalText);
      }
      emit({
        type: 'done',
        reply: finalText,
        source: 'givy_chat',
        metadata: finalMeta,
      });
    },
  };
}
