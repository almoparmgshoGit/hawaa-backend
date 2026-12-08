import Anthropic from '@anthropic-ai/sdk';
import { type Content, GoogleGenAI, ThinkingLevel } from '@google/genai';
import OpenAI from 'openai';

/**
 * One interface over the three AI providers the platform owner can pick from the dashboard
 * (إعدادات المنصة › مساعدة حواء الذكية). Each adapter runs the whole tool loop of one customer message
 * and returns the final text; tools always run on this server (the providers never reach the database).
 */

export const AI_PROVIDERS = ['anthropic', 'openai', 'gemini'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const PROVIDER_LABEL: Record<AiProvider, string> = { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini' };

/** A tool the model may call: JSON Schema parameters, run by `exec`. */
export type ToolDef = { name: string; description: string; parameters: Record<string, unknown> };
export type Turn = { role: 'user' | 'assistant'; text: string };

export type RunArgs = {
  apiKey: string;
  model: string;
  /** Fixed instructions (cacheable). */
  system: string;
  /** Per-request facts: date, city, her name. */
  context: string;
  /** Text-only conversation, starts with a user turn, roles alternate. */
  history: Turn[];
  tools: ToolDef[];
  exec: (name: string, input: unknown) => Promise<unknown>;
};

export type RunResult = { text: string; inputTokens: number; outputTokens: number; refused?: boolean };

/** Tool round trips per message — a normal answer needs 1–3. */
const MAX_STEPS = 6;
const MAX_OUTPUT_TOKENS = 4000;
const TIMEOUT_MS = 60_000;
/** Retries of a busy / overloaded provider (429, 5xx) per call. */
const RETRIES = 2;
const GEMINI_CALL_TIMEOUT_MS = 25_000;

/** The key was refused / the model is unknown / anything else. Never carries the key. */
export class ProviderError extends Error {
  constructor(
    readonly reason: 'invalid_key' | 'model_not_found' | 'rate_limited' | 'unreachable',
    message: string,
  ) {
    super(message);
  }
}

/** All three SDKs put the HTTP status on `status` (Gemini's ApiError too). */
export function toProviderError(error: unknown): ProviderError {
  const status = typeof error === 'object' && error && 'status' in error ? Number((error as { status: unknown }).status) : 0;
  const message = error instanceof Error ? error.message : String(error);
  // Gemini answers an invalid key with 400 API_KEY_INVALID.
  if (status === 401 || status === 403 || /API_KEY_INVALID|invalid api key|invalid x-api-key/i.test(message)) return new ProviderError('invalid_key', message);
  if (status === 404) return new ProviderError('model_not_found', message);
  if (status === 429) return new ProviderError('rate_limited', message);
  return new ProviderError('unreachable', message);
}

const json = (v: unknown) => JSON.stringify(v ?? null);

// ── Claude (Anthropic) ─────────────────────────────────────────

/** Models whose refusals can be re-run on another model by the API itself (server-side fallbacks). */
const CLAUDE_FALLBACK = /^claude-(opus-5|fable-5|sonnet-5-5)/;

async function runClaude(a: RunArgs): Promise<RunResult> {
  const client = new Anthropic({ apiKey: a.apiKey, timeout: TIMEOUT_MS, maxRetries: RETRIES });
  const messages: Anthropic.Beta.BetaMessageParam[] = a.history.map((t) => ({ role: t.role, content: t.text }));
  const tools: Anthropic.Beta.BetaTool[] = a.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema,
  }));
  let inputTokens = 0;
  let outputTokens = 0;
  const said = new Said();

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await client.beta.messages.create({
      model: a.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      // The fixed instructions first (cached), then today's facts.
      system: [
        { type: 'text', text: a.system, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: a.context },
      ],
      tools,
      messages,
      ...(CLAUDE_FALLBACK.test(a.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    });
    inputTokens += res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    outputTokens += res.usage.output_tokens;

    if (res.stop_reason === 'refusal') return { text: '', inputTokens, outputTokens, refused: true };
    const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (res.stop_reason !== 'tool_use' || !calls.length) {
      return { text: said.add(res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')), inputTokens, outputTokens };
    }
    said.push(res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''));
    // The assistant turn goes back unchanged (thinking blocks included), then every result in ONE user message.
    messages.push({ role: 'assistant', content: res.content });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const call of calls) {
      try {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: json(await a.exec(call.name, call.input)) });
      } catch (error) {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: toolErrorText(error), is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
  }
  return { text: said.add(''), inputTokens, outputTokens };
}

// ── ChatGPT (OpenAI) ───────────────────────────────────────────

async function runOpenAI(a: RunArgs): Promise<RunResult> {
  const client = new OpenAI({ apiKey: a.apiKey, timeout: TIMEOUT_MS, maxRetries: RETRIES });
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: `${a.system}\n\n${a.context}` },
    ...a.history.map((t): OpenAI.Chat.ChatCompletionMessageParam => ({ role: t.role, content: t.text })),
  ];
  const tools: OpenAI.Chat.ChatCompletionTool[] = a.tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  let inputTokens = 0;
  let outputTokens = 0;
  const said = new Said();

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await client.chat.completions.create({ model: a.model, messages, tools, max_completion_tokens: MAX_OUTPUT_TOKENS });
    inputTokens += res.usage?.prompt_tokens ?? 0;
    outputTokens += res.usage?.completion_tokens ?? 0;
    const msg = res.choices[0]?.message;
    if (!msg) return { text: '', inputTokens, outputTokens };
    if (msg.refusal) return { text: '', inputTokens, outputTokens, refused: true };

    const calls = (msg.tool_calls ?? []).filter((c) => c.type === 'function');
    if (!calls.length) return { text: said.add(msg.content ?? ''), inputTokens, outputTokens };
    said.push(msg.content ?? '');

    messages.push(msg);
    for (const call of calls) {
      let content: string;
      try {
        content = json(await a.exec(call.function.name, JSON.parse(call.function.arguments || '{}')));
      } catch (error) {
        content = toolErrorText(error);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content });
    }
  }
  return { text: said.add(''), inputTokens, outputTokens };
}

// ── Gemini (Google) ────────────────────────────────────────────

/** The Gemini SDK doesn't retry: "high demand" (503), 500 and 429 are usually gone a second later. */
async function retryBusy<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const status = typeof error === 'object' && error && 'status' in error ? Number((error as { status: unknown }).status) : 0;
      const timedOut = error instanceof Error && (error.name === 'AbortError' || /timed? ?out|aborted/i.test(error.message));
      if (attempt >= RETRIES || !(timedOut || [429, 500, 503].includes(status))) throw error;
      await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
    }
  }
}

async function runGemini(a: RunArgs): Promise<RunResult> {
  // Shorter per call than the others: a stuck call is retried instead of eating the whole wait.
  const ai = new GoogleGenAI({ apiKey: a.apiKey, httpOptions: { timeout: GEMINI_CALL_TIMEOUT_MS } });
  const contents: Content[] = a.history.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }] }));
  const functionDeclarations = a.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters }));
  let inputTokens = 0;
  let outputTokens = 0;
  const said = new Said();

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await retryBusy(() =>
      ai.models.generateContent({
        model: a.model,
        contents,
        config: {
          systemInstruction: `${a.system}\n\n${a.context}`,
          tools: [{ functionDeclarations }],
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          // Short chat replies: less randomness (odd words), and a small thinking budget per step — unlimited
          // thinking made a 3-step answer take 20–50 s.
          temperature: 0.4,
          ...geminiThinking(a.model),
        },
      }),
    );
    inputTokens += res.usageMetadata?.promptTokenCount ?? 0;
    outputTokens += (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0);
    if (res.promptFeedback?.blockReason || res.candidates?.[0]?.finishReason === 'SAFETY') return { text: '', inputTokens, outputTokens, refused: true };

    const calls = res.functionCalls ?? [];
    const turn = res.candidates?.[0]?.content;
    if (!calls.length || !turn) return { text: said.add(res.text ?? ''), inputTokens, outputTokens };
    said.push((turn.parts ?? []).flatMap((part) => (part.text && !part.thought ? [part.text] : [])).join(''));

    // The model turn goes back unchanged (it carries thought signatures), then the answers.
    contents.push(turn);
    const parts = [];
    for (const call of calls) {
      let response: Record<string, unknown>;
      try {
        response = { result: await a.exec(call.name ?? '', call.args ?? {}) };
      } catch (error) {
        response = { error: toolErrorText(error) };
      }
      parts.push({ functionResponse: { id: call.id, name: call.name, response } });
    }
    contents.push({ role: 'user', parts });
  }
  return { text: said.add(''), inputTokens, outputTokens };
}

/** What the model reads when a tool fails — short, no stack traces. */
export const toolErrorText = (error: unknown) =>
  `error: ${error instanceof ToolInputError ? error.message : 'the tool failed, answer without it or ask her to try again'}`;

/** Thrown by a tool on bad input — its message goes back to the model so it can correct the call. */
export class ToolInputError extends Error {}

export async function runAssistant(provider: AiProvider, args: RunArgs): Promise<RunResult> {
  try {
    if (provider === 'anthropic') return await runClaude(args);
    if (provider === 'openai') return await runOpenAI(args);
    return await runGemini(args);
  } catch (error) {
    throw toProviderError(error);
  }
}

// ── Model lists (the dashboard's model picker, and the connection test) ──

export type ModelInfo = { id: string; name: string };

/** OpenAI lists every model (audio, images, embeddings…) — keep the chat ones. */
const OPENAI_CHAT = /^(gpt-|o\d|chatgpt-)/;
const OPENAI_NOT_CHAT = /(audio|realtime|tts|transcribe|image|embedding|search|moderation|instruct|codex)/;

export async function listModels(provider: AiProvider, apiKey: string): Promise<ModelInfo[]> {
  try {
    const out: ModelInfo[] = [];
    if (provider === 'anthropic') {
      const client = new Anthropic({ apiKey, timeout: 20_000, maxRetries: 1 });
      for await (const m of client.models.list()) out.push({ id: m.id, name: m.display_name });
    } else if (provider === 'openai') {
      const client = new OpenAI({ apiKey, timeout: 20_000, maxRetries: 1 });
      for await (const m of client.models.list()) if (OPENAI_CHAT.test(m.id) && !OPENAI_NOT_CHAT.test(m.id)) out.push({ id: m.id, name: m.id });
      out.sort((x, y) => y.id.localeCompare(x.id));
    } else {
      const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 20_000 } });
      for await (const m of await ai.models.list()) {
        const id = (m.name ?? '').replace(/^models\//, '');
        if (id && m.supportedActions?.includes('generateContent') && id.startsWith('gemini') && !/(image|tts|embedding|audio|live|banana|robotics|computer-use)/.test(id)) {
          out.push({ id, name: m.displayName ?? id });
        }
      }
    }
    return out.slice(0, 200);
  } catch (error) {
    throw toProviderError(error);
  }
}

/** Thinking kept small for a chat: 2.5 models take a token budget, Gemini 3 a level. Other models: their default. */
function geminiThinking(model: string) {
  if (/gemini-2\.5-(flash|flash-lite)/.test(model)) return { thinkingConfig: { thinkingBudget: 512 } };
  if (/gemini-2\.5-pro/.test(model)) return { thinkingConfig: { thinkingBudget: 1024 } };
  if (/gemini-3/.test(model)) return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  return {};
}

/** Text the model writes next to its tool calls ("لقيت لك…") + its final text: one reply, nothing dropped. */
class Said {
  private readonly parts: string[] = [];
  push(text: string) {
    const t = text.trim();
    if (!t) return;
    // Models often say it next to the tool call and again in the final answer: keep one copy.
    const key = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 40);
    const dup = this.parts.findIndex((p) => p.includes(t) || t.includes(p) || key(p) === key(t));
    if (dup === -1) this.parts.push(t);
    else if (t.length > this.parts[dup].length) this.parts[dup] = t;
  }
  add(final: string) {
    this.push(final);
    return this.parts.join('\n\n');
  }
}
