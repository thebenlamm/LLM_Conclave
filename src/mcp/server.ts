#!/usr/bin/env node

/**
 * LLM Conclave MCP Server
 *
 * Exposes llm_conclave's multi-agent consultation capabilities as MCP tools.
 * This allows any MCP-compatible AI assistant (Claude Desktop, Cursor, VS Code, etc.)
 * to invoke consultations as part of their workflow.
 *
 * Supports two transport modes:
 * - stdio (default): One server per process, used when spawned by MCP clients
 * - SSE (--sse or MCP_SSE_PORT): Single HTTP server shared by multiple clients
 */

// Set MCP mode flag BEFORE any other imports
// This prevents interactive prompts from hanging (stdin is used for MCP protocol)
process.env.LLM_CONCLAVE_MCP = '1';

// Decide the transport discriminator BEFORE any module-level code in imported
// files can read process.env.CONCLAVE_TRANSPORT. This must be observable no
// later than module-evaluation time for any downstream code that computes
// security-boundary state from the env. Async main() sets it again later for
// symmetry, but this line is the authoritative pre-import assignment.
//
// parseExtraContextRoots() is the only current reader and it's called lazily,
// so this placement is defensive-for-the-future rather than required today.
if (!process.env.JEST_WORKER_ID) {
  const hasSseFlag = process.argv.includes('--sse') || !!process.env.MCP_SSE_PORT;
  process.env.CONCLAVE_TRANSPORT = hasSseFlag ? 'sse' : 'stdio';
}

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { timingSafeEqual } from 'crypto';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import * as http from 'http';
import express from 'express';
import ConsultOrchestrator from '../orchestration/ConsultOrchestrator.js';
import SessionManager, { computeSessionStatus, computeSubstitutionRate } from '../core/SessionManager.js';
import ContinuationHandler from '../core/ContinuationHandler.js';
import ConsultLogger from '../utils/ConsultLogger.js';
import { AnalyticsIndexer } from '../consult/analytics/AnalyticsIndexer.js';
import { normalizeAnalyticsProvider } from '../consult/analytics/providerVocab.js';
import { PersonaSystem } from '../config/PersonaSystem.js';
import { FormatterFactory } from '../consult/formatting/FormatterFactory.js';
import { OutputFormat } from '../types/consult.js';
import { DEFAULT_SELECTOR_MODEL, DEFAULT_SONNET_MODEL } from '../constants.js';
import { ContextLoader, computeAllowedRoots, isPathWithinRoots } from '../consult/context/ContextLoader.js';
import { DiscussionRunner } from './DiscussionRunner.js';
import { PreflightChecker, PreflightError } from '../providers/PreflightChecker.js';
import { PreFlightTpmError } from '../providers/tpmLimits.js';
import { StrictModelError } from '../core/AgentTurnExecutor.js';
import { StatusFileManager } from './StatusFileManager.js';
import { getConclaveHome } from '../utils/ConfigPaths.js';
import { detectJudgeCoinage } from '../consult/coinage/detectJudgeCoinage.js';
import { LEADING_ROLE_PREFIX } from '../core/personaBoundary.js';
import { deriveConfidenceCause } from '../core/ConfidenceReconciler.js';
import { isAgentContribution, contributorsOverall } from '../core/roundMembership.js';
import { classifyNonConsensus } from '../core/consensusClassifier.js';
import { exportDeliberationRecordCore, ExportValidationError } from '../consult/formatting/exportDeliberationRecordCore.js';

// ============================================================================
// Server Factory - creates a configured Server instance per connection
// ============================================================================

export function createServer(): Server {
  const server = new Server(
    {
      name: 'llm-conclave',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        logging: {},
      },
    }
  );
  registerHandlers(server);
  return server;
}

// ============================================================================
// Tool Definitions
// ============================================================================

const TOOLS: Tool[] = [
  {
    name: 'llm_conclave_consult',
    description: 'Run a structured multi-round consultation (positions, synthesis, debate, resolution). Default expert panel: Security Expert (Claude), Architect (GPT-4o), Pragmatist (Gemini). Panel is configurable via personas parameter.',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The question or problem to consult on',
        },
        context: {
          type: 'string',
          description: 'File paths (comma-separated) or project directory path. Paths must resolve within the MCP server working directory, or a root listed in CONCLAVE_ALLOWED_CONTEXT_ROOTS (honored only under stdio transport).',
        },
        personas: {
          type: 'string',
          description: 'Expert panel (comma-separated). Built-in: security, performance, architect, creative, skeptic, pragmatic, qa, devops, accessibility, documentation. Sets: @design, @backend. Example: "creative,architect,pragmatic"',
        },
        rounds: {
          type: 'number',
          description: 'Number of rounds 1-4. 1=independent opinions, 2=positions+synthesis, 3=adds cross-exam, 4=full with verdict. Default: 4.',
          default: 4,
        },
        quick: {
          type: 'boolean',
          description: 'Quick mode (2 rounds: positions + synthesis)',
          default: false,
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json', 'both'],
          description: 'Output format',
          default: 'markdown',
        },
        judge_model: {
          type: 'string',
          description: 'Model for judge/synthesis rounds (default: gpt-4o). Useful when a provider is unavailable.',
        },
        strict_models: {
          type: 'boolean',
          description: 'If true, hard-error instead of silently substituting a model when a provider fails (TPM, 429, timeout). Use for benchmarking, reproducibility, and A/B runs where model fidelity matters. Default: false (silent fallback — existing behavior).',
          default: false,
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'llm_conclave_discuss',
    description: 'Run a free-form multi-round discussion where agents debate and build on each other\'s ideas. RECOMMENDED for complex decisions needing diverse expert perspectives.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'The task or topic to discuss',
        },
        project: {
          type: 'string',
          description: 'Project context path (file or directory)',
        },
        personas: {
          type: 'string',
          description: `Select 3-5 personas relevant to your task.

BUILT-IN PERSONAS:
- security: OWASP vulnerabilities, auth, encryption (Claude)
- performance: optimization, scaling, caching (GPT-4o)
- architect: system design, patterns, trade-offs (Claude Opus)
- creative: novel approaches, brainstorming (Gemini)
- skeptic: devil's advocate, edge cases, risks (Mistral)
- pragmatic: shipping focus, MVP, technical debt (Grok)
- qa: testing strategies, edge cases (GPT-4o)
- devops: CI/CD, infrastructure, deployment (Gemini)
- accessibility: WCAG, a11y patterns (Claude)
- documentation: API docs, clarity (GPT-4o)

CUSTOM PERSONAS:
For domain-specific experts (health, legal, finance, etc.), create ~/.llm-conclave/config.json:
{
  "custom_personas": {
    "healthCoach": {
      "name": "Health Coach",
      "model": "claude-sonnet-4-6",
      "systemPrompt": "You are a certified health coach specializing in..."
    }
  },
  "persona_sets": {
    "health": ["healthCoach", "nutritionist", "psychologist"]
  }
}

Then use: personas="healthCoach,nutritionist" or personas="@health" (@ expands the set).

Example: "security,architect,pragmatic" for security-sensitive architecture.
Default if omitted: generic Primary/Validator/Reviewer agents.`,
        },
        config: {
          type: 'string',
          description: `Custom agent configuration. Can be either:
1. File path to .llm-conclave.json
2. Inline JSON string (see schema below)

REQUIRED FIELDS per agent:
- "model": The LLM model name (e.g., "claude-sonnet-4-6", "gpt-4o")
- "prompt" or "systemPrompt": The system prompt for the agent

Example inline JSON:
{"agents":{"Expert":{"model":"claude-sonnet-4-6","prompt":"You are a domain expert..."},"Reviewer":{"model":"gpt-4o","prompt":"You review and critique solutions..."}}}`,
        },
        rounds: {
          type: 'number',
          description: 'Max discussion rounds (default: 4)',
          default: 4,
        },
        min_rounds: {
          type: 'number',
          description: 'Minimum rounds of debate before consensus can end discussion early (default: 2)',
          default: 2,
        },
        dynamic: {
          type: 'boolean',
          description: 'Enable dynamic speaker selection via LLM moderator instead of round-robin (default: false)',
          default: false,
        },
        selector_model: {
          type: 'string',
          description: `Model for speaker selection when dynamic=true (default: ${DEFAULT_SELECTOR_MODEL})`,
          default: DEFAULT_SELECTOR_MODEL,
        },
        judge_model: {
          type: 'string',
          description: 'Model for the judge (evaluates consensus, writes summary). Default: gemini-2.5-flash (1M context, cheapest). Options: gemini-2.5-flash, gemini-2.5-pro, claude-sonnet-4-6, gpt-4o.',
        },
        timeout: {
          type: 'number',
          description: 'Max time in seconds. Do NOT set this parameter — discussions need time to complete. Only set if the user explicitly requests a timeout. 0 = no timeout (default: 0)',
          default: 0,
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json', 'both'],
          description: 'Output format. markdown (default): human-readable summary. json: structured JSON for programmatic consumption. both: JSON object with markdown_summary field included.',
          default: 'markdown',
        },
        judge_instructions: {
          type: 'string',
          description: "Custom instructions appended to the judge's synthesis prompt. Use to guide focus areas, output structure, or evaluation criteria. The judge still produces structured output (SUMMARY/KEY_DECISIONS/etc.) unless you override the format.",
        },
        context_optimization: {
          type: 'boolean',
          description: 'Enable context optimization: agents produce structured <reasoning>/<position> output. Other agents see only positions (50-70% token reduction). Judge sees everything. Default: false.',
          default: false,
        },
        strict_models: {
          type: 'boolean',
          description: 'If true, hard-error instead of silently substituting a model when a provider fails (TPM, 429, timeout). Use for benchmarking, reproducibility, and A/B runs where model fidelity matters. Default: false (silent fallback — existing behavior).',
          default: false,
        },
        show_turns: {
          type: 'boolean',
          description: 'If true, include the full turn-by-turn conversation history as an additive `turns` array in the JSON response. Sandbox-safe — sourced from in-memory history, no log-file re-read. Default false (opt-in).',
          default: false,
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'llm_conclave_continue',
    description: 'Continue a previous discussion session with a follow-up question or task.\n\nNote on substituted models: If the original session had model substitutions (visible in the Realized Panel of that session\'s output), those substitutions remain in effect on resume — the originally-configured model is NOT retried. Mid-session model switches would invalidate prior-round history produced by the substitute.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID to continue (default: most recent)',
        },
        task: {
          type: 'string',
          description: 'Follow-up question or task',
        },
        reset: {
          type: 'boolean',
          description: 'Start fresh with only a summary of the previous session (default: false)',
          default: false,
        },
        show_turns: {
          type: 'boolean',
          description: 'If true, include the full turn-by-turn conversation history as an additive `turns` array in the JSON response. Sandbox-safe — sourced from in-memory history, no log-file re-read. Default false (opt-in).',
          default: false,
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'llm_conclave_sessions',
    description: 'List recent discussion sessions that can be continued.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Max sessions to return (default: 10)',
          default: 10,
        },
        mode: {
          type: 'string',
          enum: ['consensus', 'orchestrated', 'iterative'],
          description: 'Filter by discussion mode',
        },
      },
    },
  },
  {
    name: 'llm_conclave_status',
    description: 'Check the status of any active Conclave discussion, or see the most recent completed session. Instant filesystem read — no LLM calls, never times out.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'llm_conclave_export_record',
    description: 'Export an existing completed Conclave session as a compliance-grade Deliberation Record — human-owned-diligence audit artifact. Read-only; no panel re-run.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description:
            'Session ID to export (e.g. session_2026-01-20T00-13-38_p3n1). ' +
            'Omit to export the most recent session. ' +
            'Must contain only letters, digits, underscores, hyphens, and colons — ' +
            'path-traversal characters are rejected.',
        },
        operator_name: {
          type: 'string',
          description: 'Name of the operator/decision-owner stamped in the Provenance field.',
        },
        panel_rationale: {
          type: 'string',
          description: 'Optional free-text rationale for the panel composition (Field 2).',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'pdf'],
          description: "Output format. 'markdown' (default) returns a UTF-8 string; 'pdf' returns a base64-encoded PDF Buffer.",
        },
        branding: {
          type: 'object',
          description: 'Per-request PDF branding. Ignored when format=markdown.',
          properties: {
            companyName: { type: 'string', description: 'Company or organization name shown in the PDF header.' },
            accentColor: { type: 'string', description: "Accent hex color for headings and rules (e.g. '#1a73e8')." },
            footerText: { type: 'string', description: 'Optional footer line (e.g. confidentiality notice).' },
          },
        },
        mitigations: {
          type: 'object',
          description:
            'Operator mitigations keyed by EXACT dissent concern text (verbatim match only). ' +
            'Matching keys render in Field 6; non-matching keys surface in the unmatched_mitigations response field.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['operator_name'],
    },
  },
];

// ============================================================================
// Tool Handlers
// ============================================================================

function registerHandlers(server: Server) {
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: TOOLS,
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    // Forward the client's progressToken so long-running tools can emit real MCP
    // progress notifications. The client's tool-call idle-timeout is reset by
    // notifications/progress — NOT by logging messages — so a silent multi-round
    // run must send progress or the client aborts it (observed on discuss).
    const progressToken = (request.params as any)._meta?.progressToken;

    try {
      switch (name) {
        case 'llm_conclave_consult':
          return await handleConsult(args as any, server, progressToken);

        case 'llm_conclave_discuss':
          return await handleDiscuss(args as any, server, progressToken);

        case 'llm_conclave_continue':
          return await handleContinue(args as any, server, progressToken);

        case 'llm_conclave_sessions':
          return await handleSessions(args as any);

        case 'llm_conclave_status':
          return await handleStatus();

        case 'llm_conclave_export_record':
          return await handleExportRecord(args as any);

        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error: any) {
      // Pre-flight TPM guard (Phase 12) — return a structured tool_error
      // listing the three user-actionable options instead of a raw stack trace.
      // No auto-substitution: the run aborts before any LLM call.
      if (error instanceof PreFlightTpmError) {
        const lines = [
          '# Pre-Flight TPM Check Failed',
          '',
          'One or more agents would exceed their provider TPM (tokens-per-minute) limit on round 1:',
          '',
          ...error.violations.map(v =>
            `- **${v.agentName}** (${v.model}, ${v.provider}): ~${v.estimatedInputTokens} tokens > ${v.tpmLimit} TPM limit`
          ),
          '',
          '## Options',
          '1. **Trim prompt** — shorten the task or project context for the offending agent(s)',
          '2. **Switch model** — use a model with a higher TPM ceiling (e.g. Claude or Gemini)',
          '3. **Accept substitution** — rerun without `strict_models` to allow silent fallback (not recommended for transparency)',
        ];
        return {
          content: [
            {
              type: 'text',
              text: lines.join('\n'),
            },
          ],
          isError: true,
        };
      }

      // Phase 12-04: strict_models substitution gate — return a structured
      // tool_error explaining which agent failed and what substitution was blocked,
      // so callers benchmarking or reproducing model behavior get an actionable
      // failure instead of a silent fallback they can't see.
      if (error instanceof StrictModelError) {
        const lines = [
          '# Strict Models: Substitution Blocked',
          '',
          `Agent **${error.agentName}** (${error.originalModel}) failed and substitution to **${error.attemptedFallback}** was blocked because \`strict_models: true\`.`,
          '',
          `**Reason:** ${error.reason}`,
          '',
          '## Options',
          '1. Set `strict_models: false` (or omit) to accept substitution',
          '2. Use a different model for this agent',
          '3. Address the underlying provider issue (TPM limit, rate limit, auth)',
        ];
        return {
          content: [
            {
              type: 'text',
              text: lines.join('\n'),
            },
          ],
          isError: true,
        };
      }

      // Pre-flight credential/model validation (Phase: preflight) — the error
      // message already carries the formatted ✅/❌ table. Return it as a clean
      // tool_error instead of falling through to the generic stack-trace handler,
      // matching the structured handling on the REST path.
      if (error instanceof PreflightError) {
        return {
          content: [
            {
              type: 'text',
              text: error.message,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: `Error: ${error.message}\n\n${error.stack || ''}`,
          },
        ],
        isError: true,
      };
    }
  });
}

// ============================================================================
// Handler Implementations
// ============================================================================

async function handleConsult(args: {
  question: string;
  context?: string;
  personas?: string;
  rounds?: number;
  quick?: boolean;
  format?: string;
  judge_model?: string;
  strict_models?: boolean;
}, server: Server, progressToken?: string | number) {
  const { question, context: contextPath, personas, rounds, quick = false, format = 'markdown', judge_model, strict_models } = args;
  const maxRounds = rounds ? Math.min(4, Math.max(1, rounds)) : (quick ? 2 : 4);

  // Progress heartbeat covers context loading AND consultation execution.
  // Starts before loadContextFromPath to prevent idle gaps on large contexts.
  let roundEstimate = 0;
  let phase = 'loading context';
  let heartbeatCount = 0;
  const progressHeartbeat = setInterval(() => {
    if (phase === 'consulting') {
      roundEstimate = Math.min(roundEstimate + 1, maxRounds);
    }
    server.sendLoggingMessage({
      level: 'info',
      logger: 'llm-conclave',
      data: phase === 'loading context'
        ? 'Loading context...'
        : `Consultation in progress — round ~${roundEstimate}/${maxRounds}...`
    }).catch(() => {});
    // Real MCP progress notification — this is what resets the client idle-timeout
    // (the logging message above does not). Only when the client sent a progressToken.
    if (progressToken !== undefined) {
      server.notification({
        method: 'notifications/progress',
        params: { progressToken, progress: ++heartbeatCount },
      }).catch(() => {});
    }
  }, 30_000);

  let result: any;
  try {
    // Load context if provided
    let context = '';
    let projectPath: string | undefined;
    if (contextPath) {
      context = await loadContextFromPath(contextPath);
      // When the context is a single project directory, also pass it as
      // projectPath so the orchestrator runs brownfield detection (project_type
      // / framework_detected / tech_stack). Without this the detector never
      // fires and those analytics columns are written NULL on every row.
      projectPath = await resolveProjectPath(contextPath);
    }
    phase = 'consulting';

    // Resolve persona panel if provided
    let agents: import('../types').Agent[] | undefined;
    if (personas) {
      agents = PersonaSystem.resolveConsultPanelFromOptions({
        withPersonas: personas,
        question,
      });
    }

    // Pre-flight: validate credentials + model names before spending any tokens.
    // Uses the resolved custom panel when provided, otherwise the hardcoded defaults.
    const CONSULT_DEFAULT_MODELS = [DEFAULT_SONNET_MODEL, 'gpt-4o', 'gemini-2.5-pro'];
    const consultAgentSpecs = agents
      ? agents.map(a => ({ name: a.name, model: a.model }))
      : CONSULT_DEFAULT_MODELS.map(m => ({ name: m, model: m }));
    consultAgentSpecs.push({ name: 'Judge', model: judge_model || 'gpt-4o' });
    await PreflightChecker.check(consultAgentSpecs);

    // Initialize orchestrator
    const orchestrator = new ConsultOrchestrator({
      maxRounds,
      verbose: false,
      agents,
      ...(judge_model && { judgeModel: judge_model }),
      ...(projectPath && { projectPath }),
      strictModels: strict_models === true,
    });

    // Execute consultation (this is asynchronous and may take time)
    result = await orchestrator.consult(question, context);
  } finally {
    clearInterval(progressHeartbeat);
  }

  // Log for analytics
  const logger = new ConsultLogger();
  const logPaths = await logger.log(result);

  // Format output
  const output = FormatterFactory.format(result, format as OutputFormat);

  return {
    content: [
      {
        type: 'text',
        text: output,
      },
    ],
  };
}

/**
 * Map a discuss/continue DiscussionResult into the analytics DB. Discuss runs
 * were never recorded — only the consult path indexed (field feedback). Best
 * effort: analytics is a side-channel, so a failure here must never break the
 * discuss response.
 */

export function indexDiscussionAnalytics(
  result: any,
  sessionId: string,
  durationMs: number,
  mode: 'discuss' | 'continue',
  indexer?: AnalyticsIndexer
): void {
  try {
    if (!sessionId) return;
    const CONFIDENCE_NUMERIC: Record<string, number> = { LOW: 0.33, MEDIUM: 0.66, HIGH: 1.0 };
    const agents = result?.agents_config
      ? Object.entries(result.agents_config).map(([name, cfg]: [string, any]) => ({
          name,
          model: cfg?.model ?? 'unknown',
          provider: normalizeAnalyticsProvider(cfg?.model ?? ''),
        }))
      : [];
    const state = result?.degraded ? 'degraded' : result?.timedOut ? 'timeout' : 'complete';
    const totalTokens =
      (result?.cost?.totalTokens?.input ?? 0) + (result?.cost?.totalTokens?.output ?? 0);
    // Mirror the UI confidence fallback (finalConfidence then the legacy
    // confidence band); record null — not a misleading 0 — when truly unknown so
    // AVG(confidence) queries ignore it rather than being dragged to the floor.
    const confidence = CONFIDENCE_NUMERIC[result?.finalConfidence || result?.confidence] ?? null;

    // Default to a real indexer (writes ~/.llm-conclave/consult-analytics.db);
    // tests inject a fake to assert the mapping without touching disk.
    (indexer ?? new AnalyticsIndexer()).indexDiscussion({
      id: sessionId,
      question: result?.task ?? '',
      mode,
      recommendation: result?.solution ?? null,
      confidence,
      totalCost: result?.cost?.totalCost ?? 0,
      totalTokens,
      durationMs,
      timestamp: new Date().toISOString(),
      state,
      hasDissent: Array.isArray(result?.dissent) && result.dissent.length > 0,
      agents,
    });
  } catch (err: any) {
    console.error('[analytics] discuss indexing failed (non-fatal):', err?.message);
  }
}

async function handleDiscuss(args: {
  task: string;
  project?: string;
  personas?: string;
  config?: string;
  rounds?: number;
  min_rounds?: number;
  dynamic?: boolean;
  selector_model?: string;
  judge_model?: string;
  timeout?: number;
  format?: string;
  judge_instructions?: string;
  context_optimization?: boolean;
  strict_models?: boolean;
  show_turns?: boolean;
}, server: Server, progressToken?: string | number) {
  const format = args.format ?? 'markdown';

  // Build progress callback that forwards events to MCP logging
  let progressCount = 0;
  const onProgress = (event: { type: string; message: string }) => {
    const level = event.type === 'error' ? 'warning' : 'info';
    server.sendLoggingMessage({
      level,
      logger: 'llm-conclave',
      data: event.message,
    }).catch((err: any) => { console.error('[MCP] Log send failed:', err?.message); });
    // Real MCP progress notification — resets the client idle-timeout during long
    // silent rounds (the logging message above does not). Only when the client
    // sent a progressToken; the DiscussionRunner heartbeat drives this every 30s.
    if (progressToken !== undefined) {
      server.notification({
        method: 'notifications/progress',
        params: { progressToken, progress: ++progressCount, message: event.message },
      }).catch(() => {});
    }
  };

  const runner = new DiscussionRunner();
  const startedAt = Date.now();
  const { result, sessionId, logFilePath, timedOut, effectiveTimeout } = await runner.run({
    task: args.task,
    config: args.config,
    projectPath: args.project,
    personas: args.personas,
    rounds: args.rounds ?? 4,
    minRounds: args.min_rounds ?? 2,
    dynamic: args.dynamic ?? false,
    selectorModel: args.selector_model ?? DEFAULT_SELECTOR_MODEL,
    judgeModel: args.judge_model,
    judgeInstructions: args.judge_instructions,
    timeout: args.timeout ?? 0,
    contextOptimization: args.context_optimization ?? false,
    strictModels: args.strict_models === true,
    onProgress,
    validateProjectPath: (p) => validatePath(p, process.cwd()),
  });

  // Record discuss-mode analytics (previously only consult runs were indexed).
  indexDiscussionAnalytics(result, sessionId, Date.now() - startedAt, 'discuss');

  // Format output based on requested format (handler-specific formatting, not orchestration)
  let outputText: string;

  if (format === 'json' || format === 'both') {
    const jsonResult = formatDiscussionResultJson(result, logFilePath, sessionId, { showTurns: args.show_turns === true });

    if (format === 'both') {
      // Include markdown summary as a field inside the JSON
      let markdown = '';
      if (result.degraded) {
        markdown += `**Discussion aborted:** ${result.degradedReason}\n\n`;
      }
      if (timedOut) {
        markdown += `**Discussion timed out after ${effectiveTimeout}s** (${result.rounds} rounds completed)\n\n`;
      }
      markdown += formatDiscussionResult(result, logFilePath, sessionId, { includeTranscript: timedOut });
      outputText = JSON.stringify({ ...jsonResult, markdown_summary: markdown }, null, 2);
    } else {
      outputText = JSON.stringify(jsonResult, null, 2);
    }
  } else {
    // Default: markdown
    let summary = '';
    if (result.degraded) {
      summary += `**❌ Discussion aborted:** ${result.degradedReason}\nCheck MCP server logs at ~/.llm-conclave/mcp-server.log\n\n`;
    }
    if (timedOut) {
      summary += `**⏱️ Discussion timed out after ${effectiveTimeout}s** (${result.rounds} rounds completed)\n\n`;
    }
    summary += formatDiscussionResult(result, logFilePath, sessionId, { includeTranscript: timedOut });
    outputText = summary;
  }

  return {
    content: [
      {
        type: 'text',
        text: outputText,
      },
    ],
  };
}

/**
 * Handle session continuation
 */
async function handleContinue(args: {
  session_id?: string;
  task: string;
  reset?: boolean;
  show_turns?: boolean;
}, server: Server, progressToken?: string | number) {
  const { session_id, task, reset = false } = args;
  const sessionManager = new SessionManager();
  const continuationHandler = new ContinuationHandler();

  // Session loading (continuation-specific pre-processing)
  let session;
  if (session_id) {
    session = await sessionManager.loadSession(session_id);
    if (!session) {
      throw new Error(`Session '${session_id}' not found. Use llm_conclave_sessions to list available sessions.`);
    }
  } else {
    session = await sessionManager.getMostRecentSession();
    if (!session) {
      throw new Error('No sessions found. Run a discussion first using llm_conclave_discuss.');
    }
  }

  // Validation (continuation-specific pre-processing)
  const validation = continuationHandler.validateResumable(session);
  if (!validation.isValid) {
    throw new Error(`Cannot resume session: ${validation.warnings.join(', ')}`);
  }

  // Prepare continuation context (continuation-specific pre-processing)
  const prepared = continuationHandler.prepareForContinuation(session, task, {
    resetDiscussion: reset,
    includeFullHistory: !reset,
  });

  // Helper to fix legacy sessions that stored provider class name instead of model
  const fixLegacyModel = (model: string | undefined, fallback: string): string => {
    if (!model) return fallback;
    // Detect corrupted data: class names like "OpenAIProvider", "ClaudeProvider"
    if (model.endsWith('Provider')) return fallback;
    return model;
  };

  // Rebuild config from session (continuation-specific: bypasses ConfigCascade)
  const resolvedConfig: any = {
    max_rounds: session.maxRounds || 4,
    min_rounds: session.minRounds ?? 0, // Legacy sessions didn't persist minRounds; preserve their original behavior
    agents: {},
    judge: {
      model: fixLegacyModel(session.judge?.model, 'gpt-4o'),
      prompt: session.judge?.systemPrompt || 'You are a judge evaluating agent responses.',
    },
  };

  // Reconstruct agents from session
  for (const agent of session.agents) {
    resolvedConfig.agents[agent.name] = {
      model: fixLegacyModel(agent.model, 'gpt-4o'),
      prompt: agent.systemPrompt,
    };
  }

  // Build progress callback that forwards events to MCP logging
  let progressCount = 0;
  const onProgress = (event: { type: string; message: string }) => {
    const level = event.type === 'error' ? 'warning' : 'info';
    server.sendLoggingMessage({
      level,
      logger: 'llm-conclave',
      data: event.message,
    }).catch((err: any) => { console.error('[MCP] Log send failed:', err?.message); });
    // Real MCP progress notification — resets the client idle-timeout during long
    // silent rounds (the logging message above does not). Only when the client
    // sent a progressToken; the DiscussionRunner heartbeat drives this every 30s.
    if (progressToken !== undefined) {
      server.notification({
        method: 'notifications/progress',
        params: { progressToken, progress: ++progressCount, message: event.message },
      }).catch(() => {});
    }
  };

  // Delegate execution to DiscussionRunner with pre-resolved config and prior history
  const runner = new DiscussionRunner();
  const startedAt = Date.now();
  const { result, sessionId: newSessionId, logFilePath } = await runner.run({
    task: prepared.newTask,
    resolvedConfig,
    rounds: resolvedConfig.max_rounds,
    minRounds: resolvedConfig.min_rounds,
    onProgress,
    // Drop the last 2 entries (continuation marker + continuation user prompt) from
    // mergedHistory — the prompt will be re-injected via task: prepared.newTask (INTEG-04)
    priorHistory: prepared.mergedHistory.slice(0, -2).map((msg: any) => ({
      role: msg.role,
      content: msg.content,
      speaker: msg.speaker || (msg.role === 'user' ? 'System' : 'Assistant'),
    })),
    parentSessionId: session.id,
    // Phase 12-04: re-apply persisted substitutions on resume so the substitute
    // model continues to play the agent — the original is NOT retried.
    restoredSubstitutions: (session as any).agentSubstitutions || undefined,
    // Agents were already validated in the original session; skip re-pinging
    // provider APIs on continuation to avoid false aborts on transient 429s.
    skipPreflight: true,
  });

  // Record continuation analytics under a distinct mode (continuations are
  // discuss-family runs that were also never indexed).
  indexDiscussionAnalytics(result, newSessionId, Date.now() - startedAt, 'continue');

  // REPLAY-01/02 (Phase 21): opt-in JSON emission branch. When show_turns is
  // true the caller wants a sandbox-safe structured payload including the full
  // turns[] history. Otherwise preserve the existing markdown continuation format
  // verbatim (byte-stable for every pre-Phase-21 caller).
  let outputText: string;
  if (args.show_turns === true) {
    const jsonResult = formatDiscussionResultJson(result, logFilePath, newSessionId, { showTurns: true });
    outputText = JSON.stringify(jsonResult, null, 2);
  } else {
    // Format response (continuation-specific format)
    let output = `# Continuation of Session ${session.id}\n\n`;
    output += `**Original Task:** ${session.task}\n\n`;
    output += `**Follow-up:** ${task}\n\n`;
    output += formatDiscussionResult(result, logFilePath, newSessionId);
    outputText = output;
  }

  return {
    content: [
      {
        type: 'text',
        text: outputText,
      },
    ],
  };
}

/**
 * Handle listing sessions
 */
async function handleSessions(args: {
  limit?: number;
  mode?: 'consensus' | 'orchestrated' | 'iterative';
}) {
  const { limit = 10, mode } = args;
  const sessionManager = new SessionManager();

  const sessions = await sessionManager.listSessions({ limit, mode });

  if (sessions.length === 0) {
    return {
      content: [
        {
          type: 'text',
          text: 'No sessions found. Run a discussion first using llm_conclave_discuss.',
        },
      ],
    };
  }

  let output = `# Recent Sessions (${sessions.length})\n\n`;
  output += `Use \`llm_conclave_continue\` with a session ID to continue a discussion.\n\n`;
  // REPLAY-03 (Phase 21): substitution-rate tool-health metric across listed sessions.
  const rate = computeSubstitutionRate(sessions);
  output += `**Substitution rate:** ${rate.withSubstitution}/${rate.total} (${rate.ratePct}%) across listed sessions\n\n`;

  for (const session of sessions) {
    const date = new Date(session.timestamp).toLocaleString();
    const taskPreview = session.task.length > 80 ? session.task.substring(0, 80) + '...' : session.task;
    const parent = session.parentSessionId ? ' *(continuation)*' : '';
    output += `### ${session.id}${parent}\n`;
    output += `- **Date:** ${date}\n`;
    output += `- **Mode:** ${session.mode}\n`;
    output += `- **Task:** ${taskPreview}\n`;
    output += `- **Consensus:** ${session.consensusReached ? 'Yes' : session.consensusReached === false ? 'No' : 'N/A'}\n`;
    output += `- **Status:** ${session.status}\n`; // AUDIT-05 (Phase 20): surface clean vs degraded completion
    output += `- **Rounds:** ${session.roundCount} | **Cost:** $${session.cost.toFixed(4)}\n\n`;
  }

  return {
    content: [
      {
        type: 'text',
        text: output,
      },
    ],
  };
}

/**
 * Handle llm_conclave_status — instant filesystem read, never times out, never errors.
 * Returns active discussion status if running, or most recent completed session summary.
 */
async function handleStatus() {
  // 1. Check for active discussion via status file
  const statusFileManager = new StatusFileManager();
  const active = statusFileManager.readStatus();

  // AUDIT-04: resolve the data root once for every branch so callers can
  // confirm where logs/sessions/status actually live.
  const conclaveHome = getConclaveHome();

  if (active) {
    const elapsed = active.elapsedMs;
    const minutes = Math.floor(elapsed / 60000);
    const seconds = Math.floor((elapsed % 60000) / 1000);
    const elapsedStr = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;

    let output = `# Active Discussion\n\n`;
    output += `**Task:** ${active.task}\n`;
    output += `**Round:** ${active.currentRound}/${active.maxRounds}\n`;
    output += `**Elapsed:** ${elapsedStr}\n`;
    output += `**Agents:** ${active.agents.join(', ')}\n`;
    if (active.currentAgent) {
      output += `**Currently responding:** ${active.currentAgent}\n`;
    }
    output += `**Conclave home:** \`${conclaveHome}\`\n`;
    output += `\n*Updated: ${active.updatedAt}*\n`;

    // Stale detection: if updatedAt is >2 minutes old, warn caller (per D-03)
    const updatedAge = Date.now() - new Date(active.updatedAt).getTime();
    if (updatedAge > 120_000) {
      output += `\n> **Warning:** Status file is ${Math.floor(updatedAge / 60000)}m old. The discussion process may have crashed.\n`;
    }

    return {
      content: [{ type: 'text', text: output }],
    };
  }

  // 2. No active discussion — show most recent completed session
  try {
    const sessionManager = new SessionManager();
    // REPLAY-03 (Phase 21): widen the slice to the recent 50 so the
    // substitution-rate telemetry has a meaningful window. sessions[0] is
    // still the last-completed entry (the list orders newest-first).
    const sessions = await sessionManager.listSessions({ limit: 50 });

    if (sessions.length > 0) {
      const session = sessions[0];
      const rate = computeSubstitutionRate(sessions);
      const date = new Date(session.timestamp).toLocaleString();
      const taskPreview = session.task.length > 100
        ? session.task.substring(0, 100) + '...'
        : session.task;

      let output = `# No Active Discussion\n\n`;
      output += `**Last completed:**\n`;
      output += `- **Task:** ${taskPreview}\n`;
      output += `- **Completed:** ${date}\n`;
      output += `- **Consensus:** ${session.consensusReached ? 'Yes' : session.consensusReached === false ? 'No' : 'N/A'}\n`;
      output += `- **Status:** ${session.status}\n`; // AUDIT-05 (Phase 20): surface clean vs degraded completion
      // REPLAY-03 (Phase 21): substitution-rate across recent sessions between Status and Rounds.
      output += `- **Substitution rate:** ${rate.withSubstitution}/${rate.total} (${rate.ratePct}%) across recent ${rate.total} sessions\n`;
      output += `- **Rounds:** ${session.roundCount} | **Cost:** $${session.cost.toFixed(4)}\n`;
      output += `- **Conclave home:** \`${conclaveHome}\`\n`;

      return {
        content: [{ type: 'text', text: output }],
      };
    }
  } catch {
    // Fall through to no-session response per D-09 — never error
  }

  // 3. No active discussion, no completed sessions
  return {
    content: [{
      type: 'text',
      text: `# No Active Discussion\n\nNo discussions running and no completed sessions found. Start one with \`llm_conclave_discuss\`.\n\n**Conclave home:** \`${conclaveHome}\`\n`,
    }],
  };
}

/**
 * Handle llm_conclave_export_record — renders a stored session as a Deliberation Record.
 * Delegates to the shared core (D-07): read-only, no LLM calls, no panel re-run.
 * Session-id resolution, mitigations threading, concern_key reconciliation, and
 * all input guards are centralized in exportDeliberationRecordCore.
 */
async function handleExportRecord(args: {
  session_id?: string;
  operator_name: string;
  panel_rationale?: string;
  format?: string;
  branding?: { companyName?: string; accentColor?: string; footerText?: string };
  mitigations?: Record<string, string>;
}) {
  const { session_id, operator_name, panel_rationale, format, branding, mitigations } = args;

  let result;
  try {
    result = await exportDeliberationRecordCore({
      sessionId: session_id,
      operatorName: operator_name,
      panelRationale: panel_rationale,
      format: format as 'markdown' | 'pdf' | undefined,
      branding,
      mitigations,
    });
  } catch (err) {
    // WR-01: distinguish validation errors from unexpected failures.
    // ExportValidationError messages are safe, user-actionable guidance
    // (e.g. "No sessions found...") and are intentionally surfaced as graceful
    // text without isError (matches the documented/tested consult-tool pattern).
    // Any OTHER error (e.g. an FS permission error that may embed
    // ~/.llm-conclave paths) must NOT echo err.message — that would leak
    // internal detail to MCP clients reachable over SSE, an asymmetry with the
    // hardened HTTP route. Log server-side, return a generic message, and flag
    // isError so a genuine failure cannot masquerade as a valid record.
    if (err instanceof ExportValidationError) {
      return {
        content: [{ type: 'text', text: `Export error: ${err.message}` }],
      };
    }
    console.error('[MCP] export_record failed:', err);
    return {
      content: [{ type: 'text', text: 'Export error: internal error' }],
      isError: true,
    };
  }

  if (result.format === 'pdf') {
    const base64 = (result.content as Buffer).toString('base64');
    const concernSummary =
      result.concernKeys.length > 0
        ? `Concern keys: ${result.concernKeys.join('; ')}`
        : 'No attributed dissents (concern_keys: []).';
    const unmatchedNote =
      result.unmatchedMitigations.length > 0
        ? ` Unmatched mitigation keys: ${result.unmatchedMitigations.join(', ')}.`
        : '';
    return {
      content: [{
        type: 'text',
        text:
          `Deliberation Record exported as PDF (${(result.content as Buffer).length} bytes, base64).\n` +
          `${concernSummary}${unmatchedNote}\n\n` +
          base64,
      }],
    };
  }

  // markdown (default)
  const text = result.content as string;
  return {
    content: [{ type: 'text', text }],
  };
}

// ============================================================================
// Helper Functions
// ============================================================================

export function validatePath(filePath: string, baseDir: string): string {
  if (filePath.includes('\0')) {
    throw new Error(`Invalid path (null byte detected): ${filePath}`);
  }
  const absolutePath = path.resolve(baseDir, filePath);

  // computeAllowedRoots centralizes the HOME fallback for SSE-under-launchd
  // (cwd='/') and the stdio-only extension via CONCLAVE_ALLOWED_CONTEXT_ROOTS.
  // Under SSE/REST the extra-roots list is empty — fail-closed.
  const allowedRoots = computeAllowedRoots(baseDir);

  if (!isPathWithinRoots(absolutePath, allowedRoots)) {
    // Include the rootlist in stdio (helpful for local debugging) but keep
    // the SSE/REST variant terse so the HTTP error response doesn't echo
    // server filesystem layout.
    const suffix = process.env.CONCLAVE_TRANSPORT === 'stdio'
      ? ` (allowed: ${allowedRoots.join(', ')})`
      : '';
    throw new Error(`Path escapes allowed directory${suffix}: ${filePath}`);
  }
  return absolutePath;
}

export async function loadContextFromPath(contextPath: string): Promise<string> {
  const loader = new ContextLoader();

  if (contextPath.includes(',')) {
    const files = contextPath.split(',').map(f => f.trim());
    const loaded = await loader.loadFileContext(files);
    return loaded.formattedContent;
  }

  const baseDir = process.cwd();
  const absolutePath = validatePath(contextPath, baseDir);
  const stats = await fsPromises.lstat(absolutePath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Symlinks are not allowed: ${absolutePath}`);
  }

  if (stats.isDirectory()) {
    const loaded = await loader.loadProjectContext(absolutePath);
    return loaded.formattedContent;
  }

  const loaded = await loader.loadFileContext([contextPath]);
  return loaded.formattedContent;
}

/**
 * Resolve a context path to a validated project directory, or undefined.
 *
 * Returns the sandboxed absolute path ONLY when `contextPath` is a single
 * directory — the shape brownfield detection (TechStackAnalyzer / FrameworkDetector)
 * can read a package.json from. Comma-separated file lists and individual files
 * return undefined. Reuses the same `validatePath` sandbox as loadContextFromPath
 * so projectPath can never escape the server's working directory; symlinks (which
 * loadContextFromPath rejects outright) also return undefined here defensively.
 */
export async function resolveProjectPath(contextPath: string): Promise<string | undefined> {
  if (contextPath.includes(',')) {
    return undefined;
  }
  const baseDir = process.cwd();
  const absolutePath = validatePath(contextPath, baseDir);
  const stats = await fsPromises.lstat(absolutePath);
  if (stats.isSymbolicLink()) {
    return undefined;
  }
  return stats.isDirectory() ? absolutePath : undefined;
}

/**
 * Render conversation history as markdown transcript grouped by round.
 * Used by formatDiscussionResult for MCP response on timeout.
 */
function renderTranscriptMarkdown(conversationHistory: any[]): string {
  let output = '';
  let currentRound = 0;
  let emittedFirstRound = false;

  for (const msg of conversationHistory) {
    const speaker = msg.speaker || 'Unknown';
    if (speaker === 'System') continue;
    if (msg.error) continue;

    // Emit Round 1 header before the first agent response
    if (!emittedFirstRound && speaker !== 'Judge') {
      currentRound = 1;
      output += `### Round ${currentRound}\n\n`;
      emittedFirstRound = true;
    }

    // Use Judge guidance entries as round boundary markers for subsequent rounds
    if (speaker === 'Judge') {
      currentRound++;
      output += `### Round ${currentRound}\n\n`;
      output += `> **Judge:** ${msg.content}\n\n`;
      continue;
    }

    const labelNote = msg.personaLabelStripped
      ? `> note: response opened with ${msg.personaLabelStripped}'s label, which was removed\n\n`
      : '';
    output += `**${speaker}** _(${msg.model || 'unknown'})_:\n\n${labelNote}${msg.content}\n\n---\n\n`;
  }

  return output;
}

/**
 * Render the Realized Panel block listing actual models per agent.
 * Surfaces silent fallback by marking substituted agents with their original model and reason.
 * Always rendered (transparency by default) — shows "(all models as configured)" when none substituted.
 * Phase 12-03.
 */
function renderRealizedPanel(
  agentsConfig: Record<string, { model: string }> | undefined,
  substitutions: Record<string, { original: string; fallback: string; reason: string }> | undefined
): string {
  if (!agentsConfig || Object.keys(agentsConfig).length === 0) return '';
  const lines: string[] = ['## Realized Panel', ''];
  const subs = substitutions || {};
  const hadAnySub = Object.keys(subs).length > 0;
  for (const [name, cfg] of Object.entries(agentsConfig)) {
    const sub = subs[name];
    if (sub) {
      lines.push(`- ${name}: ${sub.fallback} [substituted from ${sub.original} — ${sub.reason}]`);
    } else {
      lines.push(`- ${name}: ${cfg.model}`);
    }
  }
  if (!hadAnySub) {
    lines.push('');
    lines.push('_(all models as configured)_');
  }
  lines.push('');
  return lines.join('\n') + '\n';
}

/**
 * Render the Run Integrity block — compression + participation transparency (Phase 13.1-06).
 * Always rendered for transparency by default. In discuss mode, also renders a
 * `### Participation` subsection. Consult mode suppresses Participation per D-17.
 * Compression-active format is locked to a single D-03 line with summarizer substitution inline.
 */
function renderRunIntegrity(
  runIntegrity: any | undefined,
  opts: { includeParticipation: boolean }
): string {
  const lines: string[] = ['## Run Integrity', ''];
  const comp = runIntegrity?.compression;
  if (!comp || comp.active !== true) {
    lines.push('- History compression: not triggered');
  } else {
    const parts = [
      `active from round ${comp.activatedAtRound}`,
      `tail=${comp.tailSize}`,
      `${comp.summaryRegenerations} summary updates`,
    ];
    if (comp.summarizerFallback) {
      parts.push(
        `summarizer=${comp.summarizerFallback.substitute} [substituted from ${comp.summarizerFallback.original} — ${comp.summarizerFallback.reason}]`
      );
    }
    lines.push(`- History compression: ${parts.join(', ')}`);
  }
  lines.push('');
  if (opts.includeParticipation && Array.isArray(runIntegrity?.participation)) {
    lines.push('### Participation', '');
    for (const p of runIntegrity.participation) {
      if (p.status === 'spoken') {
        lines.push(`- ${p.agent}: spoken (${p.turns} turns)`);
      } else if (p.status === 'absent-capped') {
        const r = p.rounds?.[0] ?? '?';
        const ratio = typeof p.ratioAtExclusion === 'number' ? p.ratioAtExclusion.toFixed(2) : '?';
        lines.push(`- ${p.agent}: absent-capped (round ${r}, ratio ${ratio} > cap)`);
      } else if (p.status === 'absent-silent') {
        lines.push(`- ${p.agent}: absent-silent (never selected)`);
      } else if (p.status === 'absent-failed') {
        lines.push(`- ${p.agent}: absent-failed (all turns failed)`);
      }
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

/**
 * Format a brief summary for MCP response (keeps context small)
 */
export function truncateAtSentence(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const segment = text.substring(0, maxLen);
  // Find last sentence-ending boundary (period/!/? followed by space or end).
  // Use boundary (not boundary+1) as slice end so the punctuation char itself
  // is excluded — avoids producing '....' when the segment ends with a period.
  const sentenceEnd = segment.search(/[.!?](?:\s|$)(?=[^.!?]*$)/);
  const lineEnd = segment.lastIndexOf('\n');
  const boundary = Math.max(sentenceEnd, lineEnd);
  // Strip trailing punctuation before appending ellipsis so existing sentence-ending
  // punctuation (e.g. "Wait...") doesn't combine with '...' to produce 5+ dots.
  return boundary > maxLen * 0.5
    ? text.substring(0, boundary).trimEnd().replace(/[.!?]+$/, '') + '...'
    : segment + '...';
}

export function stripOwnNamePrefix(content: string, agentName: string): string {
  const match = content.match(LEADING_ROLE_PREFIX);
  if (!match) return content;
  if (match[1].trim().toLowerCase() === agentName.toLowerCase()) {
    const stripped = content.replace(LEADING_ROLE_PREFIX, '').trim();
    // When the prefix ends with whitespace (e.g. "**Name: body**"), the opening bold's
    // paired closer is the FIRST ** in the remaining content. Remove only that first
    // occurrence — not any trailing ** that may belong to inline bold elsewhere (e.g.
    // "body** and **important**" → "body and **important**", not "body** and **important").
    if (!match[0].endsWith('**')) {
      return stripped.replace(/\*\*/, '').trim();
    }
    return stripped;
  }
  return content;
}

export function formatDiscussionResult(result: any, logFilePath: string, sessionId?: string, options?: { includeTranscript?: boolean }): string {
  const {
    task,
    conversationHistory,
    solution,
    consensusReached,
    rounds,
    maxRounds,
    failedAgents = [],
    agentSubstitutions = {},
    keyDecisions = [],
    actionItems = [],
    dissent = [],
    constraintsDetected = [],
    provenance = [],
  } = result;

  // Phase 13 Plan 04 — single source of truth for confidence. Header, body, and
  // the JSON output all read `result.finalConfidence`. The old legacy
  // `result.confidence` field is a fallback only for callers that haven't been
  // migrated yet — do NOT add new reads of it.
  const finalConfidence: string = result.finalConfidence || result.confidence || 'MEDIUM';
  const confidenceReasoning: string | undefined = result.confidenceReasoning;

  // D-19 header reason tag — a terse "why" clause appended to the Confidence
  // field whenever a machinery rule downgraded confidence (participation, abort,
  // partial rounds), so the cause is visible inline without reading the full
  // reasoning line below. deriveConfidenceCause returns '' for clean runs and for
  // any unrecognised reasoning, leaving the header bare.
  const confidenceCause: string = deriveConfidenceCause(
    confidenceReasoning,
    result.runIntegrity?.participation
  );
  const integrityTag = confidenceCause ? ` (${confidenceCause})` : '';

  // Run integrity status — process-level signal, separate from epistemic confidence.
  const runIntegrityStatus: string = result.runIntegrity?.status ?? 'OK';
  const runIntegrityStatusReasoning: string | undefined = result.runIntegrity?.statusReasoning;

  let output = `# Discussion Summary\n\n`;
  // Realized Panel — surfaces actual models per agent, marking any substitutions (Phase 12-03)
  output += renderRealizedPanel(result.agents_config, agentSubstitutions);
  // Run Integrity — compression + participation transparency (Phase 13.1-06, D-18 order)
  output += renderRunIntegrity(result.runIntegrity, { includeParticipation: true });
  output += `**Task:** ${task}\n\n`;

  // Report degradation with per-agent error details (not just names)
  const failedDetails = result.failedAgentDetails || {};
  if (failedAgents.length > 0) {
    output += `**⚠️ Agent Errors:**\n`;
    for (const agent of failedAgents) {
      const detail = failedDetails[agent];
      if (detail) {
        output += `- ${agent} (${detail.model}): ${detail.error}\n`;
      } else {
        output += `- ${agent}: Unknown error\n`;
      }
    }
    output += `\n`;
  }

  const subEntries = Object.entries(agentSubstitutions);
  if (subEntries.length > 0) {
    output += `**🔄 Model Substitutions:**\n`;
    for (const [agent, sub] of subEntries) {
      const s = sub as any;
      output += `- ${agent}: \`${s.original}\` → \`${s.fallback}\` (${s.reason})\n`;
    }
    output += `\n💡 **Action:** Check provider credits/quotas for the original models.\n\n`;
  }

  // Clearer rounds display showing actual/max
  const roundsDisplay = consensusReached
    ? `${rounds}/${maxRounds || rounds} (consensus reached early)`
    : `${rounds}/${maxRounds || rounds}`;
  // Only append the Run Integrity segment when it is NOT OK. Appending it
  // unconditionally changed the header on every run and broke programmatic
  // consumers that anchor on `**Confidence:** X` at end-of-line or split the
  // header on `|`. The full integrity detail is already rendered above via
  // renderRunIntegrity; the non-OK segment here is an inline flag.
  const integritySegment = runIntegrityStatus !== 'OK' ? ` | **Run Integrity:** ${runIntegrityStatus}` : '';
  output += `**Rounds:** ${roundsDisplay} | **Consensus:** ${consensusReached ? 'Yes' : 'No'} | **Confidence:** ${finalConfidence}${integrityTag}${integritySegment}\n\n`;
  if (confidenceReasoning) {
    output += `_Confidence reasoning: ${confidenceReasoning}_\n\n`;
  }
  if (runIntegrityStatus !== 'OK' && runIntegrityStatusReasoning) {
    output += `_Run integrity: ${runIntegrityStatusReasoning}_\n\n`;
  }

  // Non-convergence verdict framing (field feedback). When the panel did not
  // reach consensus, classify WHY (genuine disagreement / unresolved / incomplete)
  // and frame it as a verdict instead of a bare "Consensus: No". The header line
  // above is deliberately left byte-stable for programmatic consumers; this is an
  // added, human-facing block.
  if (!consensusReached) {
    const agentCount = conversationHistory && conversationHistory.length > 0
      ? Array.from(contributorsOverall(conversationHistory)).length
      : (result.agents_config ? Object.keys(result.agents_config).length : 0);
    const classification = classifyNonConsensus({
      consensusReached,
      rounds,
      maxRounds,
      agentCount,
      dissent,
      dissent_quality: result.dissent_quality,
      degraded: result.degraded,
      degradedReason: result.degradedReason,
      timedOut: result.timedOut,
      runIntegrity: result.runIntegrity,
    });
    if (classification) {
      output += `**Verdict — ${classification.label}**\n\n`;
      output += `_${classification.reasoning}_\n\n`;
    }
  }

  // List participating agents (excluding failed ones)
  if (conversationHistory && conversationHistory.length > 0) {
    const speakers = contributorsOverall(conversationHistory);
    output += `**Agents:** ${Array.from(speakers).join(', ')}\n\n`;
  }

  // Final solution/recommendation (the key output)
  const isJudgeFailed = !solution || solution.includes('judge unavailable') || solution.includes('Best-effort') || solution.includes('judge was unable');
  if (solution) {
    output += `## Summary\n\n${solution}\n\n`;
  } else {
    output += `*No final solution reached*\n\n`;
  }

  // AUDIT-01 — Per-agent position block. Always-on; renders each participating
  // agent's FINAL non-error turn so the user can cross-check judge synthesis
  // against raw agent reasoning without opening the discuss log.
  if (conversationHistory && conversationHistory.length > 0) {
    // Walk history to find each agent's last non-error assistant turn.
    const lastByAgent = new Map<string, any>();
    // Iterate in original order so insertion order reflects first-speak order.
    const firstSpeakOrder: string[] = [];
    for (const entry of conversationHistory) {
      if (!isAgentContribution(entry)) continue;
      if (!lastByAgent.has(entry.speaker)) {
        firstSpeakOrder.push(entry.speaker);
      }
      lastByAgent.set(entry.speaker, entry); // overwrite — ends up as last
    }
    if (firstSpeakOrder.length > 0) {
      output += `## Agent Positions\n\n`;
      for (const agent of firstSpeakOrder) {
        const entry = lastByAgent.get(agent);
        const raw: string = entry.content || '';
        const stripped = stripOwnNamePrefix(raw, agent);
        const preview = truncateAtSentence(stripped, 800);
        output += `### ${agent}\n\n${preview}\n\n`;
      }
    }
  }

  // When judge failed, surface last-round agent positions so discussion content isn't lost
  if (isJudgeFailed && conversationHistory?.length > 0) {
    const agentEntries = conversationHistory.filter(
      (e: any) => isAgentContribution(e)
    );
    // Get last N entries (one per agent)
    const agentCount = Math.max(3, new Set(agentEntries.map((e: any) => e.speaker)).size);
    const lastRoundEntries = agentEntries.slice(-agentCount);
    if (lastRoundEntries.length > 0) {
      output += `## Agent Positions (Last Round)\n\n`;
      output += `> *Judge evaluation failed. Full agent responses from the final round:*\n\n`;
      for (const entry of lastRoundEntries) {
        const raw: string = entry.content || '';
        const stripped = stripOwnNamePrefix(raw, entry.speaker);
        const preview = truncateAtSentence(stripped, 800);
        output += `### ${entry.speaker}\n\n${preview}\n\n`;
      }
    }
  }

  // Post-solution note if agents were missing
  if (failedAgents.length > 0) {
    output += `> **Note:** This discussion ran without ${failedAgents.length} requested agent(s). Consider re-running if those perspectives are important.\n\n`;
  }

  // Constraints Detected — surfaces any hard constraints the judge extracted from the task.
  // Placed before Dissenting Views so readers see the constraints that were (or weren't) honoured
  // before they read the dissent flags about violations.
  if (constraintsDetected.length > 0) {
    output += `## Constraints Detected\n\n`;
    output += constraintsDetected.map((c: string) => `- ${c}`).join('\n') + '\n\n';
  }

  // AUDIT-02 — Dissenting Views surface BEFORE Key Decisions and Action Items
  // so the user sees unresolved disagreement before recommendations. Moved
  // from post-Action-Items to pre-Key-Decisions in Phase 17.
  if (dissent.length > 0) {
    output += `## Dissenting Views\n\n`;
    for (const concern of dissent) {
      output += `- ${concern}\n`;
    }
    output += `\n`;
  }

  // Key Decisions
  if (keyDecisions.length > 0) {
    output += `## Key Decisions\n\n`;
    for (const decision of keyDecisions) {
      output += `- ${decision}\n`;
    }
    output += `\n`;
  }

  // Provenance — per-decision attribution from the judge. Grouped after Key Decisions
  // because each provenance bullet is keyed by a KEY_DECISION text.
  if (provenance.length > 0) {
    output += `## Provenance\n\n`;
    output += provenance.map((p: string) => `- ${p}`).join('\n') + '\n\n';
  }

  // Action Items
  if (actionItems.length > 0) {
    output += `## Action Items\n\n`;
    for (const item of actionItems) {
      output += `- ${item}\n`;
    }
    output += `\n`;
  }

  // Include per-round transcript (e.g., on timeout so partial results aren't lost)
  if (options?.includeTranscript && conversationHistory?.length > 0) {
    output += `## Discussion Transcript\n\n`;
    output += renderTranscriptMarkdown(conversationHistory);
  }

  // Use real CostTracker data from result.cost
  const costData = result.cost;
  output += `---\n\n`;
  if (costData && costData.totalCalls > 0) {
    const totalTokens = (costData.totalTokens?.input || 0) + (costData.totalTokens?.output || 0);
    output += `**Tokens:** ${totalTokens.toLocaleString()} (${(costData.totalTokens?.input || 0).toLocaleString()} in / ${(costData.totalTokens?.output || 0).toLocaleString()} out) | **Cost:** $${costData.totalCost.toFixed(4)}\n\n`;
  } else {
    output += `**Cost:** unavailable (no provider calls recorded)\n\n`;
  }

  // Turn analytics one-liner (D-13, D-14)
  const turnAnalytics = result.turn_analytics;
  if (turnAnalytics?.per_agent?.length > 0) {
    const turnsStr = turnAnalytics.per_agent
      .map((a: any) => `${a.name} ${a.turns}`)
      .join(', ');
    const tokensStr = turnAnalytics.per_agent
      .map((a: any) => `${a.token_share_pct}%`)
      .join('/');
    output += `**Turns:** ${turnsStr} | **Tokens:** ${tokensStr}\n\n`;
  }

  // Dissent quality warning (D-17) — only surface when dissent was expected but missing
  if (result.dissent_quality === 'missing') {
    output += `**Warning:** Discussion ended without consensus but judge synthesis contains no dissent section.\n\n`;
  }

  // Reference to full log and session
  output += `📄 **Full discussion:** \`${logFilePath}\`\n`;
  if (sessionId) {
    output += `🔄 **Session ID:** \`${sessionId}\` (use llm_conclave_continue to follow up)\n`;
  }

  return output;
}

/**
 * Format discussion result as a structured JSON-serializable object (snake_case keys).
 * Used by format='json' and the REST API endpoint.
 */
export function formatDiscussionResultJson(result: any, logFilePath: string, sessionId?: string, options?: { showTurns?: boolean }): Record<string, any> {
  const {
    task,
    conversationHistory,
    solution,
    consensusReached,
    rounds,
    maxRounds,
    failedAgents = [],
    agentSubstitutions = {},
    keyDecisions = [],
    actionItems = [],
    dissent = [],
    constraintsDetected: jsonConstraintsDetected = [],
    provenance: jsonProvenance = [],
    timedOut = false,
    degraded = false,
    degradedReason,
  } = result;

  // Phase 13 Plan 04 — single confidence source. See formatDiscussionResult.
  const finalConfidence: string = result.finalConfidence || result.confidence || 'MEDIUM';
  const confidenceReasoning: string | undefined = result.confidenceReasoning;
  // Terse machine-readable "why" — the JSON twin of the markdown header tag.
  // Empty (→ field omitted) when confidence was not downgraded by a recognised
  // machinery rule, so a consumer can render `if (confidence_cause)`.
  const confidenceCause: string = deriveConfidenceCause(
    confidenceReasoning,
    result.runIntegrity?.participation
  );

  // Extract participating agents (excluding failed, system, judge)
  const agents: Array<{ name: string; model?: string }> = [];
  if (conversationHistory?.length > 0) {
    const seen = new Set<string>();
    for (const msg of conversationHistory) {
      const speaker = msg.speaker;
      if (isAgentContribution(msg) && !seen.has(speaker)) {
        seen.add(speaker);
        agents.push({ name: speaker, model: msg.model });
      }
    }
  }

  // Use real CostTracker data from result.cost
  const costData = result.cost;

  // Failed agent details
  const failedDetails = result.failedAgentDetails || {};
  const failedAgentsList = failedAgents.map((name: string) => ({
    name,
    model: failedDetails[name]?.model,
    error: failedDetails[name]?.error,
  }));

  // Substitutions
  const substitutionsList = Object.entries(agentSubstitutions).map(([agent, sub]: [string, any]) => ({
    agent,
    original_model: sub.original,
    fallback_model: sub.fallback,
    reason: sub.reason,
  }));

  // Realized Panel — structured per-agent actual vs configured models (Phase 12-03)
  const realizedPanel = Object.entries(result.agents_config || {}).map(([name, cfg]: [string, any]) => {
    const sub = (agentSubstitutions as Record<string, any>)?.[name];
    return {
      agent: name,
      actual_model: sub ? sub.fallback : cfg.model,
      configured_model: cfg.model,
      substituted: !!sub,
      substitution_reason: sub?.reason,
    };
  });

  // AUDIT-01 / AUDIT-02 — Per-agent positions in the JSON twin. Mirrors the
  // `## Agent Positions` markdown block added in 17-01 so non-human consumers
  // see the same agent-by-agent breakdown without re-parsing markdown.
  // Algorithm: first-speak order, last non-error assistant turn per speaker,
  // 800-char truncation + '...' suffix (parity with 17-01 markdown).
  const perAgentPositions: Array<{
    agent: string;
    model?: string;
    final_turn_excerpt: string;
    truncated: boolean;
  }> = [];
  if (conversationHistory && conversationHistory.length > 0) {
    const lastByAgent = new Map<string, any>();
    const firstSpeakOrder: string[] = [];
    for (const entry of conversationHistory) {
      if (!isAgentContribution(entry)) continue;
      if (!lastByAgent.has(entry.speaker)) {
        firstSpeakOrder.push(entry.speaker);
      }
      lastByAgent.set(entry.speaker, entry);
    }
    for (const agent of firstSpeakOrder) {
      const entry = lastByAgent.get(agent);
      const raw: string = entry.content || '';
      const stripped = stripOwnNamePrefix(raw, agent);
      const preview = truncateAtSentence(stripped, 800);
      // Derive truncated from actual content loss, not endsWith('...') which
      // fires false positives when the agent's text naturally ends with ellipsis.
      const truncated = preview !== stripped;
      perAgentPositions.push({
        agent,
        model: entry.model,
        final_turn_excerpt: preview,
        truncated,
      });
    }
  }

  // AUDIT-02 — Canonical section ordering so JSON consumers can mirror the
  // markdown's dissent-above-actions layout without inspecting the text.
  const sectionOrder: string[] = [
    'summary',
    'agent_positions',
    'constraints_detected',
    'dissent',
    'key_decisions',
    'provenance',
    'action_items',
  ];

  // AUDIT-06 (Phase 20): flag synthesis terms absent from every agent turn.
  // Judge and System turns are excluded from the grounding corpus — the whole
  // point of this field is that judge-self-grounding is not valid grounding.
  // Always emit an array (empty on grounded runs) so callers filtering with
  // `if (judge_coinage.length)` don't need to disambiguate undefined/null.
  const agentTurnsForCoinage = (conversationHistory || [])
    .filter((m: any) => m && isAgentContribution(m))
    .map((m: any) => ({ speaker: String(m.speaker), content: String(m.content || '') }));
  const judgeCoinage = detectJudgeCoinage(String(solution || ''), agentTurnsForCoinage);

  // REPLAY-01/02 (Phase 21): opt-in sandbox-safe inline turns payload. Sourced
  // ENTIRELY from in-memory conversationHistory — zero filesystem access, no
  // log-file re-read. Emitted as a top-level `turns` key ONLY when
  // options.showTurns is strictly true; otherwise the key is absent (opt-out
  // preserves byte-stable pre-Phase-21 response shape per SC#2). Judge and
  // System turns are NOT filtered — the point is a full replay of the exchange.
  const turnsPayload = options?.showTurns === true
    ? (conversationHistory || []).map((m: any) => ({
        round: typeof m.roundNumber === 'number' ? m.roundNumber : 0,
        role: String(m.role || ''),
        speaker: m.speaker ? String(m.speaker) : undefined,
        model: m.model ? String(m.model) : undefined,
        content: String(m.content || ''),
        timestamp: m.timestamp ? String(m.timestamp) : undefined,
        error: m.error === true ? true : undefined,
        personaLabelStripped: m.personaLabelStripped ? String(m.personaLabelStripped) : undefined,
      }))
    : undefined;

  // Non-convergence classification — the JSON twin of the markdown Verdict block.
  // undefined (key omitted) when consensus was reached, so consumers can branch
  // on `if (result.non_consensus)`.
  const nonConsensus = classifyNonConsensus({
    consensusReached,
    rounds,
    maxRounds,
    // Match the markdown formatter's agentCount fallback so the reasoning text is
    // identical across markdown and JSON for the same run (e.g. history empty on
    // an early abort, but agents_config present).
    agentCount: agents.length || (result.agents_config ? Object.keys(result.agents_config).length : 0),
    dissent,
    dissent_quality: result.dissent_quality,
    degraded,
    degradedReason,
    timedOut,
    runIntegrity: result.runIntegrity,
  });

  return {
    task,
    summary: solution || null,
    realized_panel: realizedPanel,
    key_decisions: keyDecisions,
    action_items: actionItems,
    dissent,
    constraints_detected: jsonConstraintsDetected,
    provenance: jsonProvenance,
    confidence: finalConfidence.toLowerCase(),
    final_confidence: finalConfidence,
    confidence_reasoning: confidenceReasoning,
    confidence_cause: confidenceCause || undefined,
    run_integrity_status: result.runIntegrity?.status ?? 'OK',
    run_integrity_reasoning: result.runIntegrity?.statusReasoning,
    consensus_reached: consensusReached,
    non_consensus: nonConsensus
      ? {
          category: nonConsensus.category,
          label: nonConsensus.label,
          reasoning: nonConsensus.reasoning,
          fault_lines: nonConsensus.faultLines,
          signals: nonConsensus.signals,
        }
      : undefined,
    rounds: { completed: rounds, max: maxRounds || rounds },
    agents,
    per_agent_positions: perAgentPositions,
    failed_agents: failedAgentsList.length > 0 ? failedAgentsList : undefined,
    substitutions: substitutionsList.length > 0 ? substitutionsList : undefined,
    timed_out: timedOut || undefined,
    degraded: degraded || undefined,
    degraded_reason: degradedReason || undefined,
    tokens: costData ? {
      input: costData.totalTokens?.input || 0,
      output: costData.totalTokens?.output || 0,
      total: (costData.totalTokens?.input || 0) + (costData.totalTokens?.output || 0),
    } : null,
    cost_usd: costData ? parseFloat(costData.totalCost.toFixed(4)) : null,
    runIntegrity: result.runIntegrity,
    turn_analytics: result.turn_analytics || null,
    dissent_quality: result.dissent_quality || null,
    section_order: sectionOrder,
    // REPLAY-01/02 (Phase 21): opt-in inline turns[] — emitted ONLY when
    // options.showTurns === true. Absent (key not present) on opt-out paths
    // so the opt-out JSON shape stays byte-identical to pre-Phase-21 output
    // (SC#2 non-regression). Sourced entirely from in-memory
    // conversationHistory — no fs read of logFilePath (REPLAY-02 sandbox-safe).
    ...(turnsPayload !== undefined ? { turns: turnsPayload } : {}),
    // AUDIT-06 (Phase 20): synthesis terms that appear in ZERO agent turns.
    // Empty array on grounded runs; populated when the judge coined terminology.
    judge_coinage: judgeCoinage,
    session_id: sessionId || undefined,
    log_file: logFilePath,
    // AUDIT-05 (Phase 20): additive session_status field distinguishes clean
    // `completed` from `completed_degraded` runs (any fallback/substitution/
    // absence). Independent from the pre-existing `degraded` / `degraded_reason`
    // fields, which mean "discussion aborted mid-run" (a different concept).
    session_status: computeSessionStatus(result),
    // AUDIT-04: resolved LLM Conclave data root. Sandboxed callers use this
    // to confirm where logs were written without parsing the log_file path.
    conclave_home: getConclaveHome(),
  };
}

// ============================================================================
// Start Server
// ============================================================================

function getSSEPort(): number | null {
  // Check --sse flag with optional port: --sse or --sse 3100
  const sseIdx = process.argv.indexOf('--sse');
  if (sseIdx !== -1) {
    const nextArg = process.argv[sseIdx + 1];
    if (nextArg && !nextArg.startsWith('-')) {
      return parseInt(nextArg, 10);
    }
    return parseInt(process.env.MCP_SSE_PORT || '3100', 10);
  }
  // Check env var
  if (process.env.MCP_SSE_PORT) {
    return parseInt(process.env.MCP_SSE_PORT, 10);
  }
  return null;
}

async function startStdio() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('LLM Conclave MCP Server running on stdio');
}

// ============================================================================
// POST /api/export_record — thin HTTP surface for Deliberation Record export
// (Phase 21-04)
//
// Exported as a factory so tests can mount it on a minimal Express app without
// booting the full SSE server. Call this BEFORE app.use(express.json()) so the
// route-scoped 64kb body-size cap is live (body-parser skips if req._body is
// already true — see plan interface note).
// ============================================================================

export function registerExportRoute(app: express.Application): void {
  // MUST be registered ABOVE the global app.use(express.json()) in startSSE.
  // The route-scoped parser enforces the 64kb limit; the route-level 4-arg
  // error middleware maps entity.too.large → 400 (no global error handler exists).
  app.post(
    '/api/export_record',
    express.json({ limit: '64kb' }),
    // Route-level 4-arg error middleware: body-parser oversize → 400
    (
      err: any,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err) {
        if (err.type === 'entity.too.large') {
          res
            .status(400)
            .json({ success: false, error: 'Request body too large (limit 64kb)' });
          return;
        }
        res.status(400).json({ success: false, error: 'Invalid request body' });
        return;
      }
      next();
    },
    async (req: express.Request, res: express.Response) => {
      // ── 1. Fail-closed auth (INVERT /api/discuss optional auth — SPEC-R7) ───
      const apiKey = process.env.CONCLAVE_API_KEY;
      if (!apiKey) {
        res.status(503).json({
          success: false,
          error: 'Export disabled: CONCLAVE_API_KEY is not configured (fail-closed).',
        });
        return;
      }
      // WR-02: constant-time, length-safe bearer compare via crypto.timingSafeEqual
      const provided = req.headers.authorization?.match(/^Bearer\s+(.+)$/)?.[1];
      const providedBuf = Buffer.from(provided ?? '');
      const keyBuf = Buffer.from(apiKey);
      if (providedBuf.length !== keyBuf.length || !timingSafeEqual(providedBuf, keyBuf)) {
        res.status(401).json({ success: false, error: 'Invalid or missing API key' });
        return;
      }

      // ── 2. Required field: operator_name ─────────────────────────────────────
      const b = req.body as Record<string, unknown>;
      if (!b || typeof b.operator_name !== 'string' || b.operator_name.length === 0) {
        res
          .status(400)
          .json({ success: false, error: 'Missing required field: operator_name' });
        return;
      }

      // ── 2b. Type guards at the route boundary (WR-03) ────────────────────────
      // Non-string session_id: unchecked cast would cause TypeError in core → 500.
      // Non-object branding/mitigations: degrade silently in core — guard here.
      if (b.session_id !== undefined && typeof b.session_id !== 'string') {
        res.status(400).json({ success: false, error: 'session_id must be a string' });
        return;
      }
      if (
        b.branding !== undefined &&
        (typeof b.branding !== 'object' || b.branding === null || Array.isArray(b.branding))
      ) {
        res.status(400).json({ success: false, error: 'branding must be an object' });
        return;
      }
      if (
        b.mitigations !== undefined &&
        (typeof b.mitigations !== 'object' || b.mitigations === null || Array.isArray(b.mitigations))
      ) {
        res.status(400).json({ success: false, error: 'mitigations must be an object' });
        return;
      }

      // ── 3. Delegate to shared core; map ExportValidationError → 400 ──────────
      // Per-field length caps and session_id path-traversal guards are enforced
      // inline in the core (D-09/D-10); the route does not duplicate them.
      try {
        const result = await exportDeliberationRecordCore({
          sessionId: b.session_id as string | undefined,
          operatorName: b.operator_name as string,
          panelRationale: b.panel_rationale as string | undefined,
          format: b.format as 'markdown' | 'pdf' | undefined,
          branding: b.branding as any,
          mitigations: b.mitigations as Record<string, string> | undefined,
        });
        // PDF content is a Buffer — base64-encode for JSON transport.
        const content = Buffer.isBuffer(result.content)
          ? result.content.toString('base64')
          : result.content;
        res.json({
          success: true,
          format: result.format,
          content,
          concern_keys: result.concernKeys,
          unmatched_mitigations: result.unmatchedMitigations,
        });
      } catch (err: any) {
        if (err?.name === 'ExportValidationError') {
          res.status(400).json({ success: false, error: err.message });
          return;
        }
        // WR-04: log detail server-side; never echo raw err.message to client
        // (may contain FS paths — honors validatePath suppression precedent).
        console.error('[REST] Error in /api/export_record:', err);
        res.status(500).json({ success: false, error: 'Internal server error' });
      }
    }
  );
}

export async function startSSE(port: number) {
  const app = express();

  // Register export route BEFORE the global json parser so the 64kb body-size
  // cap is live. The global parser sets req._body = true; any later
  // express.json() sees that flag and skips — making the route-scoped limit dead.
  registerExportRoute(app);

  app.use(express.json());

  // Track active transports for cleanup
  const transports: Record<string, SSEServerTransport> = {};

  // Health check
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      transport: 'sse',
      activeSessions: Object.keys(transports).length,
    });
  });

  // SSE endpoint - client connects here to establish stream
  app.get('/sse', async (req, res) => {
    const transport = new SSEServerTransport('/messages', res);
    transports[transport.sessionId] = transport;
    console.error(`SSE client connected: ${transport.sessionId}`);

    // SSE keep-alive: send comment every 15s to prevent proxy/client timeouts.
    // SSE spec allows lines starting with ':' as comments — ignored by clients
    // but keep the TCP connection alive through proxies and load balancers.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(':ping\n\n');
        } catch {
          clearInterval(heartbeat);
        }
      } else {
        clearInterval(heartbeat);
      }
    }, 15_000);

    res.on('close', async () => {
      clearInterval(heartbeat);
      console.error(`SSE client disconnected: ${transport.sessionId}`);
      try {
        await transport.close();
      } catch (e) {
        console.error(`Error closing transport ${transport.sessionId}:`, e);
      }
      delete transports[transport.sessionId];
    });

    // Each SSE connection gets its own Server instance
    const server = createServer();
    await server.connect(transport);
  });

  // REST API endpoint — direct HTTP request/response, no MCP protocol overhead
  app.post('/api/discuss', async (req, res) => {
    // Optional API key auth via CONCLAVE_API_KEY env var.
    // RR-04: constant-time, length-safe bearer compare via crypto.timingSafeEqual
    // (mirrors the /api/export_record route; the timing-unsafe `!==` leaked key
    // length/prefix). Auth remains optional — only enforced when the key is set.
    const apiKey = process.env.CONCLAVE_API_KEY;
    if (apiKey) {
      const provided = req.headers.authorization?.match(/^Bearer\s+(.+)$/)?.[1];
      const providedBuf = Buffer.from(provided ?? '');
      const keyBuf = Buffer.from(apiKey);
      if (providedBuf.length !== keyBuf.length || !timingSafeEqual(providedBuf, keyBuf)) {
        res.status(401).json({ success: false, error: 'Invalid or missing API key' });
        return;
      }
    }

    const args = req.body;
    if (!args || !args.task) {
      res.status(400).json({ success: false, error: 'Missing required field: task' });
      return;
    }

    // Disable Express default timeouts — discussions take 2-5 minutes
    req.setTimeout(0);
    res.setTimeout(0);

    // Validate numeric parameters (MCP tool schema does this automatically, REST does not)
    for (const field of ['rounds', 'min_rounds', 'timeout'] as const) {
      if (args[field] !== undefined && (typeof args[field] !== 'number' || !Number.isFinite(args[field]))) {
        res.status(400).json({ success: false, error: `${field} must be a finite number` });
        return;
      }
    }

    // For REST API, config must be inline JSON (not file paths) to prevent path traversal
    const configPath = args.config;
    if (configPath && typeof configPath === 'string' && !configPath.trimStart().startsWith('{')) {
      res.status(400).json({ success: false, error: 'REST API only accepts inline JSON for config parameter, not file paths' });
      return;
    }

    // Validate timeout sign before delegation (REST returns HTTP 400, not thrown error)
    if (args.timeout !== undefined && args.timeout < 0) {
      res.status(400).json({ success: false, error: 'timeout must be >= 0' });
      return;
    }

    try {
      const runner = new DiscussionRunner();

      // REST-specific: abort discussion if client disconnects (don't waste LLM API calls)
      // DiscussionRunner uses its own internal AbortController for timeout; client disconnect
      // is wired via a separate signal that DiscussionRunner merges.
      const clientAbort = new AbortController();
      req.on('close', () => {
        if (!res.writableFinished) {
          clientAbort.abort('client-disconnected');
          console.error('[REST] Client disconnected, aborting discussion');
        }
      });

      const onProgress = (event: { type: string; message: string }) => {
        console.error(`[REST] ${event.message}`);
      };

      const { result, sessionId, logFilePath } = await runner.run({
        task: args.task,
        config: args.config,
        projectPath: args.project,
        personas: args.personas,
        rounds: args.rounds ?? 4,
        minRounds: args.min_rounds ?? 2,
        dynamic: args.dynamic ?? false,
        selectorModel: args.selector_model ?? DEFAULT_SELECTOR_MODEL,
        judgeModel: args.judge_model,
        judgeInstructions: args.judge_instructions,
        timeout: args.timeout ?? 0,
        contextOptimization: args.context_optimization ?? false,
        onProgress,
        validateProjectPath: (p) => validatePath(p, process.cwd()),
        clientAbortSignal: clientAbort.signal,
      });

      const jsonResult = formatDiscussionResultJson(result, logFilePath, sessionId, { showTurns: args.show_turns === true });
      res.json({ success: true, ...jsonResult });
    } catch (error: any) {
      console.error(`[REST] Error in /api/discuss:`, error);
      if (error instanceof PreflightError) {
        res.status(400).json({
          success: false,
          error: 'Pre-flight validation failed',
          preflight_results: error.results,
        });
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error',
      });
    }
  });

  // Message endpoint - client POSTs messages here
  app.post('/messages', async (req, res) => {
    const sessionId = req.query.sessionId as string;
    const transport = transports[sessionId];
    if (!transport) {
      res.status(400).json({ error: 'Unknown session ID' });
      return;
    }
    await transport.handlePostMessage(req, res, req.body);
  });

  const httpServer = http.createServer(app);
  httpServer.listen(port, '127.0.0.1', () => {
    console.error(`LLM Conclave MCP Server running on http://localhost:${port}/sse`);
    console.error(`  SSE endpoint:     GET  http://localhost:${port}/sse`);
    console.error(`  Message endpoint: POST http://localhost:${port}/messages`);
    console.error(`  REST API:         POST http://localhost:${port}/api/discuss`);
    console.error(`  REST API:         POST http://localhost:${port}/api/export_record`);
    console.error(`  Health check:     GET  http://localhost:${port}/health`);
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.error('Shutting down SSE server...');
    for (const [sessionId, transport] of Object.entries(transports)) {
      try {
        await transport.close();
      } catch (e) {
        console.error(`Error closing session ${sessionId}:`, e);
      }
      delete transports[sessionId];
    }
    httpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main() {
  // CONCLAVE_TRANSPORT is set at module-eval time (top of this file) to close
  // the race window where an import-time reader would observe `undefined`.
  // getSSEPort() is re-queried here because getSSEPort has minor parsing
  // quirks (e.g. explicit '--sse 3200') that the pre-import check approximates.
  const ssePort = getSSEPort();
  if (ssePort) {
    process.env.CONCLAVE_TRANSPORT = 'sse';
    await startSSE(ssePort);
  } else {
    process.env.CONCLAVE_TRANSPORT = 'stdio';
    await startStdio();
  }
}

// Do not auto-run main() under Jest — tests import this module to exercise
// individual exports (validatePath, helpers) and must not boot a real server
// or mutate process.env.CONCLAVE_TRANSPORT across the worker's other tests.
if (!process.env.JEST_WORKER_ID) {
  main().catch((error) => {
    console.error('Fatal error in MCP server:', error);
    process.exit(1);
  });
}

// Test seam — exported so Plan 13.1-07 integration test can import and exercise renderRunIntegrity directly.
export { renderRunIntegrity };
