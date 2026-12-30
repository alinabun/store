// New messages from drivers, on every manager tab: a banner, a number on Dispatch and in the page title, and a sound.
// Customers' WhatsApp messages: a number on Communication and in the title, and the same sound (no banner: there are many).
import { html, render, store } from "./lib.ts";

interface DriverMessage { id: string; key: string; date: string; name: string; text: string; at: string; training?: true }
const READ = "alinabun.admin.driver-read"; // per phone: job → when its newest read message was sent
let latest: DriverMessage[] = [], training: DriverMessage[] = [];
/** WhatsApp chats nobody has read yet; the store remembers, so reading on one phone clears it on all. */
export interface UnreadChat { chat: string; at: string }
let whatsapp: UnreadChat[] = [];
const heard = new Set<string>();
let audio: AudioContext | null = null;

const read = () => store<Record<string, string>>(READ) ?? {};
const newer = (a: string, b?: string) => !b || Date.parse(a) > Date.parse(b);
export const unread = () => {
  const seen = read();
  return [...latest, ...training].filter((m) => newer(m.at, seen[m.id]));
};
export const hasUnread = (id: string) => unread().some((m) => m.id === id);
export const chatTitle = (id: string) => hasUnread(id) ? "💬 New message" : "Message driver";

export function markRead(id: string, at: string) {
  const { [id]: old, ...rest } = read();
  if (!newer(at, old)) return;
  store(READ, Object.fromEntries([...Object.entries(rest), [id, at]].slice(-50)));
  showInbox();
}

/** Two short notes, once per message. Browsers allow sound only after a tap on the page, so until then it waits. */
function ring() {
  if (audio?.state !== "running") return;
  const fresh = [...unread().map((m) => m.id + m.at), ...whatsapp.map((c) => c.chat + c.at)].filter((k) => !heard.has(k));
  if (!fresh.length) return;
  fresh.forEach((k) => heard.add(k));
  [880, 1175].forEach((hz, i) => {
    const at = audio!.currentTime + i * 0.2, note = audio!.createOscillator(), gain = audio!.createGain();
    note.frequency.value = hz;
    gain.gain.setValueAtTime(0.4, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.35);
    note.connect(gain).connect(audio!.destination);
    note.start(at);
    note.stop(at + 0.35);
  });
}
for (const tap of ["pointerup", "keydown"]) {
  addEventListener(tap, () => {
    audio ??= new AudioContext();
    if (audio.state !== "running") audio.resume().then(ring, () => {});
  });
}

export function showInbox() {
  const list = unread(), n = list.length + whatsapp.length;
  document.title = (n ? `(${n}) ` : "") + document.title.replace(/^\(\d+\) /, "");
  const pretend = list.filter((m) => m.training).length;
  for (const [name, title, k] of [["dispatch", "Dispatch", list.length - pretend], ["training", "Training", pretend], ["communication", "Communication", whatsapp.length]] as const) {
    const tab = document.querySelector(`[data-tab=${name}]`);
    if (tab) render(tab, html`${title}${k ? html` <span class="unread" aria-label="${k} new">${k}</span>` : ""}`);
  }
  const box = document.querySelector("#driver-inbox");
  if (box) {
    render(box, html`${list.map((m) => html`<a class="notice warn driver-new" href="?tab=${m.training ? "training" : "dispatch"}&date=${m.date}&find=${encodeURIComponent(m.key)}">
      <b>💬 ${m.name || "Driver"} · ${m.key}</b> ${m.text}</a>`)}`);
  }
  document.querySelectorAll<HTMLElement>("article[data-job]").forEach((el) => {
    const b = el.querySelector("[data-do=chat]");
    if (b) b.textContent = chatTitle(el.dataset.job!);
  });
}

/** Pretend messages, shown only while the Training tab is open. */
export function showTraining(messages: DriverMessage[]) {
  training = messages;
  showInbox();
  ring();
}

export function showWhatsapp(chats: UnreadChat[]) {
  whatsapp = chats;
  showInbox();
  ring();
}

/** Checks every 10 seconds while a driver is on a job, every minute otherwise. Stops when signed out. */
export function watchInbox(load: () => Promise<{ active: boolean; messages: DriverMessage[]; whatsapp?: UnreadChat[] }>, signedIn: () => boolean) {
  const check = async () => {
    if (!signedIn()) {
      latest = [];
      whatsapp = [];
      showInbox();
      return setTimeout(check, 10_000);
    }
    let wait = 10_000;
    try {
      const r = await load();
      latest = r.messages;
      if (!r.active) wait = 60_000;
      showWhatsapp(r.whatsapp ?? []);
    } catch { /* the next check tries again */ }
    setTimeout(check, wait);
  };
  check();
}
