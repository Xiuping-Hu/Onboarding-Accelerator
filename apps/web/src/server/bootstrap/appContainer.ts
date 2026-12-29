import { dirname, join } from 'node:path';
import { ZodError } from 'zod';
import { PrismaAuthSessionRepository } from '../authSessionRepository';
import { loadConfig } from '../config';
import { AppError } from '../core/errors/appError';
import { LocalHashEmbeddingService, OpenAiEmbeddingService } from '../embeddingService';
import { createAnswerProvider } from '../infrastructure/ai/answerProviderFactory';
import { getPrismaClient } from '../infrastructure/prisma/prismaClient';
import { PrismaReadinessProbe } from '../infrastructure/prisma/prismaReadiness';
import {
  KnowledgeMapNotFoundError,
  KnowledgeMapValidationError,
  PrismaKnowledgeMapRepository,
} from '../knowledgeMapService';
import { PrismaLoginAuditRepository, NoopLoginAuditRepository } from '../loginAuditRepository';
import { ConsoleLogService, FileLogService } from '../logService';
import { createAskController } from '../modules/ask/ask.controller';
import { AskService } from '../modules/ask/ask.service';
import { GroundedAnswerCache } from '../modules/assistant/answerCache';
import { createAuthController } from '../modules/auth/auth.controller';
import { AuthService } from '../modules/auth/auth.service';
import { createChatController } from '../modules/chat/chat.controller';
import { ChatService } from '../modules/chat/chat.service';
import { createGuideController } from '../modules/guide/guide.controller';
import { GuideService } from '../modules/guide/guide.service';
import { KnowledgeMapService } from '../modules/knowledge-maps/knowledgeMap.application.service';
import { createLogController } from '../modules/logs/log.controller';
import { LogQueryService } from '../modules/logs/log.service';
import { createOnboardingController } from '../modules/onboarding/onboarding.controller';
import { createStaticRoadmapController } from '../modules/onboarding/staticRoadmap.controller';
import { OnboardingRoadmapAgent } from '../modules/onboarding/onboarding.agent';
import { PrismaOnboardingRepository } from '../modules/onboarding/onboarding.prisma.repository';
import { FileOnboardingRepository } from '../modules/onboarding/onboarding.repository';
import { OnboardingService } from '../modules/onboarding/onboarding.service';
import { createSessionController } from '../modules/sessions/session.controller';
import { SessionService } from '../modules/sessions/session.service';
import { createSystemController } from '../modules/system/system.controller';
import { SystemService } from '../modules/system/system.service';
import { createSourceController } from '../modules/sources/source.controller';
import { PgvectorKnowledgeBase } from '../pgvectorKnowledgeBase';
import { PrismaSessionRepository } from '../postgresSessionRepository';
import { createConfiguredRagInputAdapters } from '../ragAdapters/index';
import { RagService } from '../modules/rag/rag.service';
import {
  createStaticRoadmapService,
  DisabledStaticRoadmapService,
} from '../modules/static-roadmap';
import { createStaticRoadmapCronController } from '../modules/static-roadmap/staticRoadmapCron.controller';
import { createRagIngestionCronController } from '../modules/rag-ingestion/ragIngestionCron.controller';
import { createRagWorkflowController } from '../modules/rag-workflows/ragWorkflow.controller';
import {
  InMemoryRagWorkflowRepository,
  PrismaRagWorkflowRepository,
} from '../modules/rag-workflows/ragWorkflow.repository';
import { createRagWorkflowRuntime } from '../modules/rag-workflows/ragWorkflow.runtime';
import { RagWorkflowService } from '../modules/rag-workflows/ragWorkflow.service';
import { createWorkflowToolRegistry } from '../modules/rag-workflows/ragWorkflow.tools';
import { FileSessionRepository, SessionNotFoundError } from '../sessionRepository';
import { PrismaUserRepository } from '../userRepository';
import { DisabledWebSearchProvider } from '../webSearchProvider';
import { SourceLinkService } from '../sourceLinkService';

export function createAppContainer() {
  const config = loadConfig();
  const prisma = config.databaseUrl
    ? getPrismaClient({
        connectionString: config.databaseUrl,
        max: config.postgresPoolMax,
        ssl: config.postgresSsl,
      })
    : undefined;
  const users = prisma ? new PrismaUserRepository(prisma) : undefined;
  const authSessions = prisma ? new PrismaAuthSessionRepository(prisma) : undefined;
  const loginAudit = prisma
    ? new PrismaLoginAuditRepository(prisma)
    : new NoopLoginAuditRepository();
  const sessions =
    config.sessionStore === 'postgres' && prisma
      ? new PrismaSessionRepository(prisma)
      : new FileSessionRepository(config.sessionStorePath);
  const knowledge = prisma
    ? new PrismaKnowledgeMapRepository(prisma, config.ragAllowedAccessScopes)
    : undefined;
  const knowledgeMaps =
    config.ragKnowledgeMapEnabled && knowledge ? new KnowledgeMapService(knowledge) : undefined;
  const logs =
    process.env.VERCEL === '1' ? new ConsoleLogService() : new FileLogService(config.logStorePath);
  const answers = createAnswerProvider(config);
  const answerCache = new GroundedAnswerCache(
    { maxEntries: config.ragCacheMaxEntries, ttlMs: config.ragCacheTtlMs },
    logs,
  );
  const embeddings =
    config.embeddingProvider === 'local'
      ? new LocalHashEmbeddingService()
      : new OpenAiEmbeddingService({
          apiKey: config.openAiApiKey,
          model: config.openAiEmbeddingModel,
          timeoutMs: config.openAiTimeoutMs,
          maxRetries: config.openAiMaxRetries,
        });
  const vectorKnowledgeBase =
    config.ragVectorEnabled && prisma
      ? new PgvectorKnowledgeBase(
          prisma,
          embeddings,
          config.ragVectorLimit,
          config.ragAllowedAccessScopes,
          config.embeddingProfile,
          {
            minScore: config.ragVectorMinScore,
            maxEntries: config.ragCacheMaxEntries,
            ttlMs: config.ragCacheTtlMs,
          },
        )
      : undefined;
  const rag = new RagService(
    new DisabledWebSearchProvider(config.webSearchAllowed),
    config.ragInputAdaptersEnabled ? createConfiguredRagInputAdapters(config) : [],
    vectorKnowledgeBase,
    config.ragSeedKnowledgeEnabled,
    (metric) => logs.recordRetrieval(metric),
  );
  const resolveRagAccessScopes = async (userId: string): Promise<string[]> => {
    if (knowledge && !config.authDisabled) return knowledge.accessScopesFor(userId);
    return config.ragAllowedAccessScopes.includes('all_users') ? ['all_users'] : [];
  };
  const ragWorkflowRepository = prisma
    ? new PrismaRagWorkflowRepository(prisma)
    : new InMemoryRagWorkflowRepository();
  const ragWorkflowTools = createWorkflowToolRegistry({ rag, answers, logs, knowledgeMaps });
  const ragWorkflowRuntime = config.mastraRagWorkflowEnabled
    ? createRagWorkflowRuntime({
        config,
        repository: ragWorkflowRepository,
        dependencies: {
          sessions,
          rag,
          tools: ragWorkflowTools,
          logs,
          refreshAuthorization: async (actor) => {
            const currentUser = users ? await users.findById(actor.actorId) : undefined;
            if (users && (!currentUser || !currentUser.isActive)) {
              throw new Error('The workflow actor is no longer active.');
            }
            const accessScopes = await resolveRagAccessScopes(actor.actorId);
            if (!accessScopes.length) throw new Error('Workflow access is unavailable.');
            return {
              ...actor,
              actorRole: currentUser
                ? currentUser.role === 'admin'
                  ? 'admin'
                  : 'user'
                : actor.actorRole,
              accessScopes,
            };
          },
        },
      })
    : undefined;
  const ragWorkflows = new RagWorkflowService({
    enabled: config.mastraRagWorkflowEnabled,
    sessions,
    repository: ragWorkflowRepository,
    runtime: ragWorkflowRuntime,
    resolveAccessScopes: resolveRagAccessScopes,
    resolveIndexedSource: vectorKnowledgeBase?.resolveSource.bind(vectorKnowledgeBase),
  });
  const sourceLinks = new SourceLinkService(rag, resolveRagAccessScopes, knowledgeMaps);
  const chat = new ChatService(
    sessions,
    rag,
    answers,
    logs,
    knowledgeMaps,
    sourceLinks,
    resolveRagAccessScopes,
    answerCache,
  );
  const onboardingRepository = prisma
    ? new PrismaOnboardingRepository(prisma)
    : new FileOnboardingRepository(join(dirname(config.sessionStorePath), 'onboarding-plans.json'));
  const staticRoadmapWorker = prisma
    ? createStaticRoadmapService({ db: prisma, answers, embeddings, config })
    : undefined;
  const staticRoadmap = staticRoadmapWorker ?? new DisabledStaticRoadmapService();
  const metrics = {
    startedAt: new Date().toISOString(),
    requestsTotal: 0,
    responsesTotal: 0,
  };

  const services = {
    ask: new AskService(
      rag,
      answers,
      logs,
      resolveRagAccessScopes,
      sourceLinks,
      answerCache,
      sessions,
    ),
    auth: new AuthService(config, authSessions, users, loginAudit),
    chat,
    guide: new GuideService(sessions, knowledgeMaps, sourceLinks),
    logs: new LogQueryService(logs),
    onboarding: new OnboardingService(
      onboardingRepository,
      sessions,
      new OnboardingRoadmapAgent(answers, rag),
      resolveRagAccessScopes,
    ),
    staticRoadmap,
    ragWorkflows,
    sessions: new SessionService(sessions, sourceLinks),
    sources: sourceLinks,
    system: new SystemService(
      metrics,
      prisma
        ? new PrismaReadinessProbe(
            prisma,
            !config.authDisabled ||
              config.sessionStore === 'postgres' ||
              config.ragVectorEnabled ||
              config.ragKnowledgeMapEnabled,
          )
        : undefined,
    ),
  };

  const controllers = {
    ask: createAskController(services.ask),
    auth: createAuthController(services.auth),
    chat: createChatController(services.chat),
    guide: createGuideController(services.guide),
    logs: createLogController(services.logs),
    onboarding: createOnboardingController(services.onboarding),
    staticRoadmap: createStaticRoadmapController(
      services.staticRoadmap,
      vectorKnowledgeBase && !config.authDisabled
        ? async (ownerId) =>
            vectorKnowledgeBase.listAuthorizedResources(await resolveRagAccessScopes(ownerId))
        : undefined,
    ),
    staticRoadmapCron: createStaticRoadmapCronController({
      service: staticRoadmapWorker,
      enabled: config.staticRoadmapEnabled,
      secret: process.env.CRON_SECRET,
      bootstrapRequestId: config.staticRoadmapBootstrapRequestId,
    }),
    ragIngestion: createRagIngestionCronController(),
    ragWorkflows: createRagWorkflowController(services.ragWorkflows),
    sessions: createSessionController(services.sessions),
    sources: createSourceController(services.sources),
    system: createSystemController(services.system),
  };

  return {
    config,
    prisma,
    users,
    authSessions,
    loginAudit,
    sessionRepository: sessions,
    knowledgeMaps,
    logs,
    ragWorkflowRuntime,
    ragWorkflowRepository,
    onboardingRepository,
    staticRoadmap,
    metrics,
    services,
    controllers,
    // Next can reuse these controllers in a different route bundle. Keep their error
    // constructors with them so the HTTP boundary never has to trust an error's name.
    controllerErrors: {
      AppError,
      ZodError,
      SessionNotFoundError,
      KnowledgeMapNotFoundError,
      KnowledgeMapValidationError,
    },
  };
}

export type AppContainer = ReturnType<typeof createAppContainer>;
export type AppControllers = AppContainer['controllers'];

export function getAppContainer(): AppContainer {
  const globalContainer = globalThis as typeof globalThis & {
    __onboardingAppContainer?: AppContainer;
  };
  globalContainer.__onboardingAppContainer ??= createAppContainer();
  return globalContainer.__onboardingAppContainer;
}

export function resetAppContainerForTests(): void {
  const globalContainer = globalThis as typeof globalThis & {
    __onboardingAppContainer?: AppContainer;
  };
  if (globalContainer.__onboardingAppContainer?.ragWorkflowRuntime) {
    void globalContainer.__onboardingAppContainer.ragWorkflowRuntime.storage.close();
  }
  delete globalContainer.__onboardingAppContainer;
}
