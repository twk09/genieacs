// Shared helpers for the virtual parameters in this folder.
// config/apply-config.mjs puts this file in front of every virtual parameter
// script (files whose name starts with "_" are not virtual parameters).
//
// Date.now() is the session start time inside the sandbox, so values the
// default provision already fetched in this session are reused without an
// extra RPC.
const vpNow = Date.now();
const vpHourly = Date.now(3600000);
const vpDaily = Date.now(86400000);

// "Device.WiFi.Radio.1." or "Device.Ethernet.Link.1,Device.X" -> first object
// path without the trailing dot
function vpObject(ref) {
  let s = String(ref || "")
    .split(",")[0]
    .trim()
    .replace(/\.$/, "");
  if (s && !s.startsWith("Device.")) s = `Device.${s}`;
  return s === "Device." ? "" : s;
}

// "Device.IP.Interface.3.IPv4Address.1.IPAddress", 4 -> "Device.IP.Interface.3"
const vpPrefix = (path, segs) => path.split(".").slice(0, segs).join(".");

function vpStr(wrapper) {
  return wrapper.size && wrapper.value ? String(wrapper.value[0] ?? "") : "";
}

function vpIpv4(s) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return null;
  return s.split(".").map(Number);
}

// Rows of a TR-181 table: { "<row path>": { field: value } }
function vpRows(table, fields, ts) {
  const segs = table.split(".").length + 1;
  const rows = {};
  for (const f of fields)
    for (const p of declare(`${table}.*.${f}`, { value: ts })) {
      const row = vpPrefix(p.path, segs);
      (rows[row] = rows[row] || {})[f] = p.value ? p.value[0] : undefined;
    }
  return rows;
}

// The IP interface that carries the WAN address: { iface, ip } or null.
// 1. interface of the IPv4 default route, if it has a usable address
// 2. otherwise the lowest interface that is not a DHCP server (LAN) interface,
//    preferring public and carrier-grade NAT (100.64/10) addresses over
//    private ones
function vpWan() {
  const addrs = [];
  for (const p of declare("Device.IP.Interface.*.IPv4Address.*.IPAddress", {
    value: vpNow,
  })) {
    const ip = p.value ? String(p.value[0]) : "";
    const a = vpIpv4(ip);
    if (
      !a ||
      a[0] === 0 ||
      a[0] === 127 ||
      a[0] >= 224 ||
      (a[0] === 169 && a[1] === 254)
    )
      continue;
    const priv =
      a[0] === 10 ||
      (a[0] === 172 && a[1] >= 16 && a[1] <= 31) ||
      (a[0] === 192 && a[1] === 168);
    addrs.push({ iface: vpPrefix(p.path, 4), ip, priv });
  }
  if (!addrs.length) return null;

  declare("Device.Routing.Router.*", { path: vpHourly });
  declare("Device.Routing.Router.*.IPv4Forwarding.*", { path: vpHourly });
  const routes = vpRows(
    "Device.Routing.Router.*.IPv4Forwarding",
    ["Enable", "DestIPAddress", "DestSubnetMask", "Interface"],
    vpHourly,
  );
  for (const r of Object.values(routes)) {
    if (r.Enable === false) continue;
    const dest = String(r.DestIPAddress ?? "");
    const mask = String(r.DestSubnetMask ?? "");
    if ((dest && dest !== "0.0.0.0") || (mask && mask !== "0.0.0.0")) continue;
    const hit = addrs.find((x) => x.iface === vpObject(r.Interface));
    if (hit) return hit;
  }

  const lan = new Set();
  for (const p of declare("Device.DHCPv4.Server.Pool.*.Interface", {
    value: vpDaily,
  }))
    if (p.value) lan.add(vpObject(p.value[0]));

  const idx = (x) => Number(x.iface.split(".")[3]) || 0;
  const wan = addrs
    .filter((x) => !lan.has(x.iface))
    .sort((a, b) => a.priv - b.priv || idx(a) - idx(b));
  return wan[0] || null;
}

// The first (lowest numbered) SSID on a radio of this band, e.g. "2.4GHz".
// Guest SSIDs come after the main one on the same radio.
function vpSsid(band) {
  const norm = (s) =>
    String(s || "")
      .replace(/\s/g, "")
      .toUpperCase();
  const radios = new Set();
  for (const p of declare("Device.WiFi.Radio.*.OperatingFrequencyBand", {
    value: vpDaily,
  }))
    if (p.value && norm(p.value[0]) === norm(band))
      radios.add(vpPrefix(p.path, 4));
  if (!radios.size) return null;

  let best = null;
  for (const p of declare("Device.WiFi.SSID.*.LowerLayers", {
    value: vpDaily,
  })) {
    if (!p.value || !radios.has(vpObject(p.value[0]))) continue;
    const row = vpPrefix(p.path, 4);
    if (!best || Number(row.split(".")[3]) < Number(best.split(".")[3]))
      best = row;
  }
  return best;
}

// Script body for SSID_2G / SSID_5G. Writing the virtual parameter renames
// the SSID it points at.
function vpSsidParam(band) {
  const ssid = vpSsid(band);
  if (!ssid) return { writable: false, value: ["", "xsd:string"] };
  if (args[1].value) {
    const v = String(args[1].value[0]);
    declare(`${ssid}.SSID`, null, { value: v });
    return { writable: true, value: [v, "xsd:string"] };
  }
  const v = vpStr(declare(`${ssid}.SSID`, { value: vpNow }));
  return { writable: true, value: [v, "xsd:string"] };
}
