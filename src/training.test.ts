import { ACCOUNTS, createTraining, type TrainingMessage } from "./training.ts";
const equal = (a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} is not ${JSON.stringify(b)}`);
};

Deno.test("training: the first driver says yes, the next no with another account; each comes after our reply", async () => {
  const step = 40, wait = (n: number) => new Promise((r) => setTimeout(r, step * n));
  let news: TrainingMessage[] = [];
  const t = createTraining("2026-12-27", (m) => (news = m), step);
  for (const [answer, right, wrong] of [["Yes", ACCOUNTS.first, ACCOUNTS.other], [`Please send it to ${ACCOUNTS.other}`, ACCOUNTS.other, ACCOUNTS.first]]) {
    t.add();
    const row = async () => (await t.call("/admin/dispatch?date=x")).rows[0];
    const { id } = await row();
    const post = (action: string, extra = {}) => t.call("/admin/dispatch", { id, action, ...extra });
    const refused = (action: string, extra = {}) => post(action, extra).then(() => false, () => true);
    equal(await refused("dispatch"), true); // no quote yet
    await post("quote");
    await post("dispatch");
    equal((await row()).state, "searching");
    await wait(1.3);
    equal((await row()).state, "assigned");
    equal((await post("messages")).messages.length, 1);
    await wait(2);
    equal(news.find((m) => m.id === id)?.text, answer);
    equal((await row()).state, "assigned"); // waits for our reply
    await post("message", { text: "Thank you" });
    await wait(1.4);
    equal((await row()).state, "arriving");
    await wait(1);
    equal((await row()).state, "transit");
    await wait(1);
    equal((await row()).state, "completed");
    await post("fee", { amount: 1800 });
    equal(await refused("qr"), true); // not verified
    equal(await refused("account", { account: wrong }), true);
    await post("account", { account: right });
    equal((await post("qr")).payload.startsWith("TRAINING"), true);
    await post("paid", { reference: "" });
    equal((await t.call("/admin/dispatch")).payments.find((p: { id: string }) => p.id === id).amount, 1800);
  }
});
