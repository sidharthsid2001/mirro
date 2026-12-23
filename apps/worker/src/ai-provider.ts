import {
  AiClusterOutputSchema,
  AiDiagramOutputSchema,
  AiSummaryOutputSchema,
  type AiClusterOutput,
  type AiDiagramOutput,
  type AiSummaryOutput,
  type CanvasObject,
} from '@mirro/shared';

export interface AiProvider {
  readonly mode: 'gemini' | 'stub';
  readonly modelName: string;
  generateCluster(notes: Array<{ id: string; text: string }>): Promise<AiClusterOutput>;
  generateDiagram(prompt: string): Promise<AiDiagramOutput>;
  generateSummary(objects: CanvasObject[]): Promise<AiSummaryOutput>;
}

export class AiProviderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function validateClusterOutput(raw: unknown, allowedNoteIds: Set<string>): AiClusterOutput {
  const parsed = AiClusterOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiProviderError('INVALID_AI_OUTPUT', 'Malformed clustering output from AI provider');
  }
  const seen = new Set<string>();
  const clusters = parsed.data.clusters
    .map((cluster) => ({
      title: cluster.title,
      noteIds: cluster.noteIds.filter((id) => {
        if (!allowedNoteIds.has(id) || seen.has(id)) {
          return false;
        }
        seen.add(id);
        return true;
      }),
    }))
    .filter((c) => c.noteIds.length > 0);

  if (clusters.length === 0) {
    throw new AiProviderError(
      'INVALID_AI_OUTPUT',
      'Clustering output referenced no valid board notes',
    );
  }
  return { schemaVersion: 1, clusters };
}

export function validateDiagramOutput(raw: unknown): AiDiagramOutput {
  const parsed = AiDiagramOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiProviderError('INVALID_AI_OUTPUT', 'Malformed diagram output from AI provider');
  }
  const nodeKeys = new Set(parsed.data.nodes.map((n) => n.key));
  for (const edge of parsed.data.edges) {
    if (!nodeKeys.has(edge.from) || !nodeKeys.has(edge.to)) {
      throw new AiProviderError(
        'INVALID_AI_OUTPUT',
        `Diagram edge references unknown node (${edge.from} -> ${edge.to})`,
      );
    }
  }
  return parsed.data;
}

export function validateSummaryOutput(raw: unknown, sourceTextCorpus: string): AiSummaryOutput {
  const parsed = AiSummaryOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiProviderError('INVALID_AI_OUTPUT', 'Malformed summary output from AI provider');
  }
  const corpusLower = sourceTextCorpus.toLowerCase();
  const actionItems = parsed.data.actionItems.map((item) => {
    const owner = item.owner?.trim() ?? null;
    if (owner && !corpusLower.includes(owner.toLowerCase())) {
      return { text: item.text, owner: null };
    }
    return { text: item.text, owner };
  });
  return { ...parsed.data, actionItems };
}

/**
 * Deterministic local development stub. Clearly labeled `mode: 'stub'` and never
 * misrepresented as a real LLM response.
 */
export class StubAiProvider implements AiProvider {
  readonly mode = 'stub' as const;
  readonly modelName = 'deterministic-local-stub';

  async generateCluster(notes: Array<{ id: string; text: string }>): Promise<AiClusterOutput> {
    const buckets = new Map<string, string[]>();
    for (const note of notes) {
      const lower = note.text.toLowerCase();
      let theme = 'General Ideas';
      if (lower.includes('bug') || lower.includes('fix') || lower.includes('error')) {
        theme = 'Bugs & Fixes';
      } else if (
        lower.includes('api') ||
        lower.includes('db') ||
        lower.includes('auth') ||
        lower.includes('cache')
      ) {
        theme = 'Backend & Architecture';
      } else if (lower.includes('ui') || lower.includes('ux') || lower.includes('design')) {
        theme = 'UI & Experience';
      }
      const list = buckets.get(theme) ?? [];
      list.push(note.id);
      buckets.set(theme, list);
    }

    const clusters = Array.from(buckets.entries()).map(([title, noteIds]) => ({
      title,
      noteIds,
    }));

    return validateClusterOutput({ schemaVersion: 1, clusters }, new Set(notes.map((n) => n.id)));
  }

  async generateDiagram(prompt: string): Promise<AiDiagramOutput> {
    const lower = prompt.toLowerCase();
    if (
      lower.includes('url shortener') ||
      lower.includes('architecture') ||
      lower.includes('system')
    ) {
      return validateDiagramOutput({
        schemaVersion: 1,
        nodes: [
          { key: 'client', type: 'ellipse', label: 'Web Client', col: 0, row: 1 },
          { key: 'gateway', type: 'rect', label: 'API Gateway', col: 1, row: 1 },
          { key: 'service', type: 'rect', label: 'Core Service', col: 2, row: 1 },
          { key: 'cache', type: 'rect', label: 'Edge Cache', col: 3, row: 0 },
          { key: 'db', type: 'ellipse', label: 'Primary DB', col: 3, row: 2 },
        ],
        edges: [
          { from: 'client', to: 'gateway', label: 'HTTPS' },
          { from: 'gateway', to: 'service', label: 'Route' },
          { from: 'service', to: 'cache', label: 'Lookup' },
          { from: 'service', to: 'db', label: 'Persist' },
        ],
      });
    }

    const title = prompt.trim().slice(0, 40);
    return validateDiagramOutput({
      schemaVersion: 1,
      nodes: [
        { key: 'start', type: 'ellipse', label: `Input: ${title}`, col: 0, row: 0 },
        { key: 'process', type: 'rect', label: 'Process & Validate', col: 1, row: 0 },
        { key: 'output', type: 'rect', label: 'Collaborate & Persist', col: 2, row: 0 },
      ],
      edges: [
        { from: 'start', to: 'process' },
        { from: 'process', to: 'output' },
      ],
    });
  }

  async generateSummary(objects: CanvasObject[]): Promise<AiSummaryOutput> {
    const texts = objects
      .map((o) => (o.type === 'frame' ? o.title : o.text).trim())
      .filter(Boolean);
    const corpus = texts.join('\n');
    const summary =
      texts.length > 0
        ? `Board contains ${objects.length} object(s) covering ${texts.slice(0, 3).join('; ')}.`
        : 'Board currently has no labeled objects.';
    const actionItems = texts
      .filter((t) => /todo|action|fix|build|add|review|ship/i.test(t))
      .slice(0, 5)
      .map((t) => ({ text: t.slice(0, 180), owner: null }));

    return validateSummaryOutput(
      {
        schemaVersion: 1,
        summary,
        themes: texts.slice(0, 3),
        decisions: [],
        actionItems:
          actionItems.length > 0
            ? actionItems
            : [{ text: 'Review board notes and assign next steps', owner: null }],
      },
      corpus,
    );
  }
}

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const INTERACTIONS_API_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const CLUSTER_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 1 },
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          noteIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'noteIds'],
      },
    },
  },
  required: ['schemaVersion', 'clusters'],
} as const;

const DIAGRAM_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 1 },
    nodes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          type: { type: 'string', enum: ['rect', 'ellipse', 'text'] },
          label: { type: 'string' },
          col: { type: 'integer' },
          row: { type: 'integer' },
        },
        required: ['key', 'type', 'label', 'col', 'row'],
      },
    },
    edges: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          label: { type: 'string' },
        },
        required: ['from', 'to'],
      },
    },
  },
  required: ['schemaVersion', 'nodes', 'edges'],
} as const;

const SUMMARY_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 1 },
    summary: { type: 'string' },
    themes: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    actionItems: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          owner: { type: ['string', 'null'] },
        },
        required: ['text'],
      },
    },
  },
  required: ['schemaVersion', 'summary', 'themes', 'decisions', 'actionItems'],
} as const;

interface InteractionContentBlock {
  type?: string;
  text?: string;
}

interface InteractionStep {
  type?: string;
  step_type?: string;
  content?: InteractionContentBlock[];
}

interface InteractionResponse {
  id?: string;
  status?: string;
  model?: string;
  steps?: InteractionStep[];
  outputs?: InteractionContentBlock[];
}

export function extractInteractionsJson(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') {
    throw new AiProviderError('INVALID_AI_OUTPUT', 'Empty response from Gemini Interactions API');
  }
  const interaction = payload as InteractionResponse;
  if (interaction.status === 'failed') {
    throw new AiProviderError('PROVIDER_ERROR', 'Gemini interaction execution failed');
  }

  let rawText: string | undefined;

  if (Array.isArray(interaction.steps)) {
    for (let i = interaction.steps.length - 1; i >= 0; i -= 1) {
      const step = interaction.steps[i];
      const kind = step?.type ?? step?.step_type;
      if (kind !== 'model_output' || !Array.isArray(step?.content)) {
        continue;
      }
      const textBlock = step.content.find(
        (block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim(),
      );
      if (textBlock?.text) {
        rawText = textBlock.text;
        break;
      }
    }
  }

  if (!rawText && Array.isArray(interaction.outputs)) {
    const textBlock = interaction.outputs.find(
      (block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim(),
    );
    if (textBlock?.text) {
      rawText = textBlock.text;
    }
  }

  if (!rawText) {
    throw new AiProviderError(
      'INVALID_AI_OUTPUT',
      'No structured text output found in Gemini Interactions API response',
    );
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new AiProviderError(
      'INVALID_AI_OUTPUT',
      'Gemini Interactions API returned non-JSON output',
    );
  }
}

/**
 * Google Gemini API adapter using the v1beta Interactions API and structured JSON output.
 */
export class GeminiAiProvider implements AiProvider {
  readonly mode = 'gemini' as const;
  readonly modelName: string;

  constructor(
    private readonly apiKey: string,
    modelName?: string,
  ) {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      throw new AiProviderError(
        'AI_CONFIGURATION_ERROR',
        'GEMINI_API_KEY is required when AI_PROVIDER=gemini',
      );
    }
    this.apiKey = trimmedKey;
    const trimmedModel = modelName?.trim();
    this.modelName = trimmedModel && trimmedModel.length > 0 ? trimmedModel : DEFAULT_GEMINI_MODEL;
  }

  private async callInteractionsJson(
    promptText: string,
    schema: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await fetch(INTERACTIONS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify({
        model: this.modelName,
        input: promptText,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
      }),
    });

    if (res.status === 400) {
      throw new AiProviderError('INVALID_AI_REQUEST', 'Gemini API rejected the request (HTTP 400)');
    }
    if (res.status === 401 || res.status === 403) {
      throw new AiProviderError(
        'INVALID_AI_CREDENTIALS',
        `Gemini API authentication failed (HTTP ${res.status})`,
      );
    }
    if (res.status === 429) {
      throw new AiProviderError('RATE_LIMITED', 'Gemini API rate limit exceeded (HTTP 429)');
    }
    if (res.status >= 500) {
      throw new AiProviderError(
        'PROVIDER_UNAVAILABLE',
        `Gemini API service error (HTTP ${res.status})`,
      );
    }
    if (!res.ok) {
      throw new AiProviderError('PROVIDER_ERROR', `Gemini API returned HTTP ${res.status}`);
    }

    const payload: unknown = await res.json();
    return extractInteractionsJson(payload);
  }

  async generateCluster(notes: Array<{ id: string; text: string }>): Promise<AiClusterOutput> {
    const instruction = `Group these sticky notes into thematic clusters. Return JSON matching {"schemaVersion":1,"clusters":[{"title":"...","noteIds":["..."]}]}. Only use these exact noteIds:\n${JSON.stringify(notes)}`;
    const raw = await this.callInteractionsJson(instruction, CLUSTER_RESPONSE_SCHEMA);
    return validateClusterOutput(raw, new Set(notes.map((n) => n.id)));
  }

  async generateDiagram(prompt: string): Promise<AiDiagramOutput> {
    const instruction = `Create a clean architecture or flow diagram for "${prompt}". Return JSON matching {"schemaVersion":1,"nodes":[{"key":"k1","type":"rect|ellipse|text","label":"...","col":0,"row":0}],"edges":[{"from":"k1","to":"k2","label":"optional"}]}. Keep col 0..4 and row 0..4.`;
    const raw = await this.callInteractionsJson(instruction, DIAGRAM_RESPONSE_SCHEMA);
    return validateDiagramOutput(raw);
  }

  async generateSummary(objects: CanvasObject[]): Promise<AiSummaryOutput> {
    const items = objects
      .slice(0, 80)
      .map((o) => ({ type: o.type, text: o.type === 'frame' ? o.title : o.text }));
    const corpus = items.map((i) => i.text).join('\n');
    const instruction = `Summarize this whiteboard strictly from its content without inventing owners or deadlines. Return JSON matching {"schemaVersion":1,"summary":"...","themes":["..."],"decisions":["..."],"actionItems":[{"text":"...","owner":null}]}. Content:\n${JSON.stringify(items)}`;
    const raw = await this.callInteractionsJson(instruction, SUMMARY_RESPONSE_SCHEMA);
    return validateSummaryOutput(raw, corpus);
  }
}

export function resolveAiProvider(env: {
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  GEMINI_API_KEY?: string;
}): AiProvider {
  const mode = env.AI_PROVIDER?.trim().toLowerCase() || 'stub';
  if (mode === 'stub') {
    return new StubAiProvider();
  }
  if (mode === 'gemini') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new AiProviderError(
        'AI_CONFIGURATION_ERROR',
        'AI_PROVIDER=gemini requires GEMINI_API_KEY to be configured on the Worker',
      );
    }
    return new GeminiAiProvider(apiKey, env.AI_MODEL);
  }
  throw new AiProviderError(
    'AI_CONFIGURATION_ERROR',
    `Unsupported AI_PROVIDER "${env.AI_PROVIDER}". Expected "stub" or "gemini".`,
  );
}
