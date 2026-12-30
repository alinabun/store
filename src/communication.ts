// Admin → Communication: the bakery's WhatsApp. The Mac (whatsapp/ in the backend repo) brings the messages in and sends the replies.
import { $, html, raw, type Raw, render } from "./lib.ts";
import { showWhatsapp } from "./inbox.ts";
import { qrSvg } from "./qr.ts";

interface Chat { chat: string; phone: string | null; name: string | null; body: string; ours: boolean; status: string; at: string; unread: number }
interface Message { id: number; ours: boolean; body: string; at: string; status: string; sent_by: string | null }
interface Link { status: string; qr: string | null; pair: boolean; seen_at: string | null; chats: Chat[] }
// deno-lint-ignore no-explicit-any
type Call = (path: string, body?: unknown) => Promise<any>;

let current = ""; // the open chat, kept when going to another tab and back; never in the address, which has their number
const drafts = new Map<string, string>();

/** The signup message our account page typed for them (rules.ts SIGNUP_ONLY_RE): an event, not something they said. */
const claimed = (m: { ours: boolean; body: string }) => {
  const code = m.ours ? null : /^\s*my alina bun code:\s*([a-z]{5}-[a-z]{5}-[a-z]{5})\s*$/i.exec(m.body);
  return code && `User claimed code: ${code[1].toLowerCase()}`;
};
const who = (c: Chat) => c.name || c.phone || "Hidden number";
const QUIET = 11 * 60_000; // the Mac checks in every 5 minutes

function linkCard(l: Link, when: (t: string | null) => string): Raw | string {
  const quiet = !l.seen_at || Date.now() - Date.parse(l.seen_at) > QUIET;
  if (quiet) {
    return html`<div class="notice warn">📵 ${l.seen_at ? html`The Mac last checked in ${when(l.seen_at)}.` : "The Mac's WhatsApp program hasn't started yet."}
      Is the Mac on? New messages come in, and replies go out, once it's back.</div>`;
  }
  if (l.status === "connected") return "";
  if (l.status === "connecting") return html`<div class="notice info">Connecting to WhatsApp…</div>`;
  if (l.status === "banned") return html`<div class="notice bad">WhatsApp has blocked this connection for now. Open WhatsApp on the bakery's phone to see why. We try again later.</div>`;
  if (l.status === "outdated") return html`<div class="notice bad">WhatsApp no longer accepts this version. The Mac's WhatsApp program needs an update.</div>`;
  if (l.qr) {
    return html`<div class="card"><h2>Link WhatsApp</h2>
      <p>On the bakery's phone: WhatsApp → Settings → Linked devices → Link a device, then scan this.</p>
      <div class="wa-qr">${raw(qrSvg(l.qr))}</div><p class="hint">The code changes every few seconds; this page keeps up.</p></div>`;
  }
  return html`<div class="card"><h2>Link WhatsApp</h2>
    <p>The bakery's WhatsApp isn't linked. Have its phone in your hand, then press the button for a code to scan.</p>
    <button type="button" id="wa-pair" ${l.pair ? "disabled" : ""}>${l.pair ? "Getting a code…" : "Show the code"}</button></div>`;
}

export async function communication(call: Call, shell: (body: Raw) => void, when: (t: string | null) => string) {
  let link: Link = await call("/admin/whatsapp");
  shell(html`<div id="wa-link" role="status"></div>
    <div class="wa">
      <div class="wa-list" aria-label="Chats"></div>
      <section class="card wa-chat" aria-label="Messages"></section>
    </div>`);
  const root = $(".wa"), list = $(".wa-list"), pane = $(".wa-chat"), top = $("#wa-link");
  let shownLink = "", shownList = "", shownLog = "", tried = "", id = "";
  const open = () => link.chats.find((c) => c.chat === current);

  function draw() {
    // Only what changed: drawing again would lose the scroll and the button being pressed.
    const card = linkCard(link, when), s = card && (card as Raw).s;
    if (s !== shownLink) {
      render(top, html`${card}`);
      shownLink = s;
      const pair = top.querySelector<HTMLButtonElement>("#wa-pair");
      if (pair) {
        pair.onclick = async () => {
          pair.disabled = true;
          try {
            await call("/admin/whatsapp-pair", {});
          } catch (e) {
            alert((e as Error).message);
          }
          await refresh();
        };
      }
    }
    const rows = html`${link.chats.map((c) => html`<button type="button" data-chat="${c.chat}" class="${c.chat === current ? "on" : ""}">
        <b>${who(c)}</b> ${c.unread ? html`<span class="unread" aria-label="${c.unread} new">${c.unread}</span>` : ""}
        <span class="last">${c.ours ? "You: " : ""}${claimed(c) ?? c.body}</span><span class="small muted">${when(c.at)}</span></button>`)}
      ${link.chats.length ? "" : html`<p class="muted">No messages yet.</p>`}`;
    if (rows.s !== shownList) {
      render(list, rows);
      shownList = rows.s;
      list.querySelectorAll<HTMLButtonElement>("[data-chat]").forEach((b) => (b.onclick = () => choose(b.dataset.chat!)));
    }
    showWhatsapp(link.chats.filter((c) => c.unread));
  }

  async function choose(chat: string) {
    current = chat;
    const c = open();
    root.classList.toggle("open", !!c);
    shownLog = "";
    draw();
    if (!c) return render(pane, html`<p class="muted">Choose a chat.</p>`);
    render(pane, html`<button type="button" class="secondary wa-back">← Chats</button>
      <h2>${who(c)}</h2><p class="small muted">${c.phone ? html`<a href="tel:${c.phone}">${c.phone}</a>` : "WhatsApp hides this person's number."}</p>
      <div class="wa-log" role="log" tabindex="0" aria-label="Messages"><p class="small">Loading messages…</p></div>
      <form class="wa-say"><label>Reply<textarea name="text" rows="2" maxlength="4000" required></textarea></label><button class="primary">Send</button></form>
      <div class="notice bad" role="alert" hidden></div>`);
    $(".wa-back", pane).onclick = () => choose("");
    const form = $<HTMLFormElement>(".wa-say", pane), input = $<HTMLTextAreaElement>("textarea", form), send = $<HTMLButtonElement>("button", form);
    input.value = drafts.get(chat) ?? "";
    input.oninput = () => drafts.set(chat, input.value);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;
      // The same reply keeps its id until it is taken, so pressing Send again never sends it twice.
      if (chat + text !== tried) id = crypto.randomUUID();
      tried = chat + text;
      const problem = $("[role=alert]", pane);
      try {
        await call("/admin/whatsapp-reply", { chat, id, text });
        tried = "";
        drafts.delete(chat);
        input.value = "";
        problem.hidden = true;
        await refresh();
      } catch (err) {
        problem.hidden = false;
        problem.textContent = (err as Error).message;
      } finally {
        send.disabled = false;
      }
    };
    await log();
  }

  async function log() {
    const chat = current;
    if (!chat) return;
    const { messages } = await call("/admin/whatsapp-chat", { chat }) as { messages: Message[] };
    if (chat !== current || !root.isConnected) return;
    const box = $(".wa-log", pane);
    const mark = { queued: "waiting to send", failed: "⚠️ not sent" } as Record<string, string>;
    const body = html`${messages.map((m) => html`<p class="${claimed(m) ? "event" : m.ours ? "ours" : "theirs"}">${claimed(m) ?? m.body}<span class="small">${
      [when(m.at), m.sent_by, mark[m.status]].filter(Boolean).join(" · ")}</span></p>`)}`;
    if (body.s !== shownLog) {
      const atEnd = !shownLog || box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      render(box, body);
      shownLog = body.s;
      if (atEnd) box.scrollTop = box.scrollHeight;
    }
    const c = open(), last = messages.at(-1);
    if (c?.unread && last && !document.hidden) {
      await call("/admin/whatsapp-chat", { chat, read_to: last.id });
      c.unread = 0;
      draw();
    }
  }

  async function refresh() {
    link = await call("/admin/whatsapp");
    if (!root.isConnected) return;
    draw();
    await log();
  }

  async function watch() {
    if (!root.isConnected) return; // another tab is open
    if (!document.hidden) await refresh().catch(() => {}); // the next one tries again
    setTimeout(watch, 5_000);
  }
  await choose(open() ? current : "");
  setTimeout(watch, 5_000);
}
