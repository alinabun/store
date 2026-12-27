import { $, copyBtn, html, mvr, type Raw, raw, render } from "./lib.ts";
import { chatTitle, hasUnread, markRead } from "./inbox.ts";
import { baseMap } from "./map.ts";
import { qrPngUrl } from "./qr.ts";
import "./dispatch.css";
import "./dispatch-controls.css";

type Call = (url: string, body?: unknown) => Promise<any>;
type Job = Record<string, any>;
const cash = (v: number | null) => v == null ? "—" : mvr(v / 100);
const GAADIYA_ERROR_KEY = "alinabun.gaadiya.last-error";
const running = ["searching", "assigned", "arriving", "picked_up", "transit"];
const offerAction = (value: unknown) => {
  const action = String(value ?? "");
  if (action === "1") return "accepted";
  if (action === "0") return "pending decision";
  if (action === "-1") return "not available";
  if (action === "-") return "no action yet";
  return action || "unknown";
};
const label = (s: string) => s.replaceAll("_", " ");
function options(items: string[], value = "") {
  return items.map((s) =>
    html`<option value="${s}" ${value === s ? "selected" : ""}>${
      s ? label(s) : "All"
    }</option>`
  );
}
const feeInput = (value: string) => {
  if (!/^\d+(\.\d{1,2})?$/.test(value)) {
    throw Error("Enter a positive fee with up to two decimal places.");
  }
  return Math.round(Number(value) * 100);
};
const button = (action: string, title: string, primary = false) =>
  html`<button class="${
    primary ? "primary" : "secondary"
  }" data-do="${action}">${title}</button>`;
const total = (list: Job[], field: string) =>
  list.reduce((n, j) => n + (j[field] || 0), 0);
const unique = (xs: string[]) => [...new Set(xs.filter(Boolean))];
/** Runs two at a time: Gaadiya has no batch endpoint and gives no rate limit. */
async function inPairs<T>(items: T[], fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const worker = async () => {
    while (queue.length) await fn(queue.shift()!);
  };
  await Promise.all([worker(), worker()]);
}
/** The Pack board's bulk send: price each order, confirm once, book each on its own. Returns what went wrong. */
export async function sendWithGaadiya(
  call: Call,
  date: string,
  orders: { public_id: string; customer_name: string; cash_mvr: string | null; express: boolean }[],
  size: string,
): Promise<string[]> {
  const path = "/admin/dispatch";
  const { mode, rows } = await call(path + "?date=" + date);
  if (mode === "QUOTE_ONLY") {
    throw Error("Gaadiya booking is switched off: the server only gives quotes.");
  }
  if (mode === "LIVE" && !(await call("/admin/gaadiya-auth")).signedIn) {
    throw Error("Sign in first: Dispatch tab, Gaadiya login. Then send these again.");
  }
  const problems: string[] = [];
  const quotes: { key: string; id: string; quote: number }[] = [];
  const post = (key: string, action: string, extra = {}) =>
    call(path, { key, date, action, ...extra });
  await inPairs(orders, async ({ public_id: key }) => {
    try {
      const old = rows.find((j: Job) => j.key === key && j.state === "quoted");
      if (old) await post(key, "discard", { id: old.id });
      quotes.push({ key, ...await post(key, "quote", { size }) });
    } catch (e) {
      problems.push(`${key}: ${(e as Error).message}`);
    }
  });
  if (!quotes.length) return problems;
  const lines = orders.flatMap((o) => {
    const q = quotes.find((x) => x.key === o.public_id);
    return q
      ? [`${o.public_id} ${o.customer_name} · ${o.express ? "⚡ express " : ""}${cash(q.quote)}${
        o.cash_mvr ? ` · customer still owes ${mvr(o.cash_mvr)}` : ""
      }`]
      : [];
  });
  const ok = confirm([
    mode === "LIVE"
      ? `Book ${quotes.length} real Gaadiya deliver${quotes.length === 1 ? "y" : "ies"}? Drivers are called right away.`
      : "Simulation: no driver is called.",
    "",
    ...lines,
    "",
    `Total ${cash(total(quotes, "quote"))}`,
    ...(problems.length ? ["", "Not included:", ...problems] : []),
  ].join("\n"));
  await inPairs(quotes, async ({ key, id }) => {
    try {
      const r = await post(key, ok ? "dispatch" : "discard", { id, confirm: true });
      if (ok && (r.error || r.state !== "searching")) {
        problems.push(`${key}: ${r.error || label(r.state)}`);
      }
    } catch (e) {
      problems.push(
        `${key}: ${(e as Error).message}${
          ok ? " Check it in the Dispatch tab before sending it again." : ""
        }`,
      );
    }
  });
  return problems;
}
export async function dispatchBoard(
  call: Call,
  shell: (tab: string, body: Raw) => void,
  date: string,
  search = "",
) {
  shell(
    "dispatch",
    html`
      <section class="dispatch" id="dispatch">
        <p>Loading deliveries…</p>
      </section>
    `,
  );
  const root = $("#dispatch");
  const endpoint = "/admin/dispatch";
  let response: any,
    rows: Job[] = [],
    sim = false,
    busy = false,
    report = false,
    period = "Day",
    scenario = "standard",
    area = "",
    state = "",
    payment = "",
    message = "",
    gaadiyaSignedIn = false;
  let quoteDay = date,
    quotePending: Job | null = null,
    quotePendingLoaded = false,
    quotePendingLoading = false,
    quotePendingError = "";
  const quotePendingSelected = new Set<string>();
  let quoteBookingId: string | null = null,
    quoteBookingLoaded = false,
    quoteBookingLoading = false,
    quoteTracking: Job | null = null,
    quoteTrackingError = "";
  let quotePollTimer: number | null = null;
  let filtersOpen = false;
  const selected = new Set<string>();
  const group = new Set<string>();
  /** quiet: an automatic refresh, which must not close a window the manager has open. */
  async function load(quiet = false) {
    const before = JSON.stringify(response?.rows);
    response = import.meta.env.VITE_LOCAL_QUOTE === "yes" ? {mode:"QUOTE_ONLY",rows:[],payments:[]} : await call(endpoint + "?date=" + encodeURIComponent(date));
    rows = response.rows;
    for (const key of group) {
      if (!rows.some((j) => j.key === key && j.state === "ready")) {
        group.delete(key);
      }
    }
    for (const id of selected) {
      if (!rows.some((j) => j.id === id && j.state === "quoted")) {
        selected.delete(id);
      }
    }
    sim = response.mode === "SIMULATION";
    if (!sim && !quiet) {
      const auth = await call("/admin/gaadiya-auth");
      gaadiyaSignedIn = auth.signedIn === true;
    }
    if (!root.isConnected) return;
    // Drawing again restarts the searching animation, so skip it when nothing changed.
    if (
      quiet && (busy || root.querySelector("dialog") ||
        before === JSON.stringify(rows) &&
          !rows.some((j) => j.data.location && running.includes(j.state)))
    ) return;
    draw();
  }
  const post = (j: Job, action: string, extra = {}) =>
    call(endpoint, {
      key: j.key,
      id: j.id,
      date: j.data.date || date,
      action,
      scenario,
      ...extra,
    });
  const modal = (body: Raw) => {
    const dialog = document.createElement("dialog");
    dialog.className = "dispatch";
    render(
      dialog,
      html`
        <form
          method="dialog"><button style="float:right" class="secondary">Close</button></form>${body}<p
          role="alert" class="notice bad" hidden></p>
      `,
    );
    root.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    return dialog;
  };
  async function gaadiyaLogin() {
    if (gaadiyaSignedIn) {
      await call("/admin/gaadiya-auth", { action: "logout" });
      gaadiyaSignedIn = false;
      message = "Gaadiya session signed out.";
      draw();
      return;
    }

    const dialog = modal(html`
      <h2>Sign in to Gaadiya</h2>
      <p>Enter your registered mobile number, then paste the five-digit code from Gaadiya.</p>
      <label>Phone number<input id="gaadiya-phone" type="tel" autocomplete="tel" placeholder="+960…"></label>
      <label>Registered account email (default: email@server.com)<input id="gaadiya-email" type="email" autocomplete="email" value="email@server.com"></label>
      <div class="actions"><button id="gaadiya-request" class="primary">Request OTP</button></div>
      <label>One time code<input id="gaadiya-otp" inputmode="numeric" autocomplete="one-time-code" maxlength="5" pattern="[0-9]{5}" disabled></label>
      <div class="actions"><button id="gaadiya-verify" class="primary" disabled>Sign in</button></div>
      <p class="small">Your phone number, email and code are sent to Gaadiya by the server. Leave the email blank to use email@server.com. Tokens stay on the server.</p>
    `);
    const error = dialog.querySelector<HTMLElement>("[role=alert]")!;
    const copyError = document.createElement("button");
    copyError.type = "button";
    copyError.className = "secondary";
    copyError.textContent = "Copy error details";
    copyError.hidden = true;
    error.after(copyError);
    const clearError = () => {
      error.hidden = true;
      error.textContent = "";
      copyError.hidden = true;
      delete copyError.dataset.copy;
      try {
        sessionStorage.removeItem(GAADIYA_ERROR_KEY);
      } catch {
        // Storage may be blocked; the on-screen error still works.
      }
    };
    const showError = (detail: string, save = true) => {
      error.textContent = detail;
      error.style.whiteSpace = "pre-wrap";
      error.style.maxHeight = "40vh";
      error.style.overflow = "auto";
      error.style.fontFamily = "monospace";
      error.hidden = false;
      copyError.dataset.copy = detail;
      copyError.textContent = "Copy error details";
      copyError.hidden = false;
      if (save) {
        try {
          sessionStorage.setItem(GAADIYA_ERROR_KEY, detail);
        } catch {
          // Storage may be blocked; the console still has the error.
        }
      }
      console.error("[gaadiya-auth]", detail);
    };
    try {
      const previous = sessionStorage.getItem(GAADIYA_ERROR_KEY);
      if (previous) showError(previous, false);
    } catch {
      // Storage may be blocked; start with a clean dialog.
    }
    const phone = $<HTMLInputElement>("#gaadiya-phone", dialog);
    const email = $<HTMLInputElement>("#gaadiya-email", dialog);
    const otp = $<HTMLInputElement>("#gaadiya-otp", dialog);
    const request = $<HTMLButtonElement>("#gaadiya-request", dialog);
    const verify = $<HTMLButtonElement>("#gaadiya-verify", dialog);
    request.onclick = async () => {
      if(!email.reportValidity())return;
      phone.readOnly = email.readOnly = true;
      request.disabled = true;
      verify.disabled = true;
      clearError();
      try {
        await call("/admin/gaadiya-auth", { action: "request", phone: phone.value.trim(),email:email.value.trim() });
        request.textContent = "Resend OTP";
        otp.value = "";
        otp.disabled = false;
        verify.disabled = false;
        otp.focus();
      } catch (e) {
        phone.readOnly = email.readOnly = !otp.disabled;
        verify.disabled = otp.disabled;
        showError(e instanceof Error ? e.message : "Could not request the code.");
      } finally {
        request.disabled = false;
      }
    };
    verify.onclick = async () => {
      verify.disabled = true;
      request.disabled = true;
      clearError();
      try {
        const result=await call("/admin/gaadiya-auth", { action: "verify", otp: otp.value.trim() });
        gaadiyaSignedIn = true;
        message = result.warning || "Gaadiya session ready.";
        dialog.close();
        draw();
      } catch (e) {
        showError(e instanceof Error ? e.message : "Sign in failed.");
      } finally {
        request.disabled = false;
        verify.disabled = false;
      }
    };
  }
  const phoneLink = (phone?: string) =>
    !phone ? "" : sim ? phone : html`<a href="tel:${phone}">${phone}</a>`;
  async function pay(j: Job) {
    const d = await post(j, "details"), account = d.account;
    const dialog = modal(
      html`<h2>Driver payment</h2><p class="payment-key">${j.key}</p>
 <p>${j.data.driver?.name || "Unassigned"} · <strong>${
        cash(j.amount)
      }</strong> ${copyBtn((j.amount / 100).toFixed(2))}</p>
 <p>Driver's phone: ${
        j.data.driver?.phone
          ? html`<strong>${phoneLink(j.data.driver.phone)}</strong> ${
            copyBtn(j.data.driver.phone)
          }`
          : "not given by Gaadiya"
      } ${!sim && j.data.driver ? button("chat", chatTitle(j.id), hasUnread(j.id)) : ""}</p>
 <p>BML · MVR · ${d.source || "No account supplied"}</p>
 ${
        sim
          ? html`
            <div
              class="notice warn">Simulation. Only the configured test recipient can receive a scannable QR.</div>
          `
          : ""
      }
 <label>Account number<input ${
        d.source === "test recipient" ? "readonly" : ""
      } id="bank" inputmode="numeric" value="${account}" autocomplete="off"></label>
 ${
        d.accounts?.map((a: Job) =>
          html`<p>From Gaadiya: <strong>${a.account}</strong> ${a.label} ${
            copyBtn(a.account)
          }</p>`
        )
      }
 <div class="actions">${account ? copyBtn(account) : ""}${
        d.source === "test recipient" ? "" : button("account", "Verify account")
      }${account ? button("qr", "Show payment QR") : ""}</div>
 <div id="code"></div>
 <p class="small">${
        sim
          ? "Verify the recipient and fee in BML. Stop before authorising a transfer."
          : "Check the beneficiary and fee in BML. Confirm here only after the transfer succeeds."
      }</p>
 <label>Transaction reference (optional)<input id="ref" maxlength="100"></label>
 <label>Private receipt link (optional)<input id="receipt" type="url"></label>
 ${button("paid", sim ? "Mark paid in simulation" : "Mark as paid", true)}`,
    );
    const bank = $<HTMLInputElement>("#bank", dialog);
    dialog.querySelectorAll<HTMLButtonElement>("[data-do]").forEach((btn) =>
      btn.onclick = async () => {
        const a = btn.dataset.do!;
        if (a === "chat") return chat(j);
        try {
          if (a !== "account" && account !== bank.value.trim()) {
            throw Error("Verify the changed account first.");
          }
          if (
            a !== "qr" && !confirm(
              a === "account"
                ? "I verified this BML MVR account with the driver."
                : "Already transferred " + cash(j.amount) +
                  "? Do not pay twice.",
            )
          ) return;
          btn.disabled = true;
          const result = await post(j, a, {
            account: bank.value.trim(),
            amount: j.amount,
            confirm: true,
            reference: $<HTMLInputElement>("#ref", dialog).value,
            receipt: $<HTMLInputElement>("#receipt", dialog).value,
          });
          if (a === "qr") {
            render(
              $("#code", dialog),
              html`<img style="width:100%;max-width:390px" src="${
                qrPngUrl(result.payload)
              }" alt="BML payment QR">`,
            );
            return;
          }
          dialog.close();
          await load();
          if (a === "account") await pay(j); // on to the QR
        } catch (e) {
          const el = $("[role=alert]", dialog);
          el.hidden = false;
          el.textContent = (e as Error).message;
        } finally {
          btn.disabled = false;
        }
      }
    );
    bank.oninput = () => $("#code", dialog).replaceChildren();
  }
  async function chat(j: Job) {
    const dialog = modal(html`
      <h2>Message ${j.data.driver.name || "the driver"}</h2>
      <p class="payment-key">${j.key} · ${phoneLink(j.data.driver.phone)}</p>
      <div class="driver-chat" role="log" tabindex="0" aria-label="Messages"><p class="small">Loading messages…</p></div>
      <form class="driver-say"><label>Message<input name="text" maxlength="500" autocomplete="off" required></label>
        <button class="primary">Send</button></form>
    `);
    const log = $(".driver-chat", dialog),
      form = $<HTMLFormElement>(".driver-say", dialog),
      input = $<HTMLInputElement>("input", form),
      send = $<HTMLButtonElement>("button", form),
      alert = $("[role=alert]", dialog);
    let shown = "", lost = "", id = crypto.randomUUID();
    const failed = (e: unknown) => {
      alert.hidden = false;
      alert.textContent = (e as Error).message;
    };
    const refresh = async () => {
      const { messages } = await post(j, "messages");
      const last = messages.findLast((m: Job) => m.driver);
      if (last) markRead(j.id, last.at);
      if (shown === JSON.stringify(messages)) return;
      shown = JSON.stringify(messages);
      render(
        log,
        messages.length
          ? html`${
            messages.map((m: Job) =>
              html`<p class="${m.driver ? "theirs" : "ours"}"><b>${
                m.driver ? m.name || "Driver" : "You"
              }</b> ${m.text}<span class="small"> ${
                m.at
                  ? new Date(m.at).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                  : ""
              }</span></p>`
            )
          }`
          : html`<p class="small">No messages yet.</p>`,
      );
      log.scrollTop = log.scrollHeight;
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      send.disabled = true;
      try {
        // The id stays until it is sent, so trying again never sends it twice.
        await post(j, "message", { message: id, text: input.value });
        id = crypto.randomUUID();
        input.value = "";
        alert.hidden = true;
        await refresh();
      } catch (e) {
        failed(e);
      } finally {
        send.disabled = false;
      }
    };
    input.oninput = () => id = crypto.randomUUID();
    await refresh().catch(failed);
    input.focus();
    const timer = setInterval(() => {
      if (!dialog.isConnected) return clearInterval(timer);
      if (document.hidden) return;
      refresh().then(() => {
        if (alert.textContent === lost) alert.hidden = true; // a failed send stays on screen
      }, (e) => {
        lost = (e as Error).message;
        failed(e);
      });
    }, 5000);
  }
  async function track(j: Job) {
    const r = j.data.route, l = j.data.location;
    const dialog = modal(html`
      <h2>${j.key} · ${label(j.state)}</h2><p>${r.address} · ${j.data.driver
        ?.name}</p>
      <div id="dispatchMap"
        class="dl-map"></div><label
        class="follow-driver"><input id="follow-driver" type="checkbox" checked> Follow driver</label><p>Pickup · Destination · ${l
          ? "Driver updated " + new Date(l.at).toLocaleTimeString()
          : "Driver location unavailable"}</p>
      ${j.history?.map((e: Job) =>
        html`<p class="small">${
          new Date(e.at).toLocaleString()
        } · ${e.event} · ${e.actor} ${e.detail.reason}</p>`
      )}
    `);
    const { L, map } = await baseMap($("#dispatchMap", dialog)).catch(() => {
      $("#dispatchMap", dialog).textContent =
        "Map unavailable. Check your connection.";
      throw Error("Map unavailable.");
    });
    const path = [
      r.pickup,
      ...(j.data.stops || []).map((o: Job) => o.route.destination),
    ];
    if (path.length > 1) {
      L.polyline(path.map((p) => [p.lat, p.lng]), {
        dashArray: "5 6",
        weight: 2,
      }).addTo(map);
      path.slice(1).forEach((p, i) =>
        L.circleMarker([p.lat, p.lng], { color: "#006445" }).bindTooltip(
          String(i + 1),
          { permanent: true },
        ).addTo(map)
      );
      map.fitBounds(path.map((p) => [p.lat, p.lng]), { padding: [40, 40] });
    }
    const pins = [r.pickup, j.data.stops ? null : r.destination, l].map((
      p,
      i,
    ) =>
      p && p.lat != null
        ? L.circleMarker([p.lat, p.lng], {
          radius: 8,
          color: ["#92470d", "#006445", "#305edf"][i],
        }).bindTooltip(["Pickup", "Destination", "Driver"][i], {
          permanent: true,
        }).addTo(map)
        : null
    ).filter(Boolean);
    if (pins.length && !j.data.stops) {
      map.fitBounds(L.featureGroup(pins).getBounds(), {
        padding: [40, 40],
        maxZoom: 16,
      });
    }
    if (pins.length && j.data.stops) {
      map.fitBounds(L.featureGroup(pins).getBounds(), {
        padding: [40, 40],
        maxZoom: 16,
      });
    }
    const follow = $("#follow-driver", dialog) as HTMLInputElement | null;
    follow?.addEventListener("change", () => {
      if (follow.checked && pins[2]) {
        map.panTo(pins[2].getLatLng(), { animate: true });
      }
    });
    let refreshing = false;
    const poll = setInterval(async () => {
      if (
        refreshing || document.hidden || !dialog.open ||
        !running.includes(j.state)
      ) return;
      if (sim) {
        refreshing = true;
        try {
          await post(j, "advance");
          const fresh =
            (await call(endpoint + "?date=" + encodeURIComponent(date))).rows
              .find((row: Job) => row.id === j.id);
          if (!fresh || !dialog.open) return;
          j = fresh;
          $("h2", dialog).textContent = j.key + " · " + label(j.state);
          const point = j.data.location;
          if (pins[2]) pins.pop().remove();
          if (point) {
            pins.push(
              L.circleMarker([point.lat, point.lng], {
                radius: 9,
                color: "#305edf",
                fillColor: "#fff",
                fillOpacity: 1,
                weight: 4,
              }).bindTooltip("Driver", { permanent: true }).addTo(map),
            );
          }
          const status = $("#dispatchMap", dialog).nextElementSibling!;
          status.textContent = point
            ? "Simulated driver · " + new Date(point.at).toLocaleTimeString()
            : "Driver location unavailable";
          follow?.checked && pins[2] &&
            map.panTo(pins[2].getLatLng(), { animate: true });
        } catch {
          $("#dispatchMap", dialog).nextElementSibling!.textContent =
            "Simulation update failed.";
        } finally {
          refreshing = false;
        }
        return;
      }
      refreshing = true;
      try {
        await post(j, "reconcile");
        const fresh =
          (await call(endpoint + "?date=" + encodeURIComponent(date))).rows
            .find((row: Job) => row.id === j.id);
        if (!fresh || !dialog.open) return;
        j = fresh;
        $("h2", dialog).textContent = j.key + " · " + label(j.state);
        const point = j.data.location;
        if (pins[2]) pins.pop().remove();
        if (point) {
          pins.push(
            L.circleMarker([point.lat, point.lng], {
              radius: 8,
              color: "#305edf",
            }).bindTooltip("Driver", { permanent: true }).addTo(map),
          );
        }
        $("#dispatchMap", dialog).nextElementSibling!.textContent = point
          ? (Date.now() - point.at > 120000
            ? "Stale location · "
            : "Updated ") + new Date(point.at).toLocaleTimeString()
          : "Location unavailable";
      } catch {
        $("#dispatchMap", dialog).nextElementSibling!.textContent =
          "Tracking refresh failed. Last position may be stale.";
      } finally {
        refreshing = false;
      }
    }, 15000);
    dialog.addEventListener("close", () => {
      clearInterval(poll);
      map.remove();
      if (!sim && root.isConnected) run(load);
    });
  }
  function searchStatus(d: Job) {
    const offers: Job[] = d.offers || [], last = offers.at(-1);
    return html`<div class="search-banner" role="status">
      <span class="search-spinner" aria-hidden="true"></span>
      <span><strong class="search-pulse">Searching for a driver…</strong>${
      last
        ? ` Attempt ${last.attempt || "?"}/${last.of || "?"} · ${
          last.name || "Driver"
        } · ${offerAction(last.action)}`
        : d.notified
        ? ` ${d.notified} drivers notified`
        : " Gaadiya hasn't named a driver yet"
    }</span></div>${
      offers.length
        ? html`<details open><summary>Drivers asked (${offers.length})</summary><ol>${
          offers.map((o) =>
            html`<li>${o.name || "Driver"} · <b>${
              offerAction(o.action)
            }</b> <span class="small">${o.vehicle} ${phoneLink(o.phone)} · ${
              new Date(o.at).toLocaleTimeString()
            }</span></li>`
          )
        }</ol></details>`
        : ""
    }`;
  }
  function card(j: Job) {
    const d = j.data,
      r = d.route,
      a = d.driver,
      s = j.state,
      active = running.includes(s);
    const stops: Job[] = d.stops || [];
    const current = stops.find((o) => o.outcome === "pending");
    const partial = stops.some((o) => o.outcome === "failed");
    return html`<article class="card" data-job="${j.id}" data-state="${s}" data-index="${
      rows.indexOf(j)
    }">
 <div class="row">
 ${
      sim && s === "ready"
        ? html`
          <label
            class="group-check"><input type="checkbox" aria-label="Group ${j
              .key}" ${group.has(j.key) ? "checked" : ""}> Group</label>
        `
        : ""
    }
 ${
      s === "quoted" && response.mode !== "QUOTE_ONLY"
        ? html`
          <input type="checkbox" aria-label="Select ${j.key}" style="width:auto"
            ${selected.has(j.id) ? "checked" : ""}>
        `
        : ""
    }
 <strong class="job-key">${j.key}</strong><span class="dispatch-pill">${
      label(s)
    }</span><span class="job-area">${
      j.stage !== s && j.stage !== "ready" ? j.stage + " · " : ""
    }${r.area}</span></div>
 <h2>${r.express ? "⚡ " : ""}${r.customer}</h2>${r.express ? html`<p class="small"><b>Express delivery</b></p>` : ""}<p class="job-address">${r.address} ${
      !stops.length && r.destination?.lat != null
        ? html`
          <a
            href="https://www.google.com/maps/search/?api=1&query=${r
              .destination.lat},${r.destination.lng}"
            target="_blank" rel="noreferrer">Map ↗</a>
        `
        : ""
    }</p>
 ${
      r.notes && r.notes !== "Synthetic order"
        ? html`<p class="small">${r.notes}</p>`
        : ""
    }
 ${
      stops.length
        ? html`<div class="group-stops">
 <strong>One driver · ${
          stops.filter((o) => o.outcome === "delivered").length
        }/${stops.length} delivered</strong>
 ${
          partial && active
            ? html`
              <p
                class="notice warn">Unsuccessful stops can be rebooked when this route closes.</p>
            `
            : ""
        }
 <details ${
          active || s === "quoted" ? "open" : ""
        }><summary>Route details</summary><ol>${
          stops.map((o) =>
            html`<li><b>${o.key} · ${o.route.customer}</b>
 <p>${o.route.address} · <a href="https://www.google.com/maps/search/?api=1&query=${o.route.destination.lat},${o.route.destination.lng}" target="_blank" rel="noreferrer">Map ↗</a>
 ${
              o.order
                ? html`
                  · <a href="?order=${encodeURIComponent(o.key)}">View order</a>
                `
                : ""
            }</p>
 ${
              o.route.notes && o.route.notes !== "Synthetic order"
                ? html`<p class="small">${o.route.notes}</p>`
                : ""
            }
 <span class="dispatch-pill">${
              o.outcome === "pending" && ["cancelled", "failed"].includes(s)
                ? s
                : o === current && s === "transit"
                ? "Current stop"
                : o.outcome
            }</span> ${o.reason}
 ${
              o === current && s === "transit"
                ? html`<div class="actions">${
                  button("delivered", "Delivered", true)
                }${button("failed", "Unsuccessful")}</div>`
                : ""
            }
 </li>`
          )
        }</ol></details></div>`
        : ""
    }
 ${!sim && ["dispatching", "searching"].includes(s) ? searchStatus(d) : ""}
 ${
      a
        ? html`<p>${a.name} · ${a.vehicle} ${phoneLink(a.phone)}</p>`
        : ""
    }
 ${
      j.quote != null
        ? html`
          <div
            class="job-money"><span>Quote <b>${cash(
              j.quote,
            )}</b></span>${j.fee != null
              ? html`<span>Driver <b>${cash(j.fee)}</b></span>`
              : ""}${j.amount
              ? html`<strong>${j.paid_at ? "Paid" : "Payment due"}</strong>`
              : ""}</div>
        `
        : ""
    }
 ${
      s === "quoted"
        ? html`<p class="small">Pickup ${r.pickup.lat}, ${r.pickup.lng} → ${r.destination.lat}, ${r.destination.lng}</p>`
        : ""
    }
 ${d.error ? html`<p class="notice warn">${d.error}</p>` : ""}
 ${
      active && a
        ? html`<p class="small">${
          d.location
            ? Date.now() - d.location.at > 120000
              ? "Stale driver location"
              : "Location updated " +
                new Date(d.location.at).toLocaleTimeString()
            : "Location unavailable"
        }</p>`
        : ""
    }
 <div class="actions job-actions">
 ${s === "ready" ? button("quote", "Get quote", true) : ""}
 ${
      s === "quoted"
        ? [
          response.mode !== "QUOTE_ONLY"
            ? button("dispatch", "Dispatch", true)
            : "",
          button("discard", "Discard quote"),
        ]
        : ""
    }
 ${
      active && sim && !(s === "transit" && stops.length)
        ? button("advance", "Advance simulation", true)
        : ""
    }
 ${j.id ? button("track", "Track & history") : ""}
 ${
      !sim && a && j.job_id && (active || s === "completed")
        ? button("chat", chatTitle(j.id), hasUnread(j.id))
        : ""
    }
 ${
      s === "review" || s === "dispatching" || active && !sim
        ? button("reconcile", "Reconcile")
        : ""
    }
 ${
      s === "review" &&
        j.history?.some((e: Job) => e.event === "reconciliation unresolved")
        ? button("resolve", "Confirm no booking")
        : ""
    }
 ${
      active && !stops.some((o) => o.outcome !== "pending")
        ? button("cancel", "Cancel delivery")
        : ""
    }
 ${active && !sim && a ? button("complete", "Complete manually") : ""}
 ${s === "completed" && !j.amount ? button("fee", "Confirm final fee", true) : ""}
 ${j.amount && !j.paid_at ? button("pay", "Driver payment", true) : ""}
 ${j.paid_at ? button("correct", "Correct payment") : ""}
 ${
      !stops.length && !j.key.startsWith("SIM-")
        ? html`<a href="?order=${encodeURIComponent(j.key)}">View order</a>`
        : ""
    }
 </div></article>`;
  }
  function payments() {
    const span = period === "Week" ? 7 : 1;
    const list: Job[] = response.payments.filter((j: Job) =>
      !j.paid_at ||
      (period === "Month"
        ? j.day.startsWith(date.slice(0, 7))
        : Date.parse(date) - Date.parse(j.day) < span * 86400000)
    );
    const paid = list.filter((j) => j.paid_at);
    const summary = (field: string, source: Job[] = paid) =>
      unique(source.map((j) => j[field] || "Unknown")).map((v) =>
        html`<p>${v} · ${
          cash(
            total(
              source.filter((j) => (j[field] || "Unknown") === v),
              "amount",
            ),
          )
        }</p>`
      );
    const charges = total(paid, "charge"), expenses = total(paid, "amount");
    return html`<section class="card payment-report">
      <div class="report-tools"><label>Paid through ${date}<select id="period">${
      options(["Day", "Week", "Month"], period)
    }</select></label>
      <button id="export" class="secondary">Export CSV</button></div>
      <div class="report-totals">${
      [
        ["Due · all dates", total(list.filter((j) => !j.paid_at), "amount")],
        ["Customer charges", charges],
        ["Expenses", expenses],
        ["Margin", charges - expenses],
      ].map(([key, value]) =>
        html`<div>${key}<b>${cash(Number(value))}</b></div>`
      )
    }</div>
      ${
      paid.length
        ? html`<details><summary>Expenses by driver and area</summary>
      <h3>Drivers</h3>${summary("driver")}<h3>Delivery areas</h3>${
          summary("area", paid.flatMap((j) => j.allocations || [j]))
        }</details>`
        : ""
    }
      <h2>Payment history</h2>
      ${!list.length ? html`<p>No payments for this period.</p>` : ""}
      ${
      list.map((j) =>
        html`
          <div
            class="payment-entry"><p><button class="secondary" data-jump="${j
              .id}">${j.key}</button> ${j.driver} ${phoneLink(j.phone)} · ${cash(
                j.amount,
              )} · ${j.paid_at
              ? "Paid " + j.day + " by " + j.paid_by
              : "Outstanding"} ${j.reference}</p>
                    ${j.allocations
                      ? html`<p class="small">Fee split across attempted stops · ${
                        j.allocations.map((a: Job) =>
                          a.key + " " + cash(a.amount) + " (" + a.outcome + ")"
                        ).join(" · ")
                      }</p>`
                      : ""}</div>
        `
      )
    }
 </section>`;
  }
  async function loadQuotePending() {
    if (quotePendingLoading) return;
    quotePendingLoading = true;
    quotePendingError = "";
    try {
      const data = await call(
        "/admin/pending-orders?date=" + encodeURIComponent(quoteDay),
      );
      quotePending = data;
      quotePendingLoaded = true;
      const keys = new Set<string>(
        (data.orders || []).map((o: Job) => o.public_id),
      );
      for (const key of quotePendingSelected) {
        if (!keys.has(key)) quotePendingSelected.delete(key);
      }
      if (!quotePendingSelected.size) {
        const first = (data.orders || []).find((o: Job) => o.destination);
        if (first) quotePendingSelected.add(first.public_id);
      }
    } catch (e) {
      quotePending = null;
      quotePendingError = e instanceof Error
        ? e.message
        : "Could not load pending orders.";
      quotePendingLoaded = true;
    } finally {
      quotePendingLoading = false;
      if (root.isConnected) draw();
    }
  }
  async function refreshQuoteBooking() {
    if (!quoteBookingId || quoteBookingLoading) return;
    quoteBookingLoading = true;
    try {
      quoteTracking = await call(
        "/admin/booking-status?id=" + encodeURIComponent(quoteBookingId),
      );
      quoteTrackingError = "";
    } catch (e) {
      quoteTrackingError = e instanceof Error
        ? e.message
        : "Could not read live booking status.";
    } finally {
      quoteBookingLoading = false;
      refreshQuoteBookingPanel();
    }
  }
  async function loadLatestBooking() {
    if (quoteBookingLoaded) return;
    quoteBookingLoaded = true;
    try {
      const data = await call("/admin/bookings");
      const latest = data.bookings?.[0] || null;
      if (latest) {
        quoteBookingId = latest.id;
        quoteTracking = { booking: latest };
        void refreshQuoteBooking();
      }
    } catch (e) {
      quoteTrackingError = e instanceof Error
        ? e.message
        : "Could not load local bookings.";
    }
    if (root.isConnected) draw();
  }
  function startQuotePolling() {
    if (quotePollTimer !== null) return;
    quotePollTimer = setInterval(() => {
      if (!root.isConnected) {
        if (quotePollTimer !== null) clearInterval(quotePollTimer);
        quotePollTimer = null;
        return;
      }
      if (
        !gaadiyaSignedIn || !quoteBookingId || document.hidden ||
        quoteBookingLoading || root.querySelector("dialog") ||
        document.activeElement?.closest("input,select")
      ) return;
      void refreshQuoteBooking();
    }, 4000);
  }
  function quoteBookingBody() {
    if (!quoteBookingId) return html`<p class="small">No local bookings yet.</p>`;
    const t = quoteTracking;
    const booking = t?.booking;
    const rest = t?.rest;
    const fs = t?.firestoreJob;
    const incoming = t?.incoming;
    const offers: Job[] = Array.isArray(t?.offers)
      ? t.offers
      : incoming
      ? [incoming]
      : [];
    const loc = t?.driverLocation;
    const status = fs?.status ?? rest?.status ?? booking?.state ?? "—";
    const jobStatus = fs?.job_status ?? rest?.job_status ?? null;
    const rideStatus = fs?.job_ride_status ?? rest?.job_ride_status ?? null;
    const driverId = fs?.driver_id ?? fs?.active_driver_id ?? rest?.driver_id;
    const driverName = fs?.driver_name ?? rest?.driver_name;
    const driverPhone = fs?.driver_phone ?? rest?.driver_phone;
    const driverVehicle = fs?.driver_vehicleno ?? rest?.driver_vehicleno;
    const driverVehicleDesc = fs?.driver_vehicledesc ??
      rest?.driver_vehicledesc;
    const firestoreState = t?.firestoreError
      ? `error: ${t.firestoreError}`
      : fs
      ? "job document read"
      : "waiting for jobs_new document";
    const geo = loc?.geo as { lat?: number; lng?: number } | undefined;
    const statusText = String(status ?? "");
    const driverAssigned = Boolean(driverId) ||
      statusText.includes("Accepted") || statusText.includes("OnRoute") ||
      statusText.includes("Arrived");
    const searching = !driverAssigned &&
      ["dispatching", "searching"].includes(booking?.state || "");
    const latestOffer = offers.length ? offers[offers.length - 1] : null;
    return html`
      <p><strong>Order ${booking?.orderKey || "—"}</strong> · Job <strong>${
        booking?.jobIdf || "—"
      }</strong> · Local state: <strong>${booking?.state || "—"}</strong></p>
      ${searching
        ? html`<div class="search-banner" role="status" aria-live="polite">
            <span class="search-spinner" aria-hidden="true"></span>
            <span><strong class="search-pulse">Searching for a driver…</strong>${
              latestOffer
                ? ` Attempt ${latestOffer.attempt_index ?? "?"}/${
                  latestOffer.total_drivers ?? "?"
                }${
                  latestOffer.driver_name
                    ? ` · ${latestOffer.driver_name} · ${
                      offerAction(latestOffer.driver_action)
                    }`
                    : ""
                }`
                : ""
            }</span>
          </div>`
        : driverAssigned
        ? html`<div class="notice" role="status"><strong>Driver assigned.</strong>${
          driverName ? ` ${driverName}` : ""
        }${driverVehicle ? ` · ${driverVehicle}` : ""}</div>`
        : ""}
      ${booking?.total != null ? html`<p>Quoted total: <strong>MVR ${booking.total}</strong></p>` : ""}
      ${booking?.error ? html`<p class="notice warn">${booking.error}</p>` : ""}
      ${quoteTrackingError ? html`<p class="notice warn">${quoteTrackingError}</p>` : ""}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px">
        <p><strong>REST job</strong><br>${
          rest
            ? `status ${status} · job_status ${jobStatus ?? "—"} · ride_status ${rideStatus ?? "—"}`
            : t?.restError
            ? `error: ${t.restError}`
            : "waiting…"
        }</p>
        <p><strong>Firestore</strong><br>${firestoreState}</p>
        <p><strong>Driver</strong><br>${
          driverName || driverId
            ? `${driverName || "Driver"}${driverId ? ` · ID ${driverId}` : ""}${driverVehicle ? ` · ${driverVehicle}` : ""}${driverVehicleDesc ? ` · ${driverVehicleDesc}` : ""}${driverPhone ? ` · ${driverPhone}` : ""}`
            : "no driver assigned yet"
        }</p>
        <p><strong>Latest offer</strong><br>${
          offers.length
            ? `${
              offers[offers.length - 1].driver_name || "Driver"
            } · attempt ${
              offers[offers.length - 1].attempt_index ?? "—"
            }/${offers[offers.length - 1].total_drivers ?? "—"} · ${
              offerAction(offers[offers.length - 1].driver_action)
            }`
            : "no incoming offer yet"
        }</p>
        <p><strong>Driver location</strong><br>${
          geo
            ? `${geo.lat}, ${geo.lng}${loc?.head != null ? ` · head ${loc.head}` : ""}${loc?.speed != null ? ` · speed ${loc.speed}` : ""}${loc?.ts ? ` · ${loc.ts}` : ""}`
            : "no location document"
        }</p>
      </div>
      <div style="margin-top:12px">
        <strong>Incoming dispatch offers (${offers.length})</strong>
        ${
          offers.length
            ? html`<ol style="margin:8px 0 0;padding-left:20px">${
              offers.map((offer: Job) => html`
                <li style="margin-bottom:6px">
                  <strong>Attempt ${offer.attempt_index ?? "?"} of ${
                    offer.total_drivers ?? "?"
                  }</strong> · ${offer.driver_name || "Driver"}${
                    offer.driver_id ? ` (ID ${offer.driver_id})` : ""
                  } · <strong>${offerAction(offer.driver_action)}</strong>
                  <br><span class="small">${
                    offer.driver_vehiclename || offer.driver_vehicleno
                      ? `Vehicle ${
                        offer.driver_vehiclename || offer.driver_vehicleno
                      }`
                      : "Vehicle —"
                  }${
                    offer.driver_vehicletype
                      ? ` · type ${offer.driver_vehicletype}`
                      : ""
                  }${
                    offer.driver_phone ? ` · ${offer.driver_phone}` : ""
                  }${
                    offer.seen_at
                      ? ` · seen ${
                        new Date(offer.seen_at).toLocaleTimeString()
                      }`
                      : ""
                  }${
                    offer.end_ts
                      ? ` · offer ends ${
                        new Date(Number(offer.end_ts)).toLocaleTimeString()
                      }`
                      : ""
                  }</span>
                </li>
              `
            )}</ol>`
            : html`<p class="small">No incoming dispatch offers yet.</p>`
        }
      </div>
      <div class="actions">
        <button type="button" id="refresh-booking" class="secondary">${
          quoteBookingLoading ? "Refreshing…" : "Refresh live status"
        }</button>
        ${
          ["dispatching", "searching", "review"].includes(booking?.state || "")
            ? html`<button type="button" id="cancel-booking" class="secondary">Cancel delivery</button>`
            : ""
        }
        ${
          ["failed", "cancelled", "completed"].includes(booking?.state || "")
            ? html`<button type="button" id="dismiss-booking" class="secondary">Dismiss</button>`
            : ""
        }
        <span class="small">${t?.checkedAt ? `Checked ${new Date(t.checkedAt).toLocaleTimeString()}` : ""}</span>
      </div>
      ${t
        ? html`<details><summary>Raw snapshot</summary><pre style="max-height:320px;overflow:auto;font-size:12px;white-space:pre-wrap">${
          JSON.stringify(t, null, 2)
        }</pre></details>`
        : ""}
    `;
  }
  function bindQuoteBookingButtons() {
    const refreshBookingButton = root.querySelector<HTMLButtonElement>(
      "#refresh-booking",
    );
    if (refreshBookingButton) {
      refreshBookingButton.onclick = () => void refreshQuoteBooking();
    }
    const cancelBookingButton = root.querySelector<HTMLButtonElement>(
      "#cancel-booking",
    );
    if (cancelBookingButton) {
      cancelBookingButton.onclick = () => void cancelQuoteBooking();
    }
    const dismissBookingButton = root.querySelector<HTMLButtonElement>(
      "#dismiss-booking",
    );
    if (dismissBookingButton) {
      dismissBookingButton.onclick = () => void dismissQuoteBooking();
    }
  }
  function refreshQuoteBookingPanel() {
    const section = root.querySelector<HTMLElement>("#quote-booking-section");
    if (section) section.hidden = !quoteBookingId;
    const body = root.querySelector<HTMLElement>("#quote-booking-body");
    if (body) render(body, quoteBookingBody());
    bindQuoteBookingButtons();
  }
  async function cancelQuoteBooking() {
    if (!quoteBookingId) return;
    if (
      !window.confirm(
        "Cancel this Gaadiya delivery? This sends a real cancellation request.",
      )
    ) return;
    try {
      await call("/admin/cancel-booking", {
        bookingId: quoteBookingId,
        confirm: true,
      });
      quoteTrackingError = "";
      await refreshQuoteBooking();
    } catch (e) {
      quoteTrackingError = e instanceof Error
        ? e.message
        : "Could not cancel booking.";
      refreshQuoteBookingPanel();
    }
  }
  async function dismissQuoteBooking() {
    if (!quoteBookingId) return;
    try {
      await call("/admin/dismiss-booking", {
        bookingId: quoteBookingId,
        confirm: true,
      });
      quoteBookingId = null;
      quoteTracking = null;
      quoteTrackingError = "";
      refreshQuoteBookingPanel();
    } catch (e) {
      quoteTrackingError = e instanceof Error
        ? e.message
        : "Could not dismiss booking.";
      refreshQuoteBookingPanel();
    }
  }
  function drawQuoteCheck() {
    const pendingCount = quotePendingSelected.size;
    const quoteButton = pendingCount
      ? `Get quote for ${pendingCount} order${pendingCount === 1 ? "" : "s"}`
      : "Get real quote";
    const selectedOrders = (quotePending?.orders || []).filter((o: Job) =>
      quotePendingSelected.has(o.public_id)
    );
    const selectedPickup = quotePending?.pickup?.pin;
    render(root,html`
      <div class="dispatch-title"><h1>Delivery quote</h1><span class="dispatch-mode">Quote &amp; booking</span></div>
      <p>Get a real Gaadiya quote and, when ready, place a real delivery for one pending order. Group, Any-vehicle and scheduled booking remain quote-only for now.</p>
      ${gaadiyaSignedIn ? html`
        <section class="card" style="max-width:640px">
          <h2>Pending delivery orders</h2>
          <p class="small">Read-only from the live store. Select one or more orders to quote them together; leave all unchecked to use the manual sample route below.</p>
          <div class="actions" style="align-items:end;gap:12px">
            <label>Delivery date<input type="date" id="quote-pending-date" value="${quoteDay}"></label>
            <button type="button" id="quote-pending-refresh" class="secondary">Refresh</button>
          </div>
          <div id="quote-pending-orders">
            ${!quotePendingLoaded || quotePendingLoading
              ? html`<p>Loading current pending orders…</p>`
              : quotePendingError
              ? html`<p class="notice warn">${quotePendingError}</p>`
              : html`
                <p class="small">Pickup: ${quotePending?.pickup?.place || "Store pickup"} · ${
                  quotePending?.pickup?.pin
                    ? `${quotePending.pickup.pin.lat}, ${quotePending.pickup.pin.lng}`
                    : "pickup pin not configured"
                }</p>
                ${quotePending?.orders?.length
                  ? quotePending.orders.map((o: Job) => html`
                    <label style="display:flex;gap:8px;align-items:flex-start;padding:8px 0;border-top:1px solid var(--border)">
                      <input type="checkbox" style="width:auto;margin-top:4px" data-pending-order="${o.public_id}"
                        ${quotePendingSelected.has(o.public_id) ? "checked" : ""}
                        ${o.destination ? "" : "disabled"}>
                      <span><strong>${o.public_id}</strong> · ${o.name} · ${o.area} · ${o.when}
                        <br><span class="small">${o.message.split("\n").find((line: string) => line.startsWith("Order ")) || ""}</span>
                        ${o.address ? html`<br><span class="small">${o.address}</span>` : ""}
                        ${o.notes ? html`<br><span class="small"><strong>Driver note:</strong> ${o.notes}</span>` : ""}
                        ${o.warnings?.length ? html`<br><span class="small" style="color:#9b1c1c">${o.warnings.join(" · ")}</span>` : ""}
                      </span>
                    </label>`)
                  : html`<p>No undelivered delivery orders for ${quotePending?.day || quoteDay}.</p>`}
                <p class="small" id="quote-pending-route">${
                  selectedOrders.length && selectedPickup
                    ? html`<strong>Quote pickup:</strong> ${selectedPickup.lat}, ${selectedPickup.lng} · <strong>Drop-off:</strong> ${
                      selectedOrders.map((o: Job) =>
                        `${o.public_id}: ${o.destination.lat}, ${o.destination.lng}`
                      ).join(" → ")
                    }`
                    : selectedOrders.length
                    ? "Pickup pin is not configured."
                    : "No orders selected — quote will use the manual route below."
                }</p>`}
          </div>
        </section>
      ` : ""}
      ${gaadiyaSignedIn ? html`
        <section class="card" id="quote-booking-section" style="max-width:640px" ${quoteBookingId ? "" : "hidden"}>
          <h2>Current booking · live status</h2>
          <div id="quote-booking-body">${quoteBookingBody()}</div>
        </section>
      ` : ""}
      <section class="card" style="max-width:640px">
        <h2>${gaadiyaSignedIn ? "Route and options" : "Sign in to Gaadiya"}</h2>
        ${gaadiyaSignedIn ? html`
          <p>${selectedOrders.length
            ? "The selected order route and destination pin are used for the quote."
            : "Manual route points run from Malé to Hulhumalé. Edit either pair, or select pending orders above."}</p>
          <form id="preview">
            <div id="manual-route" ${selectedOrders.length ? "hidden" : ""}>
              <p class="small">Manual route points can be used for a quote only, or for a real test delivery if recipient name and phone are filled in.</p>
              <label>Pickup · latitude, longitude<input name="pickup" value="4.176432, 73.508402"></label>
              <label>Drop-off · latitude, longitude<input name="destination" value="4.2117, 73.5421"></label>
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
                <label>Recipient name (test delivery)<input name="testName" autocomplete="off"></label>
                <label>Recipient phone (test delivery)<input name="testPhone" type="tel" autocomplete="off"></label>
                <label>Address / drop-off label<input name="testAddress" autocomplete="off"></label>
                <label>Driver note<input name="testNotes" autocomplete="off"></label>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
              <label>Delivery<select name="speed">
                <option value="same_day" selected>Same-day (within 2 hours)</option>
                <option value="express">Express (30 minutes)</option>
              </select></label>
              <label>Delivery size<select name="size">
                <option value="small" selected>Small (up to 1 kg)</option>
                <option value="medium">Medium (up to 5 kg)</option>
                <option value="large">Large (up to 10 kg)</option>
                <option value="xlarge">Extra large (up to 50 kg)</option>
              </select></label>
              <label>Vehicle<select name="vehicle">
                <option value="any">Any</option>
                <option value="motorcycle" selected>Motorcycle</option>
                <option value="pickup">Pick-up</option>
              </select></label>
              <label>Pickup time<select name="schedule" id="gaadiya-schedule">
                <option value="now" selected>Pick up now</option>
                <option value="later">Schedule for future</option>
              </select></label>
              <label id="gaadiya-scheduled-wrap" hidden>Scheduled pickup date &amp; time<input name="scheduledAt" id="gaadiya-scheduled-at" type="datetime-local"></label>
            </div>
            <button class="primary" id="quote-submit" style="margin-block:16px">${quoteButton}</button>
          </form>
          <div id="rates" role="status"></div>
        ` : html`<p>Request a code on your registered phone, then paste it here.</p>`}
        <button id="gaadiya-auth" class="${gaadiyaSignedIn?"secondary":"primary"}">${gaadiyaSignedIn?"Sign out of Gaadiya":"Gaadiya login"}</button>
        <p role="status">${message}</p>
      </section>`);
    let lastQuote: Job | null = null;
    const clearRates = () => {
      lastQuote = null;
      root.querySelector("#rates")?.replaceChildren();
    };
    const pendingDate = root.querySelector<HTMLInputElement>(
      "#quote-pending-date",
    );
    if (pendingDate) {
      pendingDate.onchange = () => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(pendingDate.value)) return;
        quoteDay = pendingDate.value;
        quotePending = null;
        quotePendingError = "";
        quotePendingLoaded = false;
        quotePendingLoading = false;
        quotePendingSelected.clear();
        draw();
      };
    }
    const pendingRefresh = root.querySelector<HTMLButtonElement>(
      "#quote-pending-refresh",
    );
    if (pendingRefresh) {
      pendingRefresh.onclick = () => {
        quotePending = null;
        quotePendingError = "";
        quotePendingLoaded = false;
        quotePendingLoading = false;
        draw();
      };
    }
    const updateRouteFields = () => {
      const selected = (quotePending?.orders || []).filter((o: Job) =>
        quotePendingSelected.has(o.public_id)
      );
      const pickup = quotePending?.pickup?.pin;
      const manual = root.querySelector<HTMLElement>("#manual-route");
      if (manual) manual.hidden = selected.length > 0;
      const route = root.querySelector<HTMLElement>("#quote-pending-route");
      if (route) {
        render(
          route,
          selected.length && pickup
            ? html`<strong>Quote pickup:</strong> ${pickup.lat}, ${pickup.lng} · <strong>Drop-off:</strong> ${
              selected.map((o: Job) =>
                `${o.public_id}: ${o.destination.lat}, ${o.destination.lng}`
              ).join(" → ")
            }`
            : selected.length
            ? html`Pickup pin is not configured.`
            : html`No orders selected — quote will use the manual route below.`,
        );
      }
      const count = quotePendingSelected.size;
      const submit = root.querySelector<HTMLButtonElement>("#quote-submit");
      if (submit) {
        submit.textContent = count
          ? `Get quote for ${count} order${count === 1 ? "" : "s"}`
          : "Get real quote";
      }
      clearRates();
    };
    root.querySelectorAll<HTMLInputElement>("[data-pending-order]").forEach(
      (box) => {
        box.onchange = () => {
          const key = box.dataset.pendingOrder!;
          if (box.checked) quotePendingSelected.add(key);
          else quotePendingSelected.delete(key);
          updateRouteFields();
        };
      },
    );
    $("#gaadiya-auth").onclick=()=>run(gaadiyaLogin);
    bindQuoteBookingButtons();
    if(!gaadiyaSignedIn)return;
    if(!quotePendingLoaded && !quotePendingLoading){
      void loadQuotePending();
    }
    if(!quoteBookingLoaded) void loadLatestBooking();
    startQuotePolling();
    const form=$<HTMLFormElement>("#preview");
    const results=$("#rates");
    const schedule=$<HTMLSelectElement>("#gaadiya-schedule",form);
    const scheduledWrap=$<HTMLElement>("#gaadiya-scheduled-wrap",form);
    const scheduledAt=$<HTMLInputElement>("#gaadiya-scheduled-at",form);
    const syncSchedule=()=>{
      const later=schedule.value==="later";
      scheduledWrap.hidden=!later;
      scheduledAt.disabled=!later;
      scheduledAt.required=later;
      if(later&&!scheduledAt.min){
        const d=new Date(Date.now()+60000);
        const p=(n:number)=>String(n).padStart(2,"0");
        scheduledAt.min=`${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
      }
    };
    syncSchedule();
    schedule.onchange=()=>{syncSchedule();clearRates()};
    form.oninput=()=>clearRates();
    form.onsubmit=e=>{
      e.preventDefault();
      const fields=Object.fromEntries(new FormData(form)) as Record<string,string>;
      const selected=[...quotePendingSelected];
      const controls=form.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>("input,select,button");
      controls.forEach(c=>c.disabled=true);
      results.textContent="Checking rates…";
      run(async()=>{
        try {
          if(!selected.length&&(!fields.pickup.trim()||!fields.destination.trim())){
            throw Error("Enter pickup and drop-off points or select pending orders.");
          }
          let iso:string|undefined;
          if(fields.schedule==="later"){
            const when=new Date(fields.scheduledAt);
            if(!fields.scheduledAt||!Number.isFinite(when.getTime()))throw Error("Choose a valid future pickup date and time.");
            iso=when.toISOString();
          }
          const options={
            speed:fields.speed,size:fields.size,vehicle:fields.vehicle,
            schedule:fields.schedule,scheduledAt:iso,
          };
          const {rates,scheduledAt:when,orders:quotedOrders,points}=await call(
            "/admin/quote-check",
            selected.length
              ? { date:quoteDay, orderKeys:selected, ...options }
              : { pickup:fields.pickup,destination:fields.destination, ...options },
          );
          const speed=fields.speed==="express"?"Express (30 minutes)":"Same-day (within 2 hours)";
          const size={small:"Small (up to 1 kg)",medium:"Medium (up to 5 kg)",large:"Large (up to 10 kg)",xlarge:"Extra large (up to 50 kg)"}[fields.size]||fields.size;
          const vehicle={any:"Any",motorcycle:"Motorcycle",pickup:"Pick-up"}[fields.vehicle]||fields.vehicle;
          const scheduleText=when?`Scheduled pickup ${new Date(when).toLocaleString()}`:"Pick up now";
          const scope=quotedOrders?.length
            ? (quotedOrders.length===1?`Order ${quotedOrders[0]}`:`Group: ${quotedOrders.join(", ")}`)
            : "Manual route";
          const routeText=Array.isArray(points)&&points.length
            ? points.map((p:Job)=>`${p.lat}, ${p.lng}`).join(" → ")
            : "";
          const selectedOrder=selected.length===1
            ?(quotePending?.orders||[]).find((o:Job)=>o.public_id===selected[0])||null
            :null;
          const testName=(fields.testName||"").trim();
          const testPhone=(fields.testPhone||"").trim();
          let testOrder:Job|null=null;
          if(!selected.length&&testName&&testPhone){
            const destination=Array.isArray(points)&&points[1]
              ?{lat:Number(points[1].lat),lng:Number(points[1].lng)}
              :null;
            if(!destination||!Number.isFinite(destination.lat)||!Number.isFinite(destination.lng)){
              throw Error("Enter a valid drop-off coordinate for the test delivery.");
            }
            testOrder={
              public_id:`TEST-WEB-${testPhone.replace(/[^0-9A-Za-z]/g,"").slice(-12)||"recipient"}`,
              name:testName,phone:testPhone,
              address:(fields.testAddress||"").trim(),
              notes:(fields.testNotes||"").trim(),
              destination,
            };
          }
          const selectedRate=rates.length===1?rates[0]:null;
          lastQuote={
            date:quoteDay,
            orderKey:selected.length===1?selected[0]:(testOrder?testOrder.public_id:null),
            order:selectedOrder||testOrder,
            testOrder,
            speed:fields.speed,size:fields.size,vehicle:fields.vehicle,
            schedule:fields.schedule,total:selectedRate?.available?selectedRate.total:null,
            points:Array.isArray(points)?points:[],
          };
          const canBook=!!(lastQuote.orderKey&&lastQuote.order&&lastQuote.total!=null&&fields.vehicle!=="any"&&fields.schedule==="now");
          const bookWhy=selected.length>1
            ? "Group booking is not enabled yet; group quotes only."
            : fields.vehicle==="any"
            ? "Choose Motorcycle or Pick-up to book; vehicle Any is not mapped yet."
            : fields.schedule==="later"
            ? "Scheduled booking format is not confirmed yet; choose Pick up now."
            : !selected.length&&!testOrder
            ? "Select one pending order, or enter a recipient name and phone for a test delivery."
            : "No available rate to book.";
          render(results,html`<h3>Gaadiya rates (MVR)</h3>
            <p class="small">${scope} · ${speed} · ${size} · ${vehicle} · ${scheduleText}</p>
            ${routeText?html`<p class="small">Route sent: ${routeText}</p>`:""}
            ${rates.length?rates.map((r:Job)=>html`<p>${r.name||"Vehicle"} · ID ${r.id} · ${
              r.available
                ? html`Total <strong>MVR ${r.total}</strong>${r.expressExtra?html` <span class="small">(base MVR ${r.baseTotal} + express MVR ${r.expressExtra})</span>`:""}`
                : "Unavailable for this delivery size"
            }</p>`):"No rates returned for this vehicle and delivery size."}
            <p class="small">Totals shown in MVR from Gaadiya. Extra options such as door-to-door or ferry are not included.${when?" The pickup time is recorded for a future booking, but Gaadiya's quote endpoint has no schedule input, so this price is based on the current time.":""}</p>
            ${canBook
              ? html`<div class="actions" style="margin-top:12px"><button type="button" class="primary" id="book-delivery">Book real delivery · MVR ${lastQuote.total}</button></div>`
              : html`<p class="small">${bookWhy}</p>`}`);
          const bookButton=results.querySelector<HTMLButtonElement>("#book-delivery");
          if(bookButton&&lastQuote)bookButton.onclick=()=>openBookingDialog(lastQuote!);
        }catch(error){results.textContent=(error as Error).message}
        finally{controls.forEach(c=>c.disabled=false);syncSchedule()}
      });
    };
    function openBookingDialog(quote:Job){
      const order=quote.order;
      if(!order)return;
      const sizeLabel={small:"Small (up to 1 kg)",medium:"Medium (up to 5 kg)",large:"Large (up to 10 kg)",xlarge:"Extra large (up to 50 kg)"}[quote.size as string]||quote.size;
      const vehicleLabel=quote.vehicle==="pickup"?"Pick-up":"Motorcycle";
      const speedLabel=quote.speed==="express"?"Express (30 minutes)":"Same-day (within 2 hours)";
      const pickup=quote.points?.[0];
      const dialog=modal(html`
        <h2>Place real Gaadiya delivery</h2>
        <p><strong>Order ${quote.orderKey}</strong> · ${order.name}</p>
        <p><strong>Pickup:</strong> ${pickup?.lat}, ${pickup?.lng}<br>
        <strong>Drop-off:</strong> ${order.destination?.lat}, ${order.destination?.lng}</p>
        <p>${speedLabel} · ${sizeLabel} · ${vehicleLabel} · Pick up now</p>
        ${order.notes?html`<p><strong>Driver note:</strong> ${order.notes}</p>`:html`<p class="small">No driver note on this order.</p>`}
        <p>Quoted total: <strong>MVR ${quote.total}</strong></p>
        <p class="notice warn">This sends a real delivery request to Gaadiya and starts finding a driver. Check the route, receiver, note and fee first.</p>
        <div id="booking-result"></div>
        <div class="actions"><button type="button" class="primary" id="confirm-real-booking">Place real delivery · MVR ${quote.total}</button></div>
      `);
      const alert=dialog.querySelector<HTMLElement>("[role=alert]")!;
      alert.style.whiteSpace="pre-wrap";
      const confirm=dialog.querySelector<HTMLButtonElement>("#confirm-real-booking")!;
      const result=dialog.querySelector<HTMLElement>("#booking-result")!;
      confirm.onclick=async()=>{
        alert.hidden=true;alert.textContent="";
        confirm.disabled=true;confirm.textContent="Requesting delivery…";
        try{
          const booked=await call("/admin/book",{
            date:quote.date,orderKey:quote.orderKey,speed:quote.speed,
            size:quote.size,vehicle:quote.vehicle,schedule:"now",
            expectedTotal:quote.total,confirm:true,
            ...(quote.testOrder?{testOrder:quote.testOrder}:{}),
          });
          confirm.remove();
          message=`Delivery requested · ${booked.jobIdf}`;
          quoteBookingId=booked.bookingId;
          quoteBookingLoaded=true;
          quoteTracking={booking:{id:booked.bookingId,orderKey:booked.orderKey,jobIdf:booked.jobIdf,state:"searching",total:booked.total,error:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}};
          quoteTrackingError="";
          refreshQuoteBookingPanel();
          startQuotePolling();
          void refreshQuoteBooking();
          render(result,html`<div class="notice"><strong>Delivery requested.</strong> Job ID <strong>${booked.jobIdf}</strong> · drivers notified: ${booked.driverCount}. Live status is shown under Current booking.${booked.warning?html`<p class="notice warn">${booked.warning}</p>`:""}</div>`);
        }catch(error){
          alert.hidden=false;
          alert.textContent=error instanceof Error?error.message:"Booking failed.";
          confirm.disabled=false;
          confirm.textContent=`Place real delivery · MVR ${quote.total}`;
        }
      };
    }
  }
  function draw() {
    if(import.meta.env.VITE_LOCAL_QUOTE === "yes")return drawQuoteCheck();
    const counts = (...states: string[]) =>
      rows.filter((j) => states.includes(j.state)).length;
    const metrics = [
      ["Ready", counts("ready", "quoted")],
      ["Searching", counts("searching")],
      ["Assigned", counts("assigned", "arriving")],
      ["In progress", counts("picked_up", "transit")],
      ["Completed", counts("completed")],
      [
        "Outstanding",
        response.payments.filter((j: Job) => !j.paid_at).length,
      ],
      [
        "Paid out",
        cash(
          total(
            response.payments.filter((j: Job) => j.paid_at && j.day === date),
            "amount",
          ),
        ),
      ],
    ];
    render(
      root,
      html`
        <div class="dispatch-title">
          <h1>${report ? "Payments" : "Dispatch"}</h1>
          <span class="dispatch-mode">${response.mode.replace("_", " ")}</span>
          ${sim ? "" : html`<button id="gaadiya-auth" class="secondary">${gaadiyaSignedIn ? "Sign out of Gaadiya" : "Gaadiya login"}</button>`}
          <button id="switch" class="secondary">${report
            ? "Deliveries"
            : "Payments"}</button>
          <button id="refresh" class="secondary" aria-label="Refresh" title="Refresh">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" stroke-width="2" stroke-linecap="round"
              stroke-linejoin="round" aria-hidden="true">
              <path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7" />
            </svg>
          </button>
        </div>
        ${sim
          ? html`
            <p
              class="dispatch-note">Simulation only · No drivers will be booked or paid.</p>
          `
          : ""}
        <div class="dispatch-dates">
          <button id="today" aria-pressed="${String(
            date === response.today,
          )}">Today</button>
          <button id="tomorrow" aria-pressed="${String(
            date ===
              new Date(Date.parse(response.today) + 86400000).toISOString()
                .slice(0, 10),
          )}">Tomorrow</button>
          <input type="date" aria-label="Delivery date" id="when" value="${date}">
        </div>
        <p role="status">${message}</p>
        ${report ? payments() : html`
          <div class="dispatch-metrics">${metrics.map(([k, v]) =>
            html`<div><span>${k}</span><strong>${v}</strong></div>`
          )}</div>
          <div class="dispatch-search">
            <input aria-label="Find orders" type="search" id="find"
              placeholder="Order, customer or driver" value="${search}">
            <button id="filters" class="secondary" aria-expanded="${String(
              filtersOpen,
            )}"
              aria-controls="filter-fields">Filters${[
                  area,
                  state,
                  payment,
                  scenario === "standard" ? "" : scenario,
                ].filter(Boolean).length
                ? " •"
                : ""}</button>
          </div>
          <div id="filter-fields" class="dispatch-filters" ${filtersOpen
            ? ""
            : "hidden"}>
          <label>Area<select id="area">${options([
            "",
            ...unique(rows.map((j) => j.data.route.area)),
          ], area)}</select></label>
          <label>Status<select id="state">${options([
            "",
            ...unique(rows.map((j) => j.state)),
          ], state)}</select></label>
          <label>Payment<select id="payment">${options(
            ["", "Due", "Paid"],
            payment,
          )}</select></label>
          ${sim
            ? html`<label>Simulation<select id="scenario">${
              options([
                "standard",
                "no_drivers",
                "reassign",
                "missing_bank",
                "changed_fee",
                "unknown_fee",
                "timeout",
                "auth_expired",
                "network",
                "uncertain",
                "no_location",
              ], scenario)
            }</select></label>`
            : ""}
          </div>
          <div class="dispatch-batch" ${group.size || selected.size
            ? ""
            : "hidden"}>
            ${sim
              ? html`
                <span ${group.size ? "" : "hidden"}>${group.size === 1
                  ? "Select another ready order to group."
                  : "One driver · One payment"}</span><button id="group" class="primary"
                  ${group.size < 2 ? "hidden" : ""}>Quote group (${group
                    .size})</button>
              `
              : ""}
            <button id="bulk" class="primary" ${selected.size
              ? ""
              : "hidden"}>Dispatch selected (${selected.size})</button>
          </div>
          <div class="dispatch-grid" id="jobs"></div>
        `}
      `,
    );
    const changeDate = (v: string) => {
      if (v) location.search = "?tab=dispatch&date=" + v;
    };
    $("#today").onclick = () => changeDate(response.today);
    $("#tomorrow").onclick = () =>
      changeDate(
        new Date(Date.parse(response.today) + 86400000).toISOString().slice(
          0,
          10,
        ),
      );
    $<HTMLInputElement>("#when").onchange = (e) =>
      changeDate((e.target as HTMLInputElement).value);
    $("#switch").onclick = () => {
      report = !report;
      draw();
    };
    $("#refresh").onclick = () => run(load);
    if (!sim) $("#gaadiya-auth").onclick = () => run(gaadiyaLogin);
    if (report) {
      $<HTMLSelectElement>("#period").onchange = (e) => {
        period = (e.target as HTMLSelectElement).value;
        draw();
      };
      root.querySelectorAll<HTMLButtonElement>("[data-jump]").forEach((el) =>
        el.onclick = () => {
          const p = response.payments.find((j: Job) =>
            j.id === el.dataset.jump
          );
          location.search = "?tab=dispatch&date=" + p.date + "&find=" +
            encodeURIComponent(p.key);
        }
      );
      $("#export").onclick = () => {
        const fields = [
          "key",
          "driver",
          "area",
          "date",
          "charge",
          "quote",
          "amount",
          "paid_at",
          "paid_by",
          "reference",
          "allocations",
        ];
        const data = [
          fields,
          ...response.payments.filter((j: Job) =>
            root.querySelector('[data-jump="' + j.id + '"]')
          ).map((j: Job) =>
            fields.map((k) =>
              k === "allocations" ? JSON.stringify(j.allocations || []) : j[k]
            )
          ),
        ];
        const csv = data.map((row) =>
          row.map((v: unknown) =>
            '"' +
            String(v ?? "").replace(/^([\s=+@-])/, "'$1").replaceAll(
              '"',
              '""',
            ) + '"'
          ).join(",")
        ).join("\r\n");
        const a = document.createElement("a");
        a.download = response.mode + "-payments-laari.csv";
        a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      };
      return;
    }
    function filter() {
      const list = rows.filter((j) =>
        (!state || state === j.state) &&
        (!area || area === j.data.route.area) &&
        (!payment ||
          (payment === "Paid" ? j.paid_at : j.amount && !j.paid_at)) &&
        [
          j.key,
          j.data.route.customer,
          j.data.driver?.name,
          ...(j.data.stops || []).flatMap((
            o: Job,
          ) => [o.key, o.route.customer]),
        ].join(" ")
          .toLowerCase().includes(search.toLowerCase())
      );
      render(
        $("#jobs"),
        list.length
          ? html`${list.map(card)}`
          : html`<p>No deliveries match these filters.</p>`,
      );
      root.querySelectorAll<HTMLElement>("article").forEach((el) => {
        const j = rows[Number(el.dataset.index)];
        const checkbox = $<HTMLInputElement>("input", el);
        if (checkbox) {
          checkbox.onchange = () => {
            const set = j.state === "ready" ? group : selected;
            const value = j.state === "ready" ? j.key : j.id;
            if (checkbox.checked) set.add(value);
            else set.delete(value);
            draw();
            root.querySelector<HTMLInputElement>(
              'article[data-index="' + rows.indexOf(j) + '"] input',
            )?.focus({ preventScroll: true });
          };
        }
        el.querySelectorAll<HTMLButtonElement>("[data-do]").forEach((btn) =>
          btn.onclick = () =>
            run(async () => {
              const a = btn.dataset.do!;
              if (a === "delivered" || a === "failed") {
                const stop = j.data.stops.find((o: Job) =>
                  o.outcome === "pending"
                );
                const reason = a === "failed"
                  ? prompt("Why was " + stop.key + " unsuccessful?")
                  : "";
                if (a === "failed" && !reason?.trim()) return;
                if (!confirm("Mark " + stop.key + " " + a + "?")) return;
                await post(j, "stop", {
                  stop: stop.key,
                  outcome: a,
                  reason,
                  confirm: true,
                });
                await load();
                const updated = rows.find((row: Job) => row.id === j.id);
                if (updated && running.includes(updated.state)) {
                  await track(updated);
                }
                return;
              }
              if (a === "track") return track(j);
              if (a === "chat") return chat(j);
              if (a === "pay") return pay(j);
              if (
                ["dispatch", "cancel", "discard", "correct", "resolve"]
                  .includes(a) &&
                !confirm(
                  response.mode + " · " + a + " " + j.key + " · " +
                    cash(j.quote) + "?",
                )
              ) return;
              const extra: Job = { confirm: true };
              if (a === "resolve") {
                if (
                  !confirm(
                    "Has Gaadiya confirmed that no job was booked? This permits another dispatch.",
                  )
                ) return;
                extra.reason = prompt("Record the provider confirmation");
                if (!extra.reason) return;
              }
              if (a === "complete") {
                extra.reason = prompt(
                  `Complete ${j.key} by hand? Only do this once the customer has the order and the driver can't complete it in the Gaadiya app. Our site stops following the job; Gaadiya isn't told.\n\nWhy?`,
                  "Driver lost connection",
                )?.trim();
                if (!extra.reason) return;
              }
              if (a === "correct") {
                extra.reason = prompt("Reason for reopening payment");
                if (!extra.reason) return;
              }
              if (a === "fee") {
                const v = prompt(
                  "Final delivery fee in MVR. It is saved as a transport expense." +
                    (j.data.boat
                      ? " If the driver waited for the boat, add the waiting charge (about MVR 34)."
                      : ""),
                  j.quote != null ? (j.quote / 100).toFixed(2) : "",
                );
                if (!v) return;
                extra.amount = feeInput(v);
              }
              await post(j, a, extra);
              selected.delete(j.id);
              await load();
            })
        );
      });
    }
    $("#filters").onclick = () => {
      filtersOpen = !filtersOpen;
      $("#filter-fields").hidden = !filtersOpen;
      $("#filters").setAttribute("aria-expanded", String(filtersOpen));
    };
    $("#find").oninput = (e) => {
      search = (e.target as HTMLInputElement).value;
      filter();
    };
    root.querySelectorAll("select").forEach((el) =>
      el.onchange = () => {
        if (el.id === "area") area = el.value;
        if (el.id === "state") state = el.value;
        if (el.id === "payment") payment = el.value;
        if (el.id === "scenario") scenario = el.value;
        $("#filters").textContent =
          [area, state, payment, scenario === "standard" ? "" : scenario].some(
              Boolean,
            )
            ? "Filters •"
            : "Filters";
        filter();
      }
    );
    if (sim) {
      $("#group").onclick = () =>
        run(async () => {
          const result = await call(endpoint, {
            action: "group",
            date,
            keys: [...group],
            scenario,
          });
          group.clear();
          state = area = payment = "";
          search = result.key;
          message = "Review the stop order and combined quote before dispatch.";
          await load();
        });
    }
    $("#bulk").onclick = () =>
      run(async () => {
        const queue = rows.filter((j) =>
          selected.has(j.id) && j.state === "quoted"
        );
        if (
          !queue.length ||
          !confirm(
            response.mode + " · Dispatch " + queue.map((j) =>
              j.key + " " + cash(j.quote)
            ).join(", ") + "?",
          )
        ) return;
        const failed: string[] = [];
        async function worker() {
          while (queue.length) {
            const j = queue.shift()!;
            try {
              await post(j, "dispatch", { confirm: true });
            } catch {
              failed.push(j.key);
            }
          }
        }
        await Promise.all([worker(), worker()]);
        selected.clear();
        message = failed.length
          ? "Check delivery status for " + failed.join(", ")
          : "Dispatch results updated.";
        await load();
      });
    filter();
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    message = "";
    try {
      await fn();
    } catch (e) {
      message = (e as Error).message;
      if (root.isConnected) $("[role=status]", root).textContent = message;
    } finally {
      busy = false;
    }
  }
  await load();
  // Not "busy": a button pressed during a check must still work.
  let checking = false, checked = Date.now(), lost = "";
  const timer = setInterval(async () => {
    if (!root.isConnected) {
      clearInterval(timer);
      return;
    }
    if (
      checking || busy || sim || report || document.hidden ||
      root.querySelector("dialog") ||
      document.activeElement?.closest("input,select")
    ) return;
    // Every 4 seconds while a driver is being found, every 30 after that.
    const all = Date.now() - checked >= 30000;
    const jobs = rows.filter((j) =>
      j.state === "searching" || all && running.includes(j.state)
    );
    if (!jobs.length) return;
    checking = true;
    if (all) checked = Date.now();
    const status = $("[role=status]", root);
    try {
      await inPairs(jobs, async (j) => {
        await post(j, "reconcile");
      });
      await load(true);
      if (lost && message === lost) {
        message = "";
        $("[role=status]", root).textContent = "";
      }
      lost = "";
    } catch (e) {
      message = lost = (e as Error).message;
      if (status.isConnected) status.textContent = message;
    } finally {
      checking = false;
    }
  }, 4000);
}
