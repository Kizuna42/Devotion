// Zero-dependency checks for index.html: schedule data integrity,
// local asset references, and runtime behaviour of the inline script.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createHash } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "inline <script> not found");
const script = scriptMatch[1];

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}\n  ${error.message}`);
  }
}

class StubElement {
  constructor(id) {
    this.id = id;
    this.textContent = "";
    this.innerHTML = "";
    this.dataset = {};
    this.hidden = false;
    this.value = "";
    this.attributes = {};
    this.listeners = {};
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  focus() { this.focused = true; }
  scrollIntoView() { this.scrolled = true; }
}

function run({ storage, confirmResult = true, today = "2026-05-01T09:00:00" } = {}) {
  const elements = new Map();
  const markup = html.slice(0, html.indexOf("<script>"));
  const ids = new Set([...markup.matchAll(/ id="([^"]+)"/g)].map(match => match[1]));
  const get = (id) => {
    if (!elements.has(id)) {
      const list = elements.get("timeline")?.innerHTML || "";
      assert.ok(ids.has(id) || list.includes(`id="${id}"`), "missing element #" + id);
      elements.set(id, new StubElement(id));
    }
    return elements.get(id);
  };
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [today]));
    }
  }
  const context = {
    console,
    localStorage: storage,
    window: { confirm: () => confirmResult, addEventListener() {} },
    document: {
      getElementById: (id) => get(id),
    },
    Date: FixedDate,
  };
  vm.runInNewContext(`${script}\n;globalThis.__state = { READINGS, getCompleted: () => completed };`, context);
  return { context, get, state: context.__state };
}

function memoryStorage(initial) {
  const data = new Map(initial === undefined ? [] : [["devotionBibleSchedule:v2:completed", initial]]);
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
  };
}

const { state } = run({ storage: memoryStorage() });
const READINGS = state.READINGS;
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

test("schedule has 70 sequential days", () => {
  assert.equal(READINGS.length, 70);
  READINGS.forEach((reading, index) => assert.equal(reading.day, index + 1));
});

test("dates are consecutive and weekdays match", () => {
  READINGS.forEach((reading, index) => {
    const date = new Date(`${reading.date}T00:00:00Z`);
    assert.equal(WEEKDAYS[date.getUTCDay()], reading.weekday, `day ${reading.day} weekday`);
    if (index > 0) {
      const prev = new Date(`${READINGS[index - 1].date}T00:00:00Z`);
      assert.equal(date - prev, 86400000, `day ${reading.day} is not the day after day ${reading.day - 1}`);
    }
  });
});

test("every reading has a known section, title and passage", () => {
  const sections = new Set(["神を発見 S1", "神を発見 S2", "従う", "成熟"]);
  for (const reading of READINGS) {
    assert.ok(sections.has(reading.section), `day ${reading.day} section ${reading.section}`);
    assert.ok(reading.title.trim(), `day ${reading.day} title`);
    assert.ok(reading.passage.trim(), `day ${reading.day} passage`);
  }
});

test("all 70 readings match the original M28 data, including punctuation", () => {
  const hash = createHash("sha256").update(JSON.stringify(READINGS)).digest("hex");
  assert.equal(hash, "10d825c04a2880922bacc7f1a006ac31681585be20d66823973755ff979aa0a5");
});

test("summary end date matches the last reading", () => {
  const last = READINGS[READINGS.length - 1].date.split("-").map(Number);
  const { get } = run({ storage: memoryStorage() });
  assert.ok(get("schedule-period").textContent.endsWith(`${last[1]}/${last[2]}`));
});

test("local asset references exist", () => {
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1])
    .filter((ref) => !/^(?:https?:|data:|#|mailto:)/.test(ref));
  for (const ref of refs) assert.ok(existsSync(join(root, ref)), `missing ${ref}`);
});

const KEY = "devotionBibleSchedule:v2:completed";
const after = "2026-12-15T09:00:00";
const allDays = READINGS.map(({day}) => day);
function toggle(get, day) {
  get("timeline").listeners.click({ target: { closest: () => ({ dataset: { toggle: String(day) } }) } });
}
function click(get, id) {
  get(id).listeners.click();
}
function rows(get) {
  return [...get("timeline").innerHTML.matchAll(/data-toggle="(\d+)"/g)].map(match => +match[1]);
}

test("first visit is empty and never writes a default", () => {
  const storage = memoryStorage();
  const { get } = run({ storage, today: after });
  assert.equal(storage.getItem(KEY), null);
  assert.equal(get("completed-count").textContent, "0 / 70");
  assert.equal(get("summary-title").textContent, READINGS[0].title);
  assert.equal(get("today-button").hidden, true);
});

test("the previous 12-day seed and sparse v2 progress are preserved verbatim", () => {
  for (const raw of [JSON.stringify(allDays.slice(0,12)), "[70, 3, 1]", "[]"]) {
    const storage = memoryStorage(raw);
    const { state } = run({ storage });
    assert.equal(storage.getItem(KEY), raw);
    assert.deepEqual([...state.getCompleted()], JSON.parse(raw));
  }
});

test("out-of-range and non-integer stored values are ignored", () => {
  const { get, state } = run({ storage: memoryStorage(JSON.stringify([1, 2, 0, 71, 999, "3", 2.5])) });
  assert.deepEqual([...state.getCompleted()], [1, 2]);
  assert.equal(get("completed-count").textContent, "2 / 70");
  assert.equal(get("progress-percent").textContent, "3%");
});

test("invalid progress is never overwritten, even on edit", () => {
  for (const raw of ["{not json", "{}", "42", "null", ""]) {
    const storage = memoryStorage(raw);
    const { state, get } = run({ storage });
    assert.equal(state.getCompleted().size, 0);
    assert.ok(get("storage-warning").textContent);
    toggle(get, 2);
    assert.equal(storage.getItem(KEY), raw);
  }
});

test("unreadable localStorage still allows edits in memory only", () => {
  let writes = 0;
  const storage = { getItem() { throw Error(); }, setItem() { writes++; } };
  const { get } = run({ storage });
  toggle(get, 13);
  assert.equal(get("completed-count").textContent, "1 / 70");
  assert.ok(get("storage-warning").textContent);
  assert.equal(writes, 0);
});

test("quota failure is visible and a later successful save clears it", () => {
  const storage = memoryStorage("[2]");
  const write = storage.setItem;
  storage.setItem = () => { throw Error("quota"); };
  const { get } = run({ storage });
  toggle(get, 3);
  assert.equal(storage.getItem(KEY), "[2]");
  assert.ok(get("storage-warning").textContent);
  storage.setItem = write;
  click(get, "retry-button");
  assert.equal(storage.getItem(KEY), "[2,3]");
  assert.equal(get("storage-warning").textContent, "");
});

test("editing and undo retain the sorted v2 format", () => {
  const storage = memoryStorage("[1]");
  const { get } = run({ storage });
  toggle(get, 2);
  assert.equal(storage.getItem(KEY), "[1,2]");
  toggle(get, 1);
  assert.equal(storage.getItem(KEY), "[2]");
  click(get, "undo-button");
  assert.equal(storage.getItem(KEY), "[1,2]");
  assert.equal(get("undo-button").hidden, true);
});

test("reset requires confirmation and can be undone", () => {
  const storage = memoryStorage(JSON.stringify(allDays.slice(0,15)));
  const cancelled = run({ storage, confirmResult: false });
  click(cancelled.get, "reset-button");
  assert.equal(cancelled.get("completed-count").textContent, "15 / 70");
  const { get } = run({ storage, confirmResult: true });
  click(get, "reset-button");
  assert.equal(storage.getItem(KEY), "[]");
  click(get, "undo-button");
  assert.equal(get("completed-count").textContent, "15 / 70");
});

test("today and first unread are distinct, before and after the plan use first unread", () => {
  const { get } = run({ storage: memoryStorage("[1]") });
  assert.equal(get("summary-kicker").textContent, "今日の箇所");
  assert.equal(get("today-button").dataset.target, "day-6");
  assert.equal(get("next-button").dataset.target, "day-2");
  for (const today of ["2025-01-01T21:00:00", after]) {
    const page = run({ storage: memoryStorage("[1,3]"), today });
    assert.equal(page.get("summary-title").textContent, READINGS[1].title);
    assert.equal(page.get("today-button").hidden, true);
  }
});

test("the primary action advances, finishes, and undo reopens the last day", () => {
  const storage = memoryStorage(JSON.stringify(allDays.slice(0,69)));
  const { get } = run({ storage, today: after });
  click(get, "mark-button");
  assert.equal(get("completed-count").textContent, "70 / 70");
  assert.equal(get("mark-button").hidden, true);
  assert.equal(get("next-button").hidden, true);
  assert.match(get("summary-title").textContent, /70/);
  click(get, "undo-button");
  assert.equal(get("summary-title").textContent, READINGS[69].title);
  assert.equal(get("mark-button").hidden, false);
});

test("section and reading status filters combine without changing progress", () => {
  const storage = memoryStorage("[1,18]");
  const { get } = run({ storage, today: after });
  assert.equal(rows(get).length, 70);
  click(get, "filter-done");
  assert.deepEqual(rows(get), [1,18]);
  get("section-filter").value = "神を発見 S2";
  get("section-filter").listeners.change();
  assert.deepEqual(rows(get), [18]);
  toggle(get, 18);
  assert.equal(rows(get).length, 0);
  assert.equal(get("empty").hidden, false);
  click(get, "filter-unread");
  assert.equal(rows(get).length, 16);
  click(get, "next-button");
  assert.equal(rows(get).length, 70);
  assert.equal(get("day-2").scrolled, true);
  assert.equal(storage.getItem(KEY), "[1]");
});

test("a stale tab cannot replace progress saved elsewhere", () => {
  const storage = memoryStorage("[1]");
  const { get } = run({ storage });
  storage.setItem(KEY, "[1,2]");
  toggle(get, 3);
  assert.equal(storage.getItem(KEY), "[1,2]");
  assert.ok(get("storage-warning").textContent);
});

test("undo of a list edit restores the row and its keyboard focus", () => {
  const { get } = run({ storage: memoryStorage(), today: after });
  click(get, "filter-unread");
  toggle(get, 48);
  assert.equal(get("check-49").focused, true);
  click(get, "undo-button");
  assert.equal(get("check-48").focused, true);
});

test("each reading has a stable labelled toggle and signals changes", () => {
  const { get } = run({ storage: memoryStorage(), today: after });
  const checks = () => get("timeline").innerHTML.match(/aria-pressed="false"/g).length;
  assert.equal(checks(), 70);
  toggle(get, 2);
  assert.equal(checks(), 69);
  assert.match(get("status").textContent, /2日目を既読/);
  assert.ok(get("timeline").innerHTML.includes('aria-label="2日目「神が人を創造する」を読んだ"'));
});

test("jumping from a filtered list reveals today's reading and sets focus", () => {
  const { get } = run({ storage: memoryStorage("[1]") });
  click(get, "filter-done");
  click(get, "today-button");
  assert.equal(rows(get).length, 70);
  assert.equal(get("day-6").focused, true);
});

test("a new reader can finish all 70 days, reload and reopen any day", () => {
  const storage = memoryStorage();
  const { get } = run({ storage, today: after });
  for (const reading of READINGS) {
    assert.equal(get("summary-title").textContent, reading.title);
    assert.equal(get("summary-passage").textContent, reading.passage);
    assert.equal(get("next-button").dataset.target, "day-" + reading.day);
    click(get, "mark-button");
  }
  const page = run({ storage, today: after });
  assert.equal(page.get("review-button").hidden, false);
  assert.equal(page.get("progress").value, 70);
  click(page.get, "filter-unread");
  assert.equal(page.get("empty").hidden, false);
  click(page.get, "review-button");
  assert.equal(rows(page.get).length, 70);
  toggle(page.get, 18);
  assert.equal(page.get("summary-title").textContent, READINGS[17].title);
  assert.equal(page.get("progress").value, 69);
});

test("all local navigation anchors resolve and ids are unique", () => {
  const markup = html.slice(0, html.indexOf("<script>"));
  const ids = [...markup.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of markup.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(id));
  assert.ok(markup.includes('role="status"'));
  assert.ok(markup.includes('role="alert"'));
});

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
