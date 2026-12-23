"use strict";
const el = (id) => document.getElementById(id);
let view = "Dashboard",
  rows = [],
  active,
  items = [],
  geometry,
  page,
  selected;
let generation = 0;
let catalogRequest = 0;
async function request(url, options) {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (response.status === 401) location.replace("/admin");
  if (!response.ok)
    throw new Error((await response.json()).detail || "Request failed.");
  return response.status === 204 ? null : response.json();
}
function run(action) {
  el("error").textContent = "";
  return action().catch((error) => {
    el("error").textContent = error.message;
  });
}
function node(tag, text, className) {
  const n = document.createElement(tag);
  n.textContent = text;
  if (className) n.className = className;
  return n;
}
function button(label, action) {
  const b = node("button", label);
  b.onclick = () => run(action);
  return b;
}
function listing() {
  const dashboard = view === "Dashboard";
  const terms = dashboard ? "" : el("search").value.toLowerCase();
  const list = el("rows");
  list.replaceChildren();
  for (const row of rows) {
    if (
      (dashboard && !row.arrived) ||
      ![row.name, row.insurer, row.type, row.status, row.key]
        .join(" ")
        .toLowerCase()
        .includes(terms)
    )
      continue;
    const line = node("article", "", "row"),
      info = node("div", "");
    const date = row.arrived
      ? new Date(row.arrived * 1000).toLocaleString()
      : "Existing form";
    info.append(
      node("strong", row.name),
      node(
        "span",
        [
          row.insurer,
          row.type === "acroform" ? "Fillable PDF" : "Scanned PDF",
          date,
        ]
          .filter(Boolean)
          .join(" · "),
        "meta",
      ),
    );
    line.append(info);
    if (row.status === "Blank copy needed") {
      const label = node("label", "Supply a confirmed blank PDF ");
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "application/pdf";
      input.onchange = () =>
        run(async () => {
          const file = input.files[0];
          if (
            !file ||
            !confirm(
              "Confirm that this entire PDF is blank and contains no patient details.",
            )
          )
            return;
          input.disabled = true;
          try {
            const result = await request("/admin/forms/" + row.key + "/blank", {
              method: "POST",
              body: file,
              headers: { "X-Confirmed-Blank": "yes" },
            });
            await refresh();
            await openForm(
              rows.find((r) => r.key === row.key) || {
                ...row,
                target: result.target,
                status: "Needs review",
              },
            );
          } finally {
            input.disabled = false;
          }
        });
      label.append(input);
      info.append(node("span", row.status, "meta"));
      line.append(label);
    } else if (row.status === "Storage incomplete") {
      line.append(node("span", "Storage incomplete · Retry the upload"));
    } else line.append(button(row.status, () => openForm(row)));
    list.append(line);
  }
  if (!list.children.length)
    list.append(
      node("p", dashboard ? "No new arrivals." : "No matching forms."),
    );
}
async function refresh() {
  const ticket = ++catalogRequest;
  const latest = await request("/admin/forms");
  if (ticket !== catalogRequest || JSON.stringify(rows) === JSON.stringify(latest)) return;
  rows = latest;
  if (!active) listing();
}
function show(name) {
  generation++;
  active = null;
  view = name;
  el("viewer").hidden = true;
  el("catalog").hidden = false;
  el("title").textContent = name;
  el("search").hidden = name === "Dashboard";
  for (const id of ["dashboard", "forms"])
    el(id).setAttribute("aria-current", String(id === name.toLowerCase()));
  listing();
  return refresh();
}
function inventory(mapping) {
  const widgets = mapping.widget_inventory || [];
  const result = widgets.map((w) => {
    const answer = w.interpretation;
    const related = mapping.fields.filter(
      (f) => f.pdf_field_name === w.name && f.label === answer?.label,
    );
    const state =
      !answer || answer.understood === false
        ? "unresolved"
        : answer.include
          ? "eligible"
          : "excluded";
    const box = geometry.inventory[w.id];
    return {
      name: answer?.label || w.name || w.id,
      state,
      detail: { widget: w, fields: related },
      boxes: box ? [box] : [],
      page: w.page,
    };
  });
  for (const f of mapping.fields) {
    if (result.some((i) => i.detail.fields?.includes(f))) continue;
    const boxes = [
      ...(f.box ? [f.box] : geometry.widgets[f.pdf_field_name] || []),
      ...Object.values(f.option_boxes || {}),
    ];
    result.push({
      name: f.label || f.id,
      state:
        f.signature ||
        f.already_filled ||
        (f.filled_by && f.filled_by !== "doctor")
          ? "excluded"
          : "eligible",
      detail: f,
      boxes,
    });
  }
  const interpreted = new Set([
    ...widgets.map((w) => w.name),
    ...mapping.fields.map((f) => f.pdf_field_name),
  ]);
  for (const [name, boxes] of Object.entries(geometry.widgets)) {
    if (!interpreted.has(name))
      result.push({
        name,
        state: "unresolved",
        detail: { name, interpretation: null },
        boxes,
      });
  }
  return result;
}
async function openForm(row) {
  const ticket = ++generation,
    base = "/admin/forms/" + row.target;
  const [mapping, layout] = await Promise.all([
    request(base + "/json"),
    request(base + "/geometry"),
  ]);
  if (ticket !== generation) return;
  geometry = layout;
  active = row;
  items = inventory(mapping);
  selected = null;
  page = 1;
  el("catalog").hidden = true;
  el("viewer").hidden = false;
  el("name").textContent = row.name;
  el("raw").href = base + "/json";
  el("pdf").href = base + "/pdf";
  el("status").textContent = row.status;
  el("pages").replaceChildren(
    ...geometry.pages.map((_, i) => new Option(String(i + 1), String(i + 1))),
  );
  render();
}
function render() {
  el("image").src = "/admin/forms/" + active.target + "/pages/" + page;
  el("boxes").replaceChildren();
  el("fields").replaceChildren();
  el("details").textContent = selected
    ? JSON.stringify(selected.detail, null, 2)
    : "Select a field to inspect its stored interpretation.";
  const [width, height] = geometry.pages[page - 1];
  for (const item of items) {
    const usable = item.boxes.filter(
      (b) => b.w > 0 && b.h > 0 && Number.isFinite(b.x) && Number.isFinite(b.y),
    );
    const visible = usable.filter((b) => b.page === page);
    if (!visible.length && (usable.length || (item.page && item.page !== page)))
      continue;
    const choose = () => {
      selected = item;
      render();
    };
    const title =
      item.name +
      " · " +
      item.state +
      (usable.length ? "" : " · No coordinates");
    const row = node("button", title, "field");
    row.onclick = choose;
    if (selected === item) row.classList.add("selected");
    el("fields").append(row);
    for (const b of visible) {
      const box = node("button", "", "box " + item.state);
      Object.assign(box.style, {
        left: (100 * b.x) / width + "%",
        top: (100 * b.y) / height + "%",
        width: (100 * b.w) / width + "%",
        height: (100 * b.h) / height + "%",
      });
      box.title = title;
      box.setAttribute("aria-label", title);
      if (selected === item) box.classList.add("selected");
      box.onclick = () => {
        choose();
        el("fields")
          .querySelector(".selected")
          ?.scrollIntoView({ block: "nearest" });
      };
      el("boxes").append(box);
    }
  }
}
async function decide(status) {
  const row = active;
  await request("/admin/forms/" + row.target + "/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  if (active === row) el("status").textContent = status;
  await refresh();
}
el("pages").onchange = () => {
  page = Number(el("pages").value);
  selected = null;
  render();
};
el("image").onerror = () => {
  el("error").textContent = "The page preview could not be loaded.";
};
el("reviewed").onclick = () => run(() => decide("Reviewed"));
el("correct").onclick = () => run(() => decide("Needs correction"));
el("dashboard").onclick = () => run(() => show("Dashboard"));
el("forms").onclick = () => run(() => show("Forms"));
el("search").oninput = listing;
el("logout").onclick = () =>
  run(async () => {
    await request("/admin/logout", { method: "POST" });
    location.replace("/admin");
  });
async function poll() {
  if (!active && !document.hidden) await run(refresh);
  setTimeout(poll, 10000);
}
run(() => show("Dashboard")).finally(() => setTimeout(poll, 10000));
