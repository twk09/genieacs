#!/usr/bin/env node
// Checks the parameter paths used by the UI (config/ui/*.yaml), the
// provisions (config/provisions/*.js) and the virtual parameters
// (config/virtual-parameters/*.js) against what devices actually report,
// using the NBI. Read-only unless --live is given.
//
//   node tools/check-fields.mjs                       # recent devices, summary
//   node tools/check-fields.mjs --device <ID>         # one device, details
//   node tools/check-fields.mjs --device <ID> --live  # also ask the CPE now
//
// Run with --help for all options.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
const parseYaml = YAML.parse;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HELP = `Usage: node tools/check-fields.mjs [options]

  --nbi URL           NBI base URL (default http://127.0.0.1:7557 or $GENIEACS_NBI_URL)
  --device ID         Check one device in detail (otherwise: fleet summary)
  --query JSON        NBI device query for the fleet summary
                      (default: devices that informed in the last --hours),
                      e.g. '{"_tags":"TR098"}' for TR-098 devices only
  --hours N           Window for the default query (default 24)
  --limit N           Max devices in the fleet summary (default 50)
  --path P            Extra path to check (repeatable, wildcards allowed)
  --stale-hours N     Flag values older than N hours before the last inform (default 24)
  --live              With --device: send refresh tasks to the CPE for the
                      problem paths (connection request), then re-check.
                      This starts CWMP sessions on that device.
  --max-tasks N       Max refresh tasks with --live (default 10)
  --json              Print machine-readable JSON instead of text
`;

// ---------------------------------------------------------------- arguments
const opts = {
  nbi: process.env.GENIEACS_NBI_URL || "http://127.0.0.1:7557",
  hours: 24,
  limit: 50,
  staleHours: 24,
  maxTasks: 10,
  paths: [],
};
{
  const a = process.argv.slice(2);
  const need = (i) => {
    if (i + 1 >= a.length) throw new Error(`Missing value for ${a[i]}`);
    return a[i + 1];
  };
  for (let i = 0; i < a.length; i++) {
    switch (a[i]) {
      case "-h":
      case "--help":
        process.stdout.write(HELP);
        process.exit(0);
        break;
      case "--nbi":
        opts.nbi = need(i++).replace(/\/$/, "");
        break;
      case "--device":
        opts.device = need(i++);
        break;
      case "--query":
        opts.query = JSON.parse(need(i++));
        break;
      case "--hours":
        opts.hours = Number(need(i++));
        break;
      case "--limit":
        opts.limit = Number(need(i++));
        break;
      case "--path":
        opts.paths.push(need(i++));
        break;
      case "--stale-hours":
        opts.staleHours = Number(need(i++));
        break;
      case "--max-tasks":
        opts.maxTasks = Number(need(i++));
        break;
      case "--live":
        opts.live = true;
        break;
      case "--json":
        opts.json = true;
        break;
      default:
        console.error(`Unknown option ${a[i]}\n\n${HELP}`);
        process.exit(2);
    }
  }
  if (opts.live && !opts.device) {
    console.error("--live needs --device: it contacts the CPE.");
    process.exit(2);
  }
}

// ------------------------------------------------------------ field sources
const PATH_RE =
  /\b(?:Device|InternetGatewayDevice|DeviceID|VirtualParameters)(?:\.[\w\-*]+)+/g;
// Roots that every device has, whatever its data model
const COMMON_ROOTS = new Set(["DeviceID", "VirtualParameters", "Tags"]);
const unquote = (s) => String(s).replace(/^'(.*)'$/, "$1");

function loadUiFields() {
  const fields = [];
  const dir = join(ROOT, "config/ui");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
    const doc = parseYaml(readFileSync(join(dir, file), "utf8"));
    const add = (path, label, kind) =>
      fields.push({ source: `ui/${file}`, label, path, kind });
    const walk = (node, ctx) => {
      if (Array.isArray(node)) return node.forEach((n) => walk(n, ctx));
      if (!node || typeof node !== "object") return;
      const label = node.label ? unquote(node.label) : ctx.label;
      if (typeof node.parameter === "string") {
        const tokens = node.parameter.match(PATH_RE) || [];
        const table = node.type === "'parameter-table'";
        for (const t of tokens)
          add(table ? `${t}.*` : t, label, table ? "table" : "field");
        if (table && Array.isArray(node.childParameters)) {
          for (const c of node.childParameters) {
            if (typeof c.parameter === "string")
              add(
                `${node.parameter}.*.${c.parameter}`,
                `${label} / ${unquote(c.label ?? c.parameter)}`,
                "column",
              );
          }
        }
      }
      if (typeof node.filter === "string")
        for (const t of node.filter.match(PATH_RE) || [])
          add(t, `${label ?? "filter"} (filter)`, "filter");
      if (node.type === "'summon-button'" && Array.isArray(node.parameters))
        for (const p of node.parameters)
          add(String(p), "summon button", "summon");
      for (const [k, v] of Object.entries(node)) {
        if (k === "childParameters") continue;
        if (v && typeof v === "object") walk(v, { label });
      }
    };
    walk(doc, {});
  }
  return fields;
}

function loadDeclarations() {
  const decls = [];
  const files = ["provisions", "virtual-parameters"].flatMap((d) =>
    readdirSync(join(ROOT, "config", d))
      .filter((f) => f.endsWith(".js") && !f.endsWith(".example.js"))
      .map((f) => `${d}/${f}`),
  );
  for (const file of files) {
    const src = readFileSync(join(ROOT, "config", file), "utf8");
    const re = /declare\(\s*"([^"]+)"\s*,\s*\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(src))) {
      const attrs = [...m[2].matchAll(/(\w+)\s*:/g)].map((x) => x[1]);
      decls.push({ file, path: m[1], attrs });
    }
    // discover("A.B.*", t) in default.js declares {path} on every level
    for (const d of src.matchAll(/\bdiscover\(\s*"([^"]+)"/g)) {
      const segs = d[1].split(".");
      for (let i = 1; i < segs.length; i++)
        decls.push({
          file,
          path: `${segs.slice(0, i).join(".")}.*`,
          attrs: ["path"],
        });
    }
  }
  return decls;
}

// --------------------------------------------------------------- data model
// NBI devices are nested objects; leaves carry _value/_type, every node
// _timestamp/_writable/_object.
function flatten(dev) {
  const map = new Map();
  const walk = (node, prefix) => {
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith("_") || !v || typeof v !== "object") continue;
      const p = prefix ? `${prefix}.${k}` : k;
      const isLeaf = "_value" in v || "_type" in v;
      map.set(p, {
        object: !isLeaf,
        value: Array.isArray(v._value) ? v._value[0] : v._value,
        hasValue: "_value" in v,
        ts: v._timestamp ? new Date(v._timestamp).getTime() : null,
        writable: v._writable,
      });
      if (!isLeaf) walk(v, p);
    }
  };
  walk(dev, "");
  return map;
}

const patternCache = new Map();
function toRegex(pattern) {
  let r = patternCache.get(pattern);
  if (!r) {
    const src = pattern
      .split(".")
      .map((s) =>
        s === "*" ? "[^.]+" : s.replace(/[\\^$+?()[\]{}|-]/g, "\\$&"),
      )
      .join("\\.");
    r = new RegExp(`^${src}$`);
    patternCache.set(pattern, r);
  }
  return r;
}
const matchKeys = (pattern, map) =>
  [...map.keys()].filter((k) => toRegex(pattern).test(k));

function rootOf(map) {
  if (
    map.has("Device") &&
    [...map.keys()].some((k) => k.startsWith("Device.DeviceInfo"))
  )
    return "Device";
  if (map.has("InternetGatewayDevice")) return "InternetGatewayDevice";
  return map.has("Device") ? "Device" : "?";
}

// A few common TR-181 -> TR-098 equivalents, for devices with the IGD root
const TR098 = [
  [/^Device\.DeviceInfo\./, "InternetGatewayDevice.DeviceInfo."],
  [/^Device\.ManagementServer\./, "InternetGatewayDevice.ManagementServer."],
  [
    /^Device\.IP\.Interface\.[^.]+\.IPv4Address\.[^.]+\.IPAddress$/,
    "InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WAN*Connection.*.ExternalIPAddress",
  ],
  [
    /^Device\.WiFi\.SSID\.([^.]+)\.SSID$/,
    "InternetGatewayDevice.LANDevice.*.WLANConfiguration.$1.SSID",
  ],
  [
    /^Device\.WiFi\.SSID\.([^.]+)\.BSSID$/,
    "InternetGatewayDevice.LANDevice.*.WLANConfiguration.$1.BSSID",
  ],
  [
    /^Device\.WiFi\.Radio\.([^.]+)\.Channel$/,
    "InternetGatewayDevice.LANDevice.*.WLANConfiguration.$1.Channel",
  ],
  [
    /^Device\.Hosts\.Host\.([^.]+)\.(\w+)$/,
    "InternetGatewayDevice.LANDevice.*.Hosts.Host.$1.$2",
  ],
  [/^Device\.WANDevice\./, "InternetGatewayDevice.WANDevice."],
];

function check(pattern, map, lastInform, root) {
  const keys = matchKeys(pattern, map);
  const res = {
    pattern,
    matches: keys.length,
    status: "OK",
    sample: [],
    notes: [],
  };
  const patternRoot = pattern.split(".")[0];
  if (
    !keys.length &&
    root !== "?" &&
    patternRoot !== root &&
    !COMMON_ROOTS.has(patternRoot)
  ) {
    res.status = "WRONG_ROOT";
    return res;
  }
  if (!keys.length) {
    res.status = "MISSING";
    // Closest ancestor that exists tells "object missing" from "leaf missing"
    const segs = pattern.split(".");
    for (let i = segs.length - 1; i > 0; i--) {
      const anc = segs.slice(0, i).join(".");
      if (matchKeys(anc, map).length) {
        res.ancestor = anc;
        // The table exists but has no rows: nothing to show, not a config
        // problem (e.g. no LAN clients connected right now)
        if (segs[i] === "*") {
          res.status = "EMPTY_TABLE";
          res.table = anc;
          const counts = matchKeys(`${anc}NumberOfEntries`, map)
            .filter((k) => map.get(k).hasValue)
            .map((k) => `${k} = ${JSON.stringify(map.get(k).value)}`);
          res.notes.push(
            `table ${anc} exists with no rows${counts.length ? ` (${counts.slice(0, 3).join(", ")})` : ""}`,
          );
        } else res.notes.push(`deepest existing ancestor: ${anc}`);
        break;
      }
    }
    return res;
  }
  const leaves = keys.map((k) => [k, map.get(k)]).filter(([, n]) => !n.object);
  if (!leaves.length) {
    res.status = "OK";
    res.notes.push(`${keys.length} object instance(s)`);
    return res;
  }
  const withValue = leaves.filter(([, n]) => n.hasValue);
  const nonEmpty = withValue.filter(
    ([, n]) => n.value !== "" && n.value != null,
  );
  if (!withValue.length) res.status = "NOT_FETCHED";
  else if (!nonEmpty.length) res.status = "EMPTY";
  else if (nonEmpty.length < leaves.length) res.status = "PARTIAL";
  const staleBefore = lastInform - opts.staleHours * 3600e3;
  const stale = withValue.filter(([, n]) => n.ts && n.ts < staleBefore);
  if (stale.length && res.status === "OK") res.status = "STALE";
  if (stale.length) {
    const oldest = Math.min(...stale.map(([, n]) => n.ts));
    res.notes.push(
      `${stale.length}/${withValue.length} value(s) older than ${opts.staleHours}h before last inform (oldest ${new Date(oldest).toISOString()})`,
    );
  }
  res.sample = leaves
    .slice(0, 4)
    .map(
      ([k, n]) =>
        `${k} = ${n.hasValue ? JSON.stringify(n.value) : "<no value>"}`,
    );
  return res;
}

const GENERIC_LEAVES = new Set([
  "Alias",
  "Status",
  "Enable",
  "Name",
  "Type",
  "Description",
  "Value",
  "LowerLayers",
]);

function suggest(pattern, map) {
  const out = new Set();
  const root = rootOf(map);
  if (root === "InternetGatewayDevice" && pattern.startsWith("Device.")) {
    for (const [re, rep] of TR098) {
      if (!re.test(pattern)) continue;
      const alt = pattern.replace(re, rep);
      for (const k of matchKeys(alt, map).slice(0, 3))
        out.add(
          `TR-098 equivalent: ${k} = ${JSON.stringify(map.get(k).value)}`,
        );
    }
  }
  // Same path with every numeric index generalized
  const general = pattern.replace(/\.\d+(?=\.|$)/g, ".*");
  if (general !== pattern)
    for (const k of matchKeys(general, map)
      .filter((k) => map.get(k).hasValue)
      .slice(0, 5))
      out.add(`other index: ${k} = ${JSON.stringify(map.get(k).value)}`);
  // Same leaf name elsewhere. Generic names (Alias, Status, ...) only count
  // when the nearest named object matches too, e.g. "SSID" in SSID.*.SSID.
  const segs = pattern.split(".");
  const leaf = segs[segs.length - 1];
  if (leaf !== "*") {
    const named = (p) =>
      p
        .split(".")
        .slice(0, -1)
        .filter((x) => x !== "*" && !/^\d+$/.test(x))
        .pop();
    const parentName = named(pattern);
    const generic = GENERIC_LEAVES.has(leaf);
    const hits = [...map.keys()].filter(
      (k) =>
        k.endsWith(`.${leaf}`) &&
        map.get(k).hasValue &&
        (!generic || named(k) === parentName),
    );
    hits.sort((a, b) => (named(b) === parentName) - (named(a) === parentName));
    for (const k of hits.slice(0, 5))
      out.add(`same name: ${k} = ${JSON.stringify(map.get(k).value)}`);
  }
  return [...out].slice(0, 6);
}

// ----------------------------------------------------------------------- NBI
async function nbi(path, init) {
  const res = await fetch(opts.nbi + path, init).catch((e) => {
    throw new Error(
      `Cannot reach the NBI at ${opts.nbi} (${e.cause?.code ?? e.message}). Use --nbi or GENIEACS_NBI_URL.`,
    );
  });
  const text = await res.text();
  if (!res.ok && res.status !== 202)
    throw new Error(
      `NBI ${init?.method ?? "GET"} ${path}: ${res.status} ${res.statusText} ${text.slice(0, 200)}`,
    );
  return { status: res.status, body: text ? safeJson(text) : null };
}
const safeJson = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};
const q = (o) => encodeURIComponent(JSON.stringify(o));

async function getDevice(id) {
  const { body } = await nbi(`/devices/?query=${q({ _id: id })}`);
  if (!body?.length) throw new Error(`Device not found: ${id}`);
  return body[0];
}

async function getFaults(id) {
  return (await nbi(`/faults/?query=${q({ device: id })}`)).body ?? [];
}

// Traces exist only while someone has the device's "debug trace" view open
// in the UI (or for DEBUG_TRACE_TTL seconds afterwards).
async function getTraceFaults(id) {
  let traces;
  try {
    traces =
      (
        await nbi(
          `/traces/?query=${q({ device: id })}&sort=${q({ timestamp: 1 })}&limit=2000`,
        )
      ).body ?? [];
  } catch {
    return null;
  }
  const out = { messages: traces.length, faults: [], requests: {} };
  let lastRequest = null;
  for (const t of traces) {
    const body = t.body ?? "";
    const rpc = body.match(
      /<(?:cwmp:)?(GetParameterValues|GetParameterNames|SetParameterValues|AddObject|DeleteObject)>/,
    );
    if (rpc) {
      const names = [
        ...body.matchAll(
          /<(?:string|ParameterPath|Name|ObjectName)>([^<]*)<\//g,
        ),
      ].map((m) => m[1]);
      lastRequest = { rpc: rpc[1], names, at: t.timestamp };
      out.requests[rpc[1]] = (out.requests[rpc[1]] ?? 0) + 1;
    }
    for (const f of body.matchAll(
      /<FaultCode>(\d+)<\/FaultCode>\s*<FaultString>([^<]*)</g,
    )) {
      const params = [
        ...body.matchAll(
          /<ParameterName>([^<]*)<\/ParameterName>\s*<FaultCode>(\d+)/g,
        ),
      ].map((m) => `${m[1]} (${m[2]})`);
      out.faults.push({
        at: t.timestamp,
        code: f[1],
        message: f[2],
        request: lastRequest,
        params,
      });
    }
  }
  return out;
}

// --------------------------------------------------------------- reporting
// Statuses that do not count as a problem in the fleet summary
const FINE = new Set(["OK", "WRONG_ROOT", "EMPTY_TABLE"]);
const STATUS_ORDER = [
  "WRONG_ROOT",
  "MISSING",
  "NOT_FETCHED",
  "EMPTY",
  "PARTIAL",
  "EMPTY_TABLE",
  "STALE",
  "OK",
];

// Returns [{ title, items }] for problems visible in config/ alone
function staticFindings(fields, decls) {
  const groups = new Map();
  const add = (title, item) => {
    if (!groups.has(title)) groups.set(title, new Set());
    groups.get(title).add(item);
  };
  const valueDecls = decls.filter((d) => d.attrs.includes("value"));
  // A UI wildcard ("Host.*.HostName") is covered by a declaration with "*" there
  const covered = (p) =>
    valueDecls.some((d) => toRegex(d.path).test(p.replace(/\*/g, "X")));
  for (const f of fields) {
    if (f.path.startsWith("DeviceID.") || f.kind === "table") continue;
    if (!covered(f.path))
      add(
        "Shown in the UI but not refreshed by any provision (value fetched only at bootstrap, or never)",
        f.path,
      );
  }
  // A wildcard in an object position ("Hosts.Host.*.HostName") walks table rows
  for (const d of decls) {
    if (!d.attrs.includes("value") || d.attrs.includes("path")) continue;
    const i = d.path.indexOf(".*.");
    if (i < 0) continue;
    const table = d.path.slice(0, i);
    const discovered = decls.some(
      (o) => o.attrs.includes("path") && toRegex(o.path).test(`${table}.X`),
    );
    if (!discovered)
      add(
        "Table rows never re-discovered (no {path: ...}): new rows stay invisible, removed rows cause CPE fault 9005",
        table,
      );
  }
  for (const f of fields)
    if (/\.\d+(\.|$)/.test(f.path))
      add(
        "Fixed instance numbers (may point at a different row on other models)",
        f.path,
      );
  for (const f of [...fields, ...decls])
    if (/^Device\.(WANDevice|LANDevice)\./.test(f.path))
      add("TR-098 object under the TR-181 root (can never exist)", f.path);
  return [...groups].map(([title, items]) => ({ title, items: [...items] }));
}

function printFindings(findings) {
  console.log("Static findings in config/:");
  for (const g of findings) {
    console.log(`\n  ${g.title}: ${g.items.length}`);
    for (const i of g.items) console.log(`    - ${i}`);
  }
}

function allPatterns(fields, decls) {
  const seen = new Map();
  for (const f of fields)
    if (!seen.has(f.path)) seen.set(f.path, `${f.source}: ${f.label}`);
  for (const d of decls) if (!seen.has(d.path)) seen.set(d.path, d.file);
  for (const p of opts.paths) seen.set(p, "--path");
  return seen;
}

async function deviceReport(id, patterns) {
  const dev = await getDevice(id);
  const map = flatten(dev);
  const lastInform = dev._lastInform
    ? new Date(dev._lastInform).getTime()
    : Date.now();
  const root = rootOf(map);
  const results = [];
  for (const [pattern, where] of patterns) {
    if (pattern.startsWith("DeviceID.")) continue;
    const r = check(pattern, map, lastInform, root);
    r.where = where;
    if (r.status !== "OK" && r.status !== "EMPTY_TABLE")
      r.suggestions = suggest(pattern, map);
    results.push(r);
  }
  results.sort(
    (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status),
  );
  return {
    id,
    root,
    lastInform: dev._lastInform,
    params: map.size,
    results,
    map,
  };
}

function printDevice(rep) {
  console.log(
    `\n=== ${rep.id}  root=${rep.root}  lastInform=${rep.lastInform}  parameters=${rep.params}`,
  );
  const wrong = rep.results.filter((r) => r.status === "WRONG_ROOT");
  if (wrong.length) {
    console.log(
      `\n[WRONG_ROOT] ${wrong.length} path(s) use a root this device does not have (it uses ${rep.root}); they always show empty.`,
    );
    for (const r of wrong.filter((r) => r.suggestions?.length))
      console.log(
        `    ${r.pattern}\n      -> ${r.suggestions.join("\n      -> ")}`,
      );
  }
  // Paths missing because a whole object is absent are listed under that object
  const subtrees = new Map();
  for (const r of rep.results) {
    if (r.status !== "MISSING" || !r.ancestor) continue;
    if (r.suggestions?.length) continue;
    const segs = r.pattern.split(".");
    const missingObj = segs
      .slice(0, r.ancestor.split(".").length + 1)
      .join(".");
    // Leaf missing in an object that exists: group under the object
    const key =
      missingObj === r.pattern ? `${r.ancestor}|leaf` : `${missingObj}|object`;
    if (!subtrees.has(key)) subtrees.set(key, []);
    subtrees.get(key).push(r);
  }
  const grouped = new Set();
  // Tables without rows: one line per table instead of one per column
  const emptyTables = new Map();
  for (const r of rep.results) {
    if (r.status !== "EMPTY_TABLE") continue;
    if (!emptyTables.has(r.table)) emptyTables.set(r.table, []);
    emptyTables.get(r.table).push(r);
  }
  for (const [table, list] of emptyTables) {
    console.log(
      `\n[EMPTY_TABLE] ${list[0].notes[0]}; ${list.length} path(s) under it have nothing to show:`,
    );
    for (const r of list.slice(0, 4))
      console.log(`    ${r.pattern}   (${r.where})`);
    if (list.length > 4) console.log(`    ... and ${list.length - 4} more`);
    for (const r of list) grouped.add(r);
  }
  for (const [key, list] of subtrees) {
    if (list.length < 2) continue;
    const [obj, kind] = key.split("|");
    console.log(
      kind === "object"
        ? `\n[MISSING] ${obj} does not exist on this device; ${list.length} path(s) under it are empty:`
        : `\n[MISSING] ${obj} exists but does not have these ${list.length} parameter(s):`,
    );
    for (const r of list.slice(0, 6))
      console.log(`    ${r.pattern}   (${r.where})`);
    if (list.length > 6) console.log(`    ... and ${list.length - 6} more`);
    for (const r of list) grouped.add(r);
  }
  for (const r of rep.results) {
    if (r.status === "OK" || r.status === "WRONG_ROOT" || grouped.has(r))
      continue;
    console.log(`\n[${r.status}] ${r.pattern}   (${r.where})`);
    for (const n of r.notes) console.log(`    ${n}`);
    for (const s of r.sample) console.log(`    ${s}`);
    for (const s of r.suggestions ?? []) console.log(`    -> ${s}`);
  }
  const ok = rep.results.filter((r) => r.status === "OK").length;
  console.log(`\n${ok}/${rep.results.length} paths OK`);
}

// Pick what to ask the CPE for: the object above the first wildcard, or the
// leaf itself. The "refresh" handler discovers missing objects on the way.
function liveTargets(results) {
  const targets = new Map();
  for (const r of results) {
    if (r.status === "OK") continue;
    const i = r.pattern.indexOf(".*");
    if (i > 0)
      targets.set(r.pattern.slice(0, i), {
        name: "refreshObject",
        objectName: r.pattern.slice(0, i),
      });
    else
      targets.set(r.pattern, {
        name: "getParameterValues",
        parameterNames: [r.pattern],
      });
  }
  // Drop targets already covered by a broader one
  const keys = [...targets.keys()];
  for (const k of keys)
    if (keys.some((o) => o !== k && k.startsWith(`${o}.`))) targets.delete(k);
  return [...targets.entries()].slice(0, opts.maxTasks);
}

async function live(rep, patterns) {
  const started = Date.now();
  const targets = liveTargets(rep.results);
  if (!targets.length) return console.log("\nNothing to refresh.");
  console.log(`\n--- live: sending ${targets.length} task(s) to ${rep.id}`);
  for (const [target, task] of targets) {
    const t0 = Date.now();
    const r = await nbi(
      `/devices/${encodeURIComponent(rep.id)}/tasks?connection_request&timeout=30000`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(task),
      },
    ).catch((e) => ({ status: 0, body: e.message }));
    const state =
      r.status === 200
        ? "done"
        : r.status === 202
          ? "queued (CPE did not complete it within 30s; check faults/connection request)"
          : `error ${r.body}`;
    console.log(
      `  ${task.name} ${target}: ${state} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
  }
  const after = await deviceReport(rep.id, patterns);
  const before = new Map(rep.results.map((r) => [r.pattern, r.status]));
  console.log("\n--- live: changes after asking the CPE");
  let changed = 0;
  for (const r of after.results) {
    const b = before.get(r.pattern);
    if (b !== r.status) {
      changed++;
      console.log(
        `  ${r.pattern}: ${b} -> ${r.status}${r.sample[0] ? `   ${r.sample[0]}` : ""}`,
      );
    }
  }
  if (!changed) console.log("  no status changed");
  const asked = targets.map(([t]) => t);
  const coveredBy = (p) => asked.some((t) => p === t || p.startsWith(`${t}.`));
  const still = after.results.filter(
    (r) => r.status === "MISSING" && coveredBy(r.pattern),
  );
  if (still.length) {
    console.log(
      `\n  Confirmed by the CPE: ${still.length} path(s) do not exist on this device:`,
    );
    for (const r of still)
      console.log(
        `    ${r.pattern}${r.suggestions?.length ? `\n      -> ${r.suggestions[0]}` : ""}`,
      );
  }
  const notAsked = after.results.filter(
    (r) =>
      r.status !== "OK" && r.status !== "WRONG_ROOT" && !coveredBy(r.pattern),
  ).length;
  if (notAsked)
    console.log(
      `\n  ${notAsked} other problem path(s) were not asked (--max-tasks ${opts.maxTasks}); raise it to cover them.`,
    );
  const newFaults = (await getFaults(rep.id)).filter(
    (f) => new Date(f.timestamp).getTime() >= started,
  );
  for (const f of newFaults)
    console.log(`  NEW FAULT ${f.code}: ${f.message} (channel ${f.channel})`);
  return after;
}

// --------------------------------------------------------------------- main
async function main() {
  const fields = loadUiFields();
  const decls = loadDeclarations();
  const patterns = allPatterns(fields, decls);
  const findings = staticFindings(fields, decls);

  if (opts.device) {
    const rep = await deviceReport(opts.device, patterns);
    const faults = await getFaults(opts.device);
    const traces = await getTraceFaults(opts.device);
    if (opts.json) {
      delete rep.map;
      console.log(
        JSON.stringify({ findings, report: rep, faults, traces }, null, 2),
      );
      return;
    }
    printFindings(findings);
    printDevice(rep);
    console.log(`\n--- faults stored for this device: ${faults.length}`);
    for (const f of faults)
      console.log(
        `  ${f.code} (channel ${f.channel}, retries ${f.retries}, ${f.timestamp}): ${f.message}${f.detail?.faultCode ? ` [CPE ${f.detail.faultCode} ${f.detail.faultString ?? ""}]` : ""}`,
      );
    if (traces === null)
      console.log("\n--- traces: not readable through this NBI");
    else if (!traces.messages)
      console.log(
        "\n--- traces: none captured (open the device's debug trace view in the UI, then re-run)",
      );
    else {
      console.log(
        `\n--- traces: ${traces.messages} message(s), RPCs ${JSON.stringify(traces.requests)}, ${traces.faults.length} CPE fault(s)`,
      );
      for (const f of traces.faults) {
        console.log(
          `  ${f.at} CPE fault ${f.code} ${f.message}${f.request ? ` after ${f.request.rpc} of ${f.request.names.length} name(s)` : ""}`,
        );
        for (const p of f.params) console.log(`      rejected: ${p}`);
        if (f.code === "9005" && f.request?.names?.length > 1)
          console.log(
            `      GenieACS clears all ${f.request.names.length} names of this request on 9005: ${f.request.names.slice(0, 8).join(", ")}${f.request.names.length > 8 ? ", ..." : ""}`,
          );
      }
    }
    if (opts.live) await live(rep, patterns);
    return;
  }

  // Fleet summary
  const query = opts.query ?? {
    _lastInform: {
      $gt: new Date(Date.now() - opts.hours * 3600e3).toISOString(),
    },
  };
  const { body: list } = await nbi(
    `/devices/?query=${q(query)}&projection=_id&limit=${opts.limit}`,
  );
  if (!list?.length) throw new Error("No devices matched the query");
  const stats = new Map();
  const roots = {};
  const productOf = (id) => id.split("-").slice(1, -1).join("-") || id;
  for (const { _id } of list) {
    const rep = await deviceReport(_id, patterns);
    roots[rep.root] = (roots[rep.root] ?? 0) + 1;
    for (const r of rep.results) {
      let s = stats.get(r.pattern);
      if (!s)
        stats.set(
          r.pattern,
          (s = { where: r.where, counts: {}, products: {} }),
        );
      s.counts[r.status] = (s.counts[r.status] ?? 0) + 1;
      if (!FINE.has(r.status))
        s.products[productOf(_id)] = (s.products[productOf(_id)] ?? 0) + 1;
    }
  }
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          findings,
          devices: list.length,
          roots,
          paths: Object.fromEntries(stats),
        },
        null,
        2,
      ),
    );
    return;
  }
  printFindings(findings);
  console.log(
    `\nChecked ${list.length} device(s); data model roots: ${JSON.stringify(roots)}`,
  );
  if (Object.keys(roots).length > 1)
    console.log(
      "Mixed TR-181 (Device) and TR-098 (InternetGatewayDevice) devices: paths for the other root show as WRONG_ROOT and are empty in the UI for those devices.",
    );
  console.log("Paths that are not OK on every device (worst first):\n");
  // WRONG_ROOT is reported once above and an empty table is not a config
  // problem; rank by the other statuses
  const fine = (s) => [...FINE].reduce((n, k) => n + (s.counts[k] ?? 0), 0);
  const rows = [...stats.entries()].filter(([, s]) => fine(s) < list.length);
  rows.sort((a, b) => fine(a[1]) - fine(b[1]));
  for (const [p, s] of rows) {
    const counts = STATUS_ORDER.filter((k) => s.counts[k])
      .map((k) => `${k}=${s.counts[k]}`)
      .join(" ");
    const prods = Object.entries(s.products)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, v]) => `${k}:${v}`)
      .join(", ");
    console.log(
      `  ${p}\n      ${counts}   (${s.where})${prods ? `\n      affected product classes: ${prods}` : ""}`,
    );
  }
  console.log(
    "\nDrill into one device with --device <ID>, and add --live to ask the CPE directly.",
  );
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
