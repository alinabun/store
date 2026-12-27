// Dispatch training: the real Dispatch screens over pretend orders, all inside this page.
// Nothing here reaches our server, Gaadiya or a bank, and a refresh of the page clears it.
type Order = Record<string, any>;
export interface TrainingMessage { id: string; key: string; date: string; name: string; text: string; at: string; training: true }

const STEP = 5000;
const PICKUP = { lat: 4.1753, lng: 73.5089 };
const CUSTOMERS = [
  { customer: "Aisha (training)", address: "H. Sample House, Malé", area: "Malé", destination: { lat: 4.1722, lng: 73.5124 }, quote: 1800 },
  { customer: "Hassan (training)", address: "Flat 4B, Sample Tower, Hulhumalé", area: "Hulhumalé", destination: { lat: 4.2117, lng: 73.5421 }, quote: 4800 },
  { customer: "Mariyam (training)", address: "M. Practice Villa, Malé", area: "Malé", destination: { lat: 4.1771, lng: 73.5048 }, quote: 1800 },
];
// Not real: BML accounts start with 7 and Maldives mobiles with 7 or 9, so nobody can be paid or called by mistake.
export const ACCOUNTS = { first: "1111111111111", other: "2222222222222" };
const DRIVERS = ["Ali", "Ibrahim", "Shifau"];

/** `changed` runs whenever something happens by itself, with each driver's newest message. */
export function createTraining(date: string, changed: (messages: TrainingMessage[]) => void, step = STEP) {
  const jobs: Order[] = [];
  let count = 0;
  const iso = () => new Date().toISOString();
  const note = (j: Order, event: string, reason = "") => j.history.push({ event, actor: "training", at: iso(), detail: { reason } });
  const tell = () => changed(jobs.flatMap((j) => {
    const m = j.chat.findLast((m: Order) => m.driver);
    return m ? [{ id: j.id, key: j.key, date, name: m.name, text: m.text, at: m.at, training: true as const }] : [];
  }));
  const move = (j: Order, state: string) => {
    j.state = state;
    note(j, state);
    const at = state === "arriving" ? PICKUP : state === "transit" ? j.data.route.destination : null;
    j.data.location = at && { ...at, at: Date.now() };
  };
  const says = (j: Order, text: string) => {
    // Two messages in the same millisecond would count as one.
    const last = Date.parse(j.chat.at(-1)?.at ?? 0);
    j.chat.push({ driver: true, name: j.data.driver.name, text, at: new Date(Math.max(Date.now(), last + 1)).toISOString() });
    tell();
  };
  /** Does it later, unless the job has moved on (cancelled, or completed by hand). */
  const later = (j: Order, wait: number, fn: () => void) => {
    const state = j.state;
    setTimeout(() => j.state === state && fn(), wait);
  };
  const fail = (message: string): never => { throw new Error(message); };

  function add() {
    count++;
    place(count);
  }
  function place(n: number) {
    const { quote, ...c } = CUSTOMERS[(n - 1) % CUSTOMERS.length];
    jobs.unshift({
      id: crypto.randomUUID(), n, key: `SIM-${n}`, state: "ready", stage: "packing", price: quote, quote: null, fee: null, amount: null,
      paid_at: null, history: [], chat: [], agrees: n % 2 === 1, right: n % 2 === 1 ? ACCOUNTS.first : ACCOUNTS.other,
      data: { date, route: { ...c, pickup: PICKUP, notes: "", charge: quote }, driver: null },
    });
  }

  function search(j: Order) {
    const name = DRIVERS[j.n % DRIVERS.length];
    const offer = { name, vehicle: "TRAINING", phone: "0000000", attempt: 1, of: 1, action: "-", at: iso() };
    move(j, "searching");
    later(j, step * 0.4, () => (j.data.offers = [offer]));
    later(j, step, () => {
      offer.action = "1";
      j.data.driver = { id: "training", name, vehicle: "TRAINING", phone: "0000000" };
      j.job_id = "training";
      j.account = ACCOUNTS.first;
      move(j, "assigned");
      j.chat.push({ driver: false, name: "Alina Bun", at: iso(),
        text: `Hi, this is Alina Bun. Is ${ACCOUNTS.first} the right BML account (MVR) for your delivery payment? Please reply yes, or send us the right number.` });
      note(j, "asked the driver about the account");
      later(j, step * 0.6, () => {
        says(j, j.agrees ? "Yes" : "No, that's not my account");
        if (j.agrees) j.answered = true;
        else later(j, step * 0.4, () => { says(j, `Please send it to ${ACCOUNTS.other}`); j.answered = true; });
      });
    });
  }

  function replied(j: Order) {
    if (j.state !== "assigned" || !j.answered || j.coming) return;
    j.coming = true;
    later(j, step, () => {
      move(j, "arriving");
      says(j, "I'm here at the shop");
      later(j, step, () => {
        move(j, "transit");
        later(j, step, () => move(j, "completed"));
      });
    });
  }

  function act(j: Order, b: Order): unknown {
    const is = (...states: string[]) => states.includes(j.state) || fail("This delivery changed. Refresh to continue.");
    const under = ["searching", "assigned", "arriving", "transit"];
    switch (b.action) {
      case "quote": is("ready"); j.quote = j.price; move(j, "quoted"); return {};
      case "discard": is("quoted"); j.quote = null; move(j, "ready"); return {};
      case "dispatch": is("quoted"); search(j); return { state: "searching" };
      case "reconcile": return {};
      case "messages": return { messages: j.chat };
      case "message":
        j.chat.push({ driver: false, name: "Alina Bun", text: b.text, at: iso() });
        replied(j);
        return {};
      case "cancel":
        is(...under);
        move(j, "cancelled");
        place(j.n); // as on Dispatch: the order can be sent again
        return {};
      case "complete":
        is(...under);
        move(j, "completed");
        note(j, "completed manually", b.reason);
        return {};
    }
    is("completed");
    switch (b.action) {
      case "fee": j.fee = j.amount = b.amount; note(j, "confirmed fee"); return {};
      case "details": return { account: j.account, accounts: [{ account: ACCOUNTS.first, label: "MVR" }], source: j.verified ? "manual" : "Gaadiya · verify before use" };
      case "account":
        if (b.account !== j.right) fail("Training: that isn't the account the driver confirmed. Read the chat again.");
        j.account = b.account;
        j.verified = true;
        return {};
      case "qr": return j.verified ? { payload: "TRAINING ONLY - NOT A PAYMENT" } : fail("Verify the account first.");
      case "paid":
        if (!j.verified) fail("Verify the current driver account before confirming payment.");
        Object.assign(j, { paid_at: iso(), paid_by: "training", reference: b.reference });
        note(j, "paid");
        return {};
      case "correct": j.paid_at = null; note(j, "reopened", b.reason); return {};
    }
    return fail("Unknown action.");
  }

  // deno-lint-ignore no-explicit-any
  async function call(path: string, b?: any): Promise<any> {
    if (!path.startsWith("/admin/dispatch")) return fail("Not part of the training.");
    if (b) return structuredClone(act(jobs.find((j) => j.id === b.id) ?? fail("Order not found."), b));
    return structuredClone({
      mode: "TRAINING", date, today: date, rows: jobs,
      payments: jobs.filter((j) => j.amount).map((j) => ({
        id: j.id, key: j.key, driver: j.data.driver.name, phone: j.data.driver.phone, area: j.data.route.area, charge: j.data.route.charge,
        quote: j.quote, fee: j.fee, amount: j.amount, paid_at: j.paid_at, paid_by: j.paid_by, reference: j.reference, day: date, date,
      })),
    });
  }
  return { add, call, tell };
}
