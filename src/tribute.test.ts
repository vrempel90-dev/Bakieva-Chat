import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Update } from "grammy/types";
import { createBot } from "./bot.js";
import { c } from "./i18n.js";

const db = vi.hoisted(() => ({
  ensureUser: vi.fn(), getPaidChatId: vi.fn(async () => 0),
  getUserLanguage: vi.fn(async () => "ru"), getSetting: vi.fn(async (_key, fallback) => fallback),
  getActiveSubscription: vi.fn(), getPaidChannelId: vi.fn(async () => -101),
  getPaidMainChatId: vi.fn(async () => -102), isSubscriptionActive: vi.fn(),
  approvePayment: vi.fn(), rejectPayment: vi.fn(), setSetting: vi.fn(),
  beginPlanPaymentSession: vi.fn(), getPendingPaymentForUser: vi.fn(),
  pool: { query: vi.fn(async () => ({ rowCount: 0 })) }
}));
vi.mock("./db.js", () => db);
vi.mock("./config.js", () => ({ config: {
  BOT_TOKEN: "123:fake-token", SUPPORT_PHONE: "+77000000001", adminIds: new Set([111])
} }));
// No network requests or AI credentials are used by these Telegram tests.
vi.mock("./ai_chef.js", () => ({ askAiChef: vi.fn(), isLikelyChefQuestion: () => false }));
vi.mock("./whatsapp.js", () => ({ registerWhatsAppHandlers: vi.fn(), promptForWhatsApp: vi.fn() }));

const tribute = "https://t.me/tribute/app?startapp=s1a2A";
const support = "https://wa.me/77000000001";
type Button = { text: string; callback_data?: string; url?: string };
function fixture(id = 123) {
  const bot = createBot();
  const user = { id, is_bot: false, first_name: "Client" };
  const chat = { id, type: "private" as const, first_name: user.first_name };
  bot.botInfo = { id: 42, is_bot: true, first_name: "Test", username: "test_bot" } as typeof bot.botInfo;
  const methods: string[] = [];
  const sent: { text: string; buttons: Button[] }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    methods.push(method);
    if (method === "sendMessage") {
      const message = payload as { text: string; reply_markup?: { inline_keyboard: Button[][] } };
      sent.push({ text: message.text, buttons: message.reply_markup?.inline_keyboard.flat() ?? [] });
    }
    return { ok: true, result: true } as any;
  });
  const document = { file_id: "pdf", file_unique_id: "file", mime_type: "application/pdf" };
  const msg = { message_id: 1, from: user, chat, date: 1 };
  let seq = 0;
  const update = async (event: object) => {
    await bot.handleUpdate({ update_id: ++seq, ...event } as Update);
    return sent.at(-1)!;
  };
  return {
    methods, sent,
    command: (text: string) => update({ message: { ...msg, text,
      entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } }),
    callback: (data: string, hasFile = false) => update({ callback_query: {
      id: "test", from: user, chat_instance: "instance", data,
      message: { ...msg, ...(hasFile ? { document } : { text: "Menu" }) }
    }}),
    document: () => update({ message: { ...msg, document } }),
    join: (creator?: number) => update({ chat_join_request: {
      chat: { type: "channel", id: -101 }, from: user, date: 1, user_chat_id: user.id,
      invite_link: creator ? { creator: { id: creator }, invite_link: "https://t.me/+test" } : undefined
    }})
  };
}

describe("Tribute checkout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.getUserLanguage.mockResolvedValue("ru");
  });
  for (const lang of ["ru", "kk"] as const) {
    it(`offers one checkout, WhatsApp and the full cancellation guide in ${lang}`, async () => {
      const f = fixture();
      db.getUserLanguage.mockResolvedValue(lang);
      const menu = await f.command("/menu");
      expect(menu.buttons.filter(b => b.callback_data?.startsWith("menu:pay"))).toEqual([
        { text: lang === "ru" ? "🌍 Оплата для всех стран" : "🌍 Барлық елдер үшін төлем", callback_data: "menu:pay" }
      ]);
      expect(menu.buttons.some(b => b.url === support)).toBe(true);
      const pay = await f.callback("menu:pay");
      expect(pay.buttons.map(b => b.url).filter(Boolean)).toEqual([tribute, support]);
      expect(pay.buttons.some(b => b.callback_data === "faq:13")).toBe(true);
      expect((await f.callback("menu:faq")).buttons).toContainEqual(
        expect.objectContaining({ callback_data: "faq:13" }));
      const guide = await f.callback("faq:13");
      expect(guide.text).toBe(c(lang).cancelGuide);
      expect(guide.text.match(/^[1-5]\. /gm)).toHaveLength(5);
      expect(guide.text).toContain("BAKIEVA CHAT");
      expect(guide.buttons.some(b => b.url === "https://t.me/Tribute")).toBe(true);
      expect((await f.callback("menu:main")).buttons).toEqual(menu.buttons);
      expect(JSON.stringify(f.sent)).not.toMatch(/kaspi|₸|другие страны|басқа елдер/i);
    });
  }
  it.each(["menu:pay:kz", "menu:pay:cis", "pay:start", "pay:plan:monthly", "pay:plan:six_months",
    "pay:plan:five_months", "pay:plan:legacy_monthly"])("redirects old %s to Tribute", async key => {
    const pay = await fixture().callback(key);
    expect(pay.buttons[0].url).toBe(tribute);
    expect(db.beginPlanPaymentSession).not.toHaveBeenCalled();
  });
  it.each(["legacy2026", "legacy5000", "old5k_sample"])("handles old start payload %s", async payload => {
    expect((await fixture().command("/start " + payload)).buttons[0].url).toBe(tribute);
  });
  it("shows the configured contact and avoids a second payment for external subscribers", async () => {
    const f = fixture();
    expect((await f.command("/help")).text).toContain("+77000000001");
    const access = await f.command("/access");
    expect(access.text).toContain("@Tribute");
    expect(access.buttons[0].url).toBe(support);
    expect(JSON.stringify(access)).not.toContain(tribute);
  });
  it("does not redisplay retired checkout instructions in stored descriptions", async () => {
    db.getSetting.mockResolvedValueOnce("Раньше оплатить можно было через Kaspi");
    const about = await fixture().callback("menu:about");
    expect(about.text).toContain("Tribute");
    expect(about.text).not.toContain("Kaspi");
  });
  it("never downloads a receipt or asks a past payer to pay again", async () => {
    const f = fixture();
    for (const result of [await f.callback("pay:verify"), await f.callback("pay:claim"), await f.document()]) {
      expect(result.text).toContain("Повторно оплачивать не нужно");
      expect(result.buttons[0].url).toBe(support);
      expect(JSON.stringify(result)).not.toContain(tribute);
    }
    expect(f.methods).not.toContain("getFile");
    expect(db.getPendingPaymentForUser).not.toHaveBeenCalled();
    expect(db.approvePayment).not.toHaveBeenCalled();
  });
  it("leaves old administrator decisions restricted", async () => {
    const f = fixture();
    await f.callback("pay:approve:9", true);
    await f.callback("pay:reject:9", true);
    expect(db.approvePayment).not.toHaveBeenCalled();
    expect(db.rejectPayment).not.toHaveBeenCalled();
  });
  it("lets the admin resolve a previously uploaded receipt using its caption", async () => {
    db.rejectPayment.mockResolvedValueOnce(234);
    const f = fixture(111);
    await f.callback("pay:reject:9", true);
    expect(db.rejectPayment).toHaveBeenCalledWith(9, 111);
    expect(f.methods).toContain("editMessageCaption");
    expect(f.methods).not.toContain("editMessageText");
  });
  it("does not reactivate a local link via admin commands", async () => {
    const f = fixture(111);
    expect((await f.command("/kaspi_url https://example.com")).buttons[0].url).toBe(tribute);
    expect((await f.callback("panel:price")).buttons[0].url).toBe(tribute);
    expect(db.setSetting).not.toHaveBeenCalled();
  });
  it("leaves external join requests to their own provider", async () => {
    const f = fixture();
    await f.join(88);
    await f.join();
    expect(db.isSubscriptionActive).not.toHaveBeenCalled();
    expect(f.methods).toHaveLength(0);
    db.isSubscriptionActive.mockResolvedValueOnce(true);
    await f.join(42);
    expect(f.methods).toEqual(["approveChatJoinRequest"]);
  });
});
