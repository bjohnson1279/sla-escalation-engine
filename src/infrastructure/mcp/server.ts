import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DiffSlaPoliciesUseCase } from '../../application/diff-sla-policies.use-case.js';
import { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import { DEFAULT_REQUEST_LIMITS } from '../../application/request-limits.js';
import {
  SlaEvaluationInputSchema,
  SlaPolicyConfigSchema,
} from '../../application/schemas.js';
import { DEFAULT_POLICIES } from '../../domain/default-policies.js';
import { EscalationEngine } from '../../domain/escalation-engine.js';
import type { SlaPolicyConfig } from '../../domain/types.js';

export function createMcpServer(policies: readonly SlaPolicyConfig[] = DEFAULT_POLICIES): McpServer {
  const evaluateUseCase = new EvaluateSlaUseCase(policies, DEFAULT_REQUEST_LIMITS);
  const diffUseCase = new DiffSlaPoliciesUseCase(policies, DEFAULT_REQUEST_LIMITS);

  const server = new McpServer({
    name: 'sla-escalation-engine',
    version: '1.0.0',
  });

  server.tool(
    'list_sla_policies',
    'List all available built-in SLA policies, business-hours calendars, milestones, and SHA-256 policy digests.',
    {},
    {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async () => {
      const items = evaluateUseCase.listPolicies().map((policy) => ({
        ...policy,
        policyDigest: EscalationEngine.computePolicyDigest(policy),
      }));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ policies: items }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'evaluate_sla_status',
    'Deterministically evaluate a ticket lifecycle event stream against an SLA policy ID or inline policy configuration, returning elapsed business minutes, triggered milestones, and itemized audit trace.',
    {
      policyId: z.string().min(1).optional().describe('ID of a built-in SLA policy'),
      policy: SlaPolicyConfigSchema.optional().describe('Inline custom SlaPolicyConfig'),
      ticket: SlaEvaluationInputSchema.describe('Ticket lifecycle events and explicit UTC asOfUtc'),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async (args) => {
      if (!args.policyId && !args.policy) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                code: 'VALIDATION_ERROR',
                message: 'Either policyId or inline policy must be provided.',
              }),
            },
          ],
        };
      }

      try {
        const evaluation = evaluateUseCase.execute({
          policyId: args.policyId,
          policy: args.policy,
          ticket: args.ticket,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(evaluation, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err instanceof Error ? err.message : String(err),
              }),
            },
          ],
        };
      }
    },
  );

  server.tool(
    'diff_sla_scenarios',
    'Replay historical ticket event streams against baseline and candidate SLA policies to measure breach-rate deltas and policy decision diffs.',
    {
      baselinePolicyId: z.string().min(1).optional(),
      baselinePolicy: SlaPolicyConfigSchema.optional(),
      candidatePolicyId: z.string().min(1).optional(),
      candidatePolicy: SlaPolicyConfigSchema.optional(),
      tickets: z.array(SlaEvaluationInputSchema).min(1),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
    },
    async (args) => {
      if ((!args.baselinePolicyId && !args.baselinePolicy) || (!args.candidatePolicyId && !args.candidatePolicy)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                code: 'VALIDATION_ERROR',
                message: 'Both baseline and candidate policies (by ID or inline) must be provided.',
              }),
            },
          ],
        };
      }

      try {
        const diff = diffUseCase.execute({
          baselinePolicyId: args.baselinePolicyId,
          baselinePolicy: args.baselinePolicy,
          candidatePolicyId: args.candidatePolicyId,
          candidatePolicy: args.candidatePolicy,
          tickets: args.tickets,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(diff, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err instanceof Error ? err.message : String(err),
              }),
            },
          ],
        };
      }
    },
  );

  return server;
}

const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isMainModule) {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
