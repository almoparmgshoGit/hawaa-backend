import { Injectable, Logger } from '@nestjs/common';

import { decrypt, encrypt } from '../common/crypto.js';
import { badRequest, serviceUnavailable, tooMany } from '../common/errors.js';
import { utcToRiyadh } from '../common/time.js';
import { ExpertsService } from '../experts/experts.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  type AssistantConfig,
  assistantConfigSchema,
  bannedEmojiPattern,
  buildSystem,
  DEFAULT_CONFIG,
  enabledTools,
  readConfig,
  TOOL_GROUPS,
} from './assistant.config.js';
import { type AssistantActions, createToolbox, TOOL_DEFS, WEEKDAYS, type ExpertCard } from './assistant.tools.js';
import { AI_PROVIDERS, type AiProvider, listModels, type ModelInfo, PROVIDER_LABEL, ProviderError, runAssistant, type Turn } from './providers.js';

export const ASSISTANT_OFF = () => serviceUnavailable('assistant_off', 'المساعدة الذكية غير متاحة حالياً');
const ASSISTANT_FAILED = (busy = false) =>
  serviceUnavailable('assistant_failed', busy ? 'عليّ ضغط الحين جربي بعد دقيقة' : 'الرد تأخر شوي من عندنا جربي مرة ثانية');

/** Conversation the server accepts from the app: text only, the last turns. */
export const MAX_TURNS = 20;
export const MAX_TEXT = 1000;
export type ChatTurn = Turn & { experts?: { id: string; categoryId: string }[] };

export type AiStatus = Awaited<ReturnType<AssistantService['status']>>;
export type AiPatch = {
  enabled?: boolean;
  provider?: AiProvider;
  model?: string;
  dailyLimit?: number;
  /** A new key for `keyProvider` (default: the chosen provider). */
  apiKey?: string;
  keyProvider?: AiProvider;
  /** Removes that provider's key (turns the assistant off if it was the active one). */
  clearKeyFor?: AiProvider;
};

const today = () => utcToRiyadh(new Date()).date;
/** The live config is re-read at most this often (another API instance may have saved a new one). */
const CONFIG_TTL_MS = 30_000;

export type ChatResult = { reply: string; experts: ExpertCard[]; actions: AssistantActions; remaining: number };

@Injectable()
export class AssistantService {
  private readonly logger = new Logger('Assistant');

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly experts: ExpertsService,
  ) {}

  /** The provider + model + key in use, or null when the assistant is off / not fully set up. */
  private async active(evenIfOff = false) {
    const s = await this.settings.get();
    if ((!s.aiEnabled && !evenIfOff) || !s.aiProvider || !s.aiModel) return null;
    const key = await this.prisma.aiProviderKey.findUnique({ where: { provider: s.aiProvider } });
    if (!key) return null;
    return { provider: s.aiProvider as AiProvider, model: s.aiModel, apiKey: decrypt(key.keyEnc), dailyLimit: s.aiDailyLimit };
  }

  // ── Editable setup (لوحة التحكم › مساعدة حواء) ──

  private cached: { at: number; config: AssistantConfig; versionId: string | null } | null = null;

  /** The live config: the newest version, or the defaults when none was saved. */
  async config() {
    if (this.cached && Date.now() - this.cached.at < CONFIG_TTL_MS) return this.cached;
    const row = await this.prisma.aiConfigVersion.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true, config: true } });
    this.cached = { at: Date.now(), config: row ? readConfig(row.config) : DEFAULT_CONFIG, versionId: row?.id ?? null };
    return this.cached;
  }

  /** For the dashboard: the config, the tool groups to switch, and the default (for «استرجاع الافتراضي»). */
  async configView() {
    const { config, versionId } = await this.config();
    return { config, versionId, defaults: DEFAULT_CONFIG, toolGroups: TOOL_GROUPS.map(({ key, label, description }) => ({ key, label, description })) };
  }

  async saveConfig(input: unknown, admin: { id: string; name: string | null }, note?: string) {
    const config = assistantConfigSchema.parse(input);
    await this.prisma.aiConfigVersion.create({ data: { config, note: note ?? null, adminId: admin.id, adminName: admin.name } });
    this.cached = null;
    return this.configView();
  }

  async versions() {
    const rows = await this.prisma.aiConfigVersion.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, note: true, adminName: true, createdAt: true, config: true },
    });
    return rows.map((r, i) => ({ id: r.id, note: r.note, adminName: r.adminName, createdAt: r.createdAt, live: i === 0, config: readConfig(r.config) }));
  }

  /** Restoring copies the old version as the newest (the history stays complete). */
  async restore(versionId: string | 'default', admin: { id: string; name: string | null }) {
    if (versionId === 'default') return this.saveConfig(DEFAULT_CONFIG, admin, 'استرجاع الإعدادات الافتراضية');
    const row = await this.prisma.aiConfigVersion.findUnique({ where: { id: versionId }, select: { config: true, createdAt: true } });
    if (!row) throw badRequest('version_not_found', 'النسخة غير موجودة');
    return this.saveConfig(readConfig(row.config), admin, `استرجاع نسخة ${utcToRiyadh(row.createdAt).date} ${utcToRiyadh(row.createdAt).slot}`);
  }

  /** For GET /app-config: what the chat screen shows before she writes. */
  async publicConfig() {
    const { config } = await this.config();
    return { name: config.name, greeting: config.greeting, chips: config.chips };
  }

  /** For GET /app-config: the app uses AI only when this is true (otherwise its simple suggestions). */
  async isLive() {
    const s = await this.settings.get();
    if (!s.aiEnabled || !s.aiProvider || !s.aiModel) return false;
    return (await this.prisma.aiProviderKey.count({ where: { provider: s.aiProvider } })) > 0;
  }

  // ── Customer chat ──

  async chat(userId: string, turns: ChatTurn[], cityId?: string): Promise<ChatResult> {
    const ai = await this.active();
    if (!ai) throw ASSISTANT_OFF();

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, cityId: true } });

    // Count the message first, atomically: two requests at once can't both pass the limit.
    const day = today();
    const counted = await this.prisma.$executeRaw`
      INSERT INTO "AssistantUsage" ("userId", "day", "messages") VALUES (${userId}::uuid, ${day}, 1)
      ON CONFLICT ("userId", "day") DO UPDATE SET "messages" = "AssistantUsage"."messages" + 1
      WHERE "AssistantUsage"."messages" < ${ai.dailyLimit}`;
    if (counted === 0) throw tooMany('assistant_limit', 'وصلتِ للحد اليومي من الرسائل مع المساعدة، تقدرين ترجعين بكرة 🌸');

    try {
      const { config } = await this.config();
      const r = await this.answer(ai, config, turns, { userId, firstName: user?.firstName ?? null, cityId: cityId ?? user?.cityId ?? null });
      const usage = await this.prisma.assistantUsage.update({
        where: { userId_day: { userId, day } },
        data: { inputTokens: { increment: r.inputTokens }, outputTokens: { increment: r.outputTokens } },
        select: { messages: true },
      });
      return { reply: r.reply, experts: r.experts, actions: r.actions, remaining: Math.max(0, ai.dailyLimit - usage.messages) };
    } catch (error) {
      // A failed answer doesn't use up one of her messages.
      await this.prisma.assistantUsage.update({ where: { userId_day: { userId, day } }, data: { messages: { decrement: 1 } } }).catch(() => undefined);
      throw this.failed(ai, error);
    }
  }

  /**
   * «جرّبي المساعدة» in the dashboard: a draft config (unsaved) or the live one, as a customer in `cityId` with no
   * account (her bookings / points aren't there). Not counted in usage. Works while the assistant is switched off.
   */
  async preview(turns: ChatTurn[], cityId: string | undefined, draft?: unknown) {
    const ai = await this.active(true);
    if (!ai) throw badRequest('assistant_incomplete', 'اختاري المزوّد والموديل وأضيفي المفتاح أولاً');
    const config = draft === undefined ? (await this.config()).config : assistantConfigSchema.parse(draft);
    try {
      const r = await this.answer(ai, config, turns, { userId: null, firstName: null, cityId: cityId ?? null });
      return { reply: r.reply, experts: r.experts, actions: r.actions, tools: r.tools, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    } catch (error) {
      throw this.failed(ai, error);
    }
  }

  private failed(ai: { provider: AiProvider; model: string }, error: unknown) {
    if (!(error instanceof ProviderError) && error instanceof Error && 'getStatus' in error) return error;
    const reason = error instanceof ProviderError ? error.reason : 'error';
    this.logger.error(`${PROVIDER_LABEL[ai.provider]} (${ai.model}) failed [${reason}]: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
    // The provider's limit / high demand: she should wait a minute, not retry at once.
    return ASSISTANT_FAILED(reason === 'rate_limited' || (reason === 'unreachable' && /high demand|overloaded|503|529/i.test(String(error))));
  }

  private async answer(
    ai: { provider: AiProvider; model: string; apiKey: string },
    config: AssistantConfig,
    turns: ChatTurn[],
    who: { userId: string | null; firstName: string | null; cityId: string | null },
  ) {
    const city = who.cityId
      ? await this.prisma.city.findFirst({ where: { id: who.cityId, enabled: true, region: { enabled: true } }, select: { id: true, nameAr: true } })
      : null;
    const tools = enabledTools(config);
    // No support number in the settings → no WhatsApp button to offer (the guide points to «المساعدة والدعم»).
    if (!(await this.settings.get()).supportWhatsapp) tools.delete('contact_support');
    const day = today();
    const categories = await this.prisma.category.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, nameAr: true } });
    // How many bookable experts each category has in HER city: the model must not offer an empty one.
    const counts = city
      ? await Promise.all(categories.map((c) => this.experts.list({ page: 1, pageSize: 1, category: c.id, city: city.id }).then((r) => r.total, () => null)))
      : categories.map(() => null);
    const toolbox = createToolbox({ prisma: this.prisma, experts: this.experts, settings: this.settings }, city?.id ?? null, who.userId, tools);
    // Cards shown earlier in the chat (newest last): the model knows who they are and may show them again.
    const recent = turns.slice(-MAX_TURNS);
    const shown = tools.has('show_experts') ? await toolbox.preload(recent.flatMap((t) => (t.role === 'assistant' ? (t.experts ?? []) : []))) : [];
    const context = [
      `تاريخ اليوم (بتوقيت الرياض): ${day}، يوم ${WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]}. الساعة الآن ${utcToRiyadh(new Date()).slot}. الأيام الجاية: ${[1, 2, 3, 4, 5, 6].map((n) => { const d = new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000); return `${WEEKDAYS[d.getUTCDay()]} ${d.toISOString().slice(0, 10)}`; }).join('، ')}.`,
      city ? `مدينة العميلة: ${city.nameAr}.` : 'لم تحدد العميلة مدينتها بعد.',
      who.firstName ? `اسم العميلة: ${who.firstName}.` : '',
      writesEnglish(turns.at(-1)?.text ?? '')
        ? 'IMPORTANT: her last message is in English — write your whole reply in simple, friendly English (no Arabic), and still use the tools to help her.'
        : '',
      categories.length
        ? `الأقسام (categoryId: الاسم${city ? ' — عدد الخبيرات في مدينتها' : ''}): ${categories.map((c, i) => `${c.id}: ${c.nameAr}${counts[i] === null ? '' : counts[i] ? ` — ${counts[i]}` : ' — لا توجد خبيرات في مدينتها حالياً'}`).join('، ')}. لا يوجد قسم غير هذه (لا مكياج ولا غيره إن لم يُذكر هنا).`
        : '',
      shown.length
        ? `خبيرات ظهرت بطاقاتهن في المحادثة (الأحدث آخراً) — استعملي معرّفاتهن مباشرة بدون بحث جديد: ${shown.map((e) => `${e.displayName} (expertId=${e.id}, categoryId=${e.categoryId}, التقييم ${e.rating ?? 'لا يوجد'} من ${e.ratingCount})`).join('، ')}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    const used: string[] = [];
    const r = await runAssistant(ai.provider, {
      apiKey: ai.apiKey,
      model: ai.model,
      system: buildSystem(config, tools),
      context,
      history: normalize(recent),
      tools: TOOL_DEFS.filter((t) => tools.has(t.name)),
      exec: (name, input) => {
        used.push(name);
        this.logger.debug(`tool ${name} ${JSON.stringify(input).slice(0, 200)}`);
        return toolbox.exec(name, input);
      },
    });
    if (!r.refused && tools.has('show_experts')) toolbox.attachNamed(r.text);
    const reply = r.refused
      ? 'عذراً، ما أقدر أساعدك في هذا، بس أقدر أساعدك في أي شي يخص حواء أو الجمال 💄'
      : humanize(r.text, bannedEmojiPattern(config)) ||
        (toolbox.actions.bookings.length
          ? 'جهزت لك الموعد ✨ اضغطي «أضيفي للسلة» تحت وكملي العنوان والدفع'
          : toolbox.cards.length
            ? 'هذي الخبيرات المناسبة لطلبك ✨ افتحي ملف اللي تعجبك واختاري الخدمة والموعد'
            : 'ممكن توضحين لي أكثر وش تحتاجين؟ 😊');
    return { reply, experts: toolbox.cards, actions: toolbox.actions, tools: used, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
  }

  // ── Dashboard (owner only — the controller checks it) ──

  /** Never the keys: which providers have one, and its last 4 characters. */
  async status() {
    const s = await this.settings.get();
    const [keys, usage] = await Promise.all([
      this.prisma.aiProviderKey.findMany({ select: { provider: true, keyLast4: true, updatedAt: true } }),
      this.prisma.assistantUsage.aggregate({ where: { day: today() }, _sum: { messages: true, inputTokens: true, outputTokens: true }, _count: { _all: true } }),
    ]);
    const keyOf = (p: AiProvider) => keys.find((k) => k.provider === p);
    const activeKey = s.aiProvider ? keyOf(s.aiProvider as AiProvider) : undefined;
    return {
      enabled: s.aiEnabled,
      provider: (s.aiProvider as AiProvider | null) ?? null,
      model: s.aiModel,
      dailyLimit: s.aiDailyLimit,
      /** On, with a provider, model and key → customers get AI answers. */
      live: s.aiEnabled && !!s.aiModel && !!activeKey,
      keys: Object.fromEntries(
        AI_PROVIDERS.map((p) => [p, { set: !!keyOf(p), last4: keyOf(p)?.keyLast4 ?? null, updatedAt: keyOf(p)?.updatedAt ?? null }]),
      ) as Record<AiProvider, { set: boolean; last4: string | null; updatedAt: Date | null }>,
      today: {
        messages: usage._sum.messages ?? 0,
        customers: usage._count._all,
        inputTokens: usage._sum.inputTokens ?? 0,
        outputTokens: usage._sum.outputTokens ?? 0,
      },
    };
  }

  async update(patch: AiPatch) {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

      if (patch.clearKeyFor) await tx.aiProviderKey.deleteMany({ where: { provider: patch.clearKeyFor } });
      if (patch.apiKey) {
        const provider = patch.keyProvider ?? patch.provider ?? (current.aiProvider as AiProvider | null);
        if (!provider) throw badRequest('provider_required', 'اختاري المزوّد أولاً');
        const data = { keyEnc: encrypt(patch.apiKey), keyLast4: patch.apiKey.slice(-4) };
        await tx.aiProviderKey.upsert({ where: { provider }, update: data, create: { provider, ...data } });
      }

      const provider = patch.provider ?? (current.aiProvider as AiProvider | null);
      // Switching provider drops the old model id (it belongs to the other provider) unless a new one is given.
      const model = patch.model ?? (patch.provider && patch.provider !== current.aiProvider ? null : current.aiModel);
      let enabled = patch.enabled ?? current.aiEnabled;
      const hasKey = provider ? (await tx.aiProviderKey.count({ where: { provider } })) > 0 : false;
      if (enabled && (!provider || !model || !hasKey)) {
        // Turning it on needs everything; a removed key / provider switch turns it off instead of failing.
        if (patch.enabled) throw badRequest('assistant_incomplete', 'اختاري المزوّد والموديل وأضيفي المفتاح قبل التفعيل');
        enabled = false;
      }
      await tx.platformSettings.update({
        where: { id: 1 },
        data: { aiProvider: provider, aiModel: model, aiEnabled: enabled, ...(patch.dailyLimit !== undefined && { aiDailyLimit: patch.dailyLimit }) },
      });
    });
    this.settings.invalidate();
    return this.status();
  }

  /** «اختبار الربط» + the model picker: the provider's models with the saved key. */
  async models(provider: AiProvider): Promise<{ ok: true; models: ModelInfo[] } | { ok: false; reason: 'no_key' | ProviderError['reason'] }> {
    const key = await this.prisma.aiProviderKey.findUnique({ where: { provider } });
    if (!key) return { ok: false, reason: 'no_key' };
    try {
      return { ok: true, models: await listModels(provider, decrypt(key.keyEnc)) };
    } catch (error) {
      const reason = error instanceof ProviderError ? error.reason : 'unreachable';
      this.logger.warn(`${PROVIDER_LABEL[provider]} model list failed [${reason}]`);
      return { ok: false, reason };
    }
  }
}

/** Chat-style text: no Markdown, bullets or "1." numbering at line starts (the prompt asks for it; this enforces it). */
function humanize(text: string, banned: RegExp | null) {
  return (banned ? text.replace(banned, '') : text)
    .replace(/\[[^\]\n]*(?:expertId|categoryId|بطاقات)[^\]\n]*\]/g, '')
    .replace(/\(?\b(?:expertId|serviceId|categoryId)\s*[=:]\s*[\w-]+\)?/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\*\*|__|`/g, '')
    // The owner never wants 🙏, whatever the dashboard's banned list says.
    .replace(/\s*🙏[\u{1F3FB}-\u{1F3FF}]?/gu, '')
    .replace(/^[\s()[\]]+$/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*•▪◦]|\d{1,2}[.)-]|[٠-٩]{1,2}[.)-])\s+/gm, '')
    // Quality claims the data doesn't make (the prompt forbids them; models still slip): "خبيرة أظافر ممتازة" →
    // "خبيرة أظافر", "وشغلها يجنن" → "". Quotes of reviews don't take these shapes.
    .replace(/(خبير(?:ة|ات|تنا)(?:\s+(?!و)[\p{L}]+){0,2}?)\s+(?:ممتاز(?:ة|ات)?|شاطر(?:ة|ات)|مبدع(?:ة|ات)|محترف(?:ة|ات)|رائع(?:ة|ات)|حلو(?:ة|ات)|موثوق(?:ة|ات)|رهيب(?:ة|ات)|خطير(?:ة|ات))(?=[\s،,.!؟?✨💕💅]|$)/gu, '$1')
    .replace(/\s*و?(?:شغلها|شغلهم|أعمالها)\s+(?:يجنن|تجنن|خيال|خيالي|رهيب|يهبل|تهبل)/gu, '')
    .replace(/\b(?:amazing|excellent|talented|awesome)\s+(?=(?:nail\s+|hair\s+|makeup\s+)?(?:expert|artist|specialist))/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Her message is mostly Latin letters → she wrote in English (the prompt alone didn't switch the reply language). */
function writesEnglish(text: string) {
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const arabic = (text.match(/[؀-ۿ]/g) ?? []).length;
  return latin >= 6 && latin > arabic * 2;
}

/** Starts with her message, alternates roles (merges repeats), last MAX_TURNS turns. */
function normalize(turns: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const t of turns.slice(-MAX_TURNS)) {
    const text = t.text.trim();
    if (!text) continue;
    if (!out.length && t.role !== 'user') continue;
    const last = out[out.length - 1];
    if (last?.role === t.role) last.text += `\n${text}`;
    else out.push({ role: t.role, text });
  }
  return out;
}
