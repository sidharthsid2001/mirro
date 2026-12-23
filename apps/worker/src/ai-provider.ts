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

/**
 * Google Gemini API adapter using JSON mode (`responseMimeType: application/json`).
 */
export class GeminiAiProvider implements AiProvider {
  readonly mode = 'gemini' as const;
  readonly modelName = 'gemini-2.5-flash';

  constructor(private readonly apiKey: string) {}

  private async callGeminiJson(promptText: string): Promise<unknown> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.modelName}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      }),
    });

    if (res.status === 429) {
      throw new AiProviderError('RATE_LIMITED', 'Gemini API free-tier rate limit exceeded');
    }
    if (!res.ok) {
      throw new AiProviderError('PROVIDER_ERROR', `Gemini API returned HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      throw new AiProviderError('INVALID_AI_OUTPUT', 'Empty response from Gemini API');
    }
    try {
      return JSON.parse(rawText);
    } catch {
      throw new AiProviderError('INVALID_AI_OUTPUT', 'Gemini API returned non-JSON output');
    }
  }

  async generateCluster(notes: Array<{ id: string; text: string }>): Promise<AiClusterOutput> {
    const instruction = `Group these sticky notes into thematic clusters. Return JSON matching {"schemaVersion":1,"clusters":[{"title":"...","noteIds":["..."]}]}. Only use these exact noteIds:\n${JSON.stringify(notes)}`;
    const raw = await this.callGeminiJson(instruction);
    return validateClusterOutput(raw, new Set(notes.map((n) => n.id)));
  }

  async generateDiagram(prompt: string): Promise<AiDiagramOutput> {
    const instruction = `Create a clean architecture or flow diagram for "${prompt}". Return JSON matching {"schemaVersion":1,"nodes":[{"key":"k1","type":"rect|ellipse|text","label":"...","col":0,"row":0}],"edges":[{"from":"k1","to":"k2","label":"optional"}]}. Keep col 0..4 and row 0..4.`;
    const raw = await this.callGeminiJson(instruction);
    return validateDiagramOutput(raw);
  }

  async generateSummary(objects: CanvasObject[]): Promise<AiSummaryOutput> {
    const items = objects
      .slice(0, 80)
      .map((o) => ({ type: o.type, text: o.type === 'frame' ? o.title : o.text }));
    const corpus = items.map((i) => i.text).join('\n');
    const instruction = `Summarize this whiteboard strictly from its content without inventing owners or deadlines. Return JSON matching {"schemaVersion":1,"summary":"...","themes":["..."],"decisions":["..."],"actionItems":[{"text":"...","owner":null}]}. Content:\n${JSON.stringify(items)}`;
    const raw = await this.callGeminiJson(instruction);
    return validateSummaryOutput(raw, corpus);
  }
}

export function resolveAiProvider(env: {
  AI_PROVIDER?: string;
  GEMINI_API_KEY?: string;
}): AiProvider {
  if (env.AI_PROVIDER === 'gemini' && env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length > 0) {
    return new GeminiAiProvider(env.GEMINI_API_KEY.trim());
  }
  return new StubAiProvider();
}
