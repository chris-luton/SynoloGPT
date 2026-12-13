// The assistant's tools: fixed, read-only DSM queries. The model can only pick a tool and fill in
// the few arguments each one allows; it can never name a DSM API or method itself.
//
// Every result goes through redact() (drops anything that looks like a secret) and is trimmed to
// keep requests small.

const MAX_CHARS = 14000;
const SECRET_KEY = /(pass(word|wd)?|secret|token|private|otp|cookie|credential|^sid$|api_?key|auth_?key|psk)/i;

export function redact(v) {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) =>
      [k, SECRET_KEY.test(k) && x !== null && typeof x !== "boolean" && x !== "" ? "<redacted>" : redact(x)]));
  }
  return v;
}
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
const gb = (bytes) => (bytes == null ? null : Math.round(Number(bytes) / 1e9 * 10) / 10);

function finish(obj) {
  let s = JSON.stringify(redact(obj));
  if (s.length > MAX_CHARS) s = s.slice(0, MAX_CHARS) + ` ...[trimmed: ${s.length - MAX_CHARS} more characters]`;
  return s;
}
async function q(dsm, api, v, m, p) {
  const r = await dsm.call(api, v, m, p);
  return r.success ? r.data : { error: `DSM error ${r.error?.code} from ${api} ${m}` };
}

const DISKS = { "Drive 1": "/dev/sda", "Drive 2": "/dev/sdb", "Drive 3": "/dev/sdc", "Drive 4": "/dev/sdd" };

export const TOOLS = [
  {
    name: "system_overview",
    description: "Model, DSM version, uptime, temperature, CPU and memory use, and update settings.",
    parameters: {},
    run: async (dsm) => {
      const info = await q(dsm, "SYNO.Core.System", 3, "info");
      const util = await q(dsm, "SYNO.Core.System.Utilization", 1, "get");
      const upg = await q(dsm, "SYNO.Core.Upgrade.Setting", 4, "get");
      const sec = await q(dsm, "SYNO.Core.Upgrade.AutoUpgrade.Security", 2, "get");
      return {
        system: pick(info, ["model", "firmware_ver", "firmware_date", "up_time", "sys_temp", "temperature_warning", "ram_size", "time", "time_zone_desc"]),
        cpu_percent: util?.cpu ? Number(util.cpu.user_load ?? 0) + Number(util.cpu.system_load ?? 0) : util?.error,
        memory: util?.memory ? pick(util.memory, ["real_usage", "total_real", "avail_real", "swap_usage"]) : util?.error,
        update_settings: upg, security_auto_update: sec,
      };
    },
  },
  {
    name: "storage_health",
    description: "Volumes (size, use, status), storage pools, and every drive (model, temperature, health, SMART status, bad sector count, remaining life).",
    parameters: {},
    run: async (dsm) => {
      const s = await q(dsm, "SYNO.Storage.CGI.Storage", 1, "load_info");
      if (s.error) return s;
      return {
        volumes: (s.volumes ?? []).map((v) => ({ ...pick(v, ["id", "vol_path", "fs_type", "status", "raid_type", "summary_status"]),
          size_gb: gb(v.size?.total), used_gb: gb(v.size?.used), used_percent: v.size?.total ? Math.round(v.size.used / v.size.total * 1000) / 10 : null })),
        pools: (s.storagePools ?? []).map((p) => pick(p, ["id", "status", "raid_type", "device_type", "summary_status", "disks"])),
        drives: (s.disks ?? []).map((d) => ({ ...pick(d, ["name", "id", "model", "vendor", "firm", "temp", "status", "smart_status", "unc",
          "remain_life", "overview_status", "summary_status_key", "drive_status_key"]), size_gb: gb(d.size_total) })),
      };
    },
  },
  {
    name: "drive_smart",
    description: "Detailed SMART attributes and recent health history (bad sectors, retries) for one drive.",
    parameters: { drive: { type: "string", enum: Object.keys(DISKS), description: "Which drive bay" } },
    run: async (dsm, { drive }) => {
      const device = DISKS[drive];
      if (!device) return { error: `unknown drive ${drive}` };
      const smart = await q(dsm, "SYNO.Storage.CGI.Smart", 1, "get_smart_info", { device });
      const health = await q(dsm, "SYNO.Storage.CGI.Smart", 1, "get_health_info", { device });
      const last = (series) => (Array.isArray(series) && series.length ? series[series.length - 1]?.[1] : null);
      const h = health?.healthInfo?.history?.incremental;
      return {
        drive, device,
        attributes: (smart?.smartInfo ?? []).map((a) => pick(a, ["id", "name", "current", "worst", "threshold", "raw", "status"])),
        health_history_latest: h ? { unc: last(h.unc), retry: last(h.retry), idnf: last(h.idnf) } : health?.error,
        health_history_unc_series: h?.unc,
      };
    },
  },
  {
    name: "packages",
    description: "Installed packages with version, running status and which packages each one depends on.",
    parameters: {},
    run: async (dsm) => {
      const r = await q(dsm, "SYNO.Core.Package", 2, "list", { additional: ["status", "dependent_packages", "install_type", "startable"] });
      if (r.error) return r;
      return (r.packages ?? []).map((p) => ({ id: p.id, name: p.name, version: p.version, status: p.additional?.status,
        system_package: p.additional?.install_type === "system", depends_on: p.additional?.dependent_packages ? Object.keys(p.additional.dependent_packages) : [] }));
    },
  },
  {
    name: "file_services",
    description: "Which network services are on: SMB (and its protocol range), AFP, NFS, FTP, SFTP, SSH, rsync, SNMP, plus the DSM service list.",
    parameters: {},
    run: async (dsm) => {
      const [smb, afp, nfs, ftp, sftp, term, snmp, svc] = await Promise.all([
        q(dsm, "SYNO.Core.FileServ.SMB", 3, "get"), q(dsm, "SYNO.Core.FileServ.AFP", 1, "get"), q(dsm, "SYNO.Core.FileServ.NFS", 2, "get"),
        q(dsm, "SYNO.Core.FileServ.FTP", 3, "get"), q(dsm, "SYNO.Core.FileServ.FTP.SFTP", 1, "get"), q(dsm, "SYNO.Core.Terminal", 3, "get"),
        q(dsm, "SYNO.Core.SNMP", 1, "get"), q(dsm, "SYNO.Core.Service", 3, "get")]);
      const smbNames = ["SMB1", "SMB2", "SMB2 + Large MTU", "SMB3"];
      return {
        smb: { enabled: smb.enable_samba, min_protocol: smbNames[smb.smb_min_protocol] ?? smb.smb_min_protocol, max_protocol: smbNames[smb.smb_max_protocol] ?? smb.smb_max_protocol,
          ntlmv1: smb.enable_ntlmv1_auth, server_signing: smb.enable_server_signing, transport_encryption: smb.smb_encrypt_transport },
        afp: pick(afp, ["enable_afp"]), nfs: pick(nfs, ["enable_nfs", "enable_nfs_v4", "nfs_v4_domain"]),
        ftp: pick(ftp, ["enable_ftp", "enable_ftps", "portnum"]), sftp: pick(sftp, ["enable", "portnum"]),
        ssh: pick(term, ["enable_ssh", "ssh_port", "enable_telnet"]), snmp: pick(snmp, ["enable_snmp", "snmp_v1_v2c", "snmp_v3"]),
        services: (svc.service ?? []).map((s) => ({ id: s.service_id, status: s.enable_status })),
      };
    },
  },
  {
    name: "shared_folders",
    description: "Shared folders, largest first: space used, recycle bin, encryption, quota, snapshot support.",
    parameters: {},
    run: async (dsm) => {
      const r = await q(dsm, "SYNO.Core.Share", 1, "list", { shareType: "all", additional: ["encryption", "recyclebin", "support_snapshot", "share_quota", "hidden", "is_aclmode"] });
      if (r.error) return r;
      // DSM puts these fields on the share itself; sizes are in MB.
      const gbFromMb = (mb) => (mb == null ? null : Math.round(Number(mb) / 1024 * 10) / 10);
      return (r.shares ?? []).map((s) => ({ name: s.name, volume: s.vol_path, description: s.desc || undefined,
        used_gb: gbFromMb(s.share_quota_used), quota_gb: Number(s.quota_value) > 0 ? gbFromMb(s.quota_value) : "none",
        recycle_bin: s.enable_recycle_bin, recycle_bin_admins_only: s.enable_recycle_bin ? s.recycle_bin_admin_only : undefined,
        encrypted: Boolean(s.encryption), hidden: s.hidden, snapshots_supported: s.support_snapshot }))
        .sort((a, b) => (b.used_gb ?? 0) - (a.used_gb ?? 0));
    },
  },
  {
    name: "folder_permissions",
    description: "Who can read or write one shared folder, for local users and local groups.",
    parameters: { folder: { type: "string", description: "Shared folder name, exactly as shared_folders lists it" } },
    run: async (dsm, { folder }) => {
      if (!/^[\w .\-]{1,64}$/.test(folder)) return { error: "invalid folder name" };
      const one = async (type) => {
        const r = await q(dsm, "SYNO.Core.Share.Permission", 1, "list", { name: folder, user_group_type: type, offset: 0, limit: 200 });
        if (r.error) return r;
        return (r.items ?? []).filter((i) => i.is_readonly || i.is_writable || i.is_deny || i.is_custom)
          .map((i) => ({ name: i.name, read: i.is_readonly, write: i.is_writable, deny: i.is_deny, custom: i.is_custom, inherited: i.inherit }));
      };
      return { folder, users: await one("local_user"), groups: await one("local_group") };
    },
  },
  {
    name: "users_and_groups",
    description: "Local users (enabled or disabled), groups, and the members of the administrators group.",
    parameters: {},
    run: async (dsm) => {
      const u = await q(dsm, "SYNO.Core.User", 1, "list", { offset: 0, limit: -1, additional: ["description", "expired"] });
      const g = await q(dsm, "SYNO.Core.Group", 1, "list", { offset: 0, limit: -1, additional: ["description"] });
      const a = await q(dsm, "SYNO.Core.Group.Member", 1, "list", { group: "administrators" });
      return {
        users: (u.users ?? []).map((x) => ({ name: x.name, description: x.description, status: x.expired })),
        groups: (g.groups ?? []).map((x) => ({ name: x.name, description: x.description })),
        administrators: (a.users ?? []).map((x) => x.name),
      };
    },
  },
  {
    name: "security_status",
    description: "Security Advisor results (each failed check), firewall, Auto Block and its allow list, 2-step verification policy, password policy, and DSM login security settings.",
    parameters: {},
    run: async (dsm) => {
      const [scan, rules, fw, ab, allow, otp, pw, secDsm] = await Promise.all([
        q(dsm, "SYNO.Core.SecurityScan.Status", 1, "system_get"), q(dsm, "SYNO.Core.SecurityScan.Status", 1, "rule_get", { items: "ALL" }),
        q(dsm, "SYNO.Core.Security.Firewall", 1, "get"), q(dsm, "SYNO.Core.Security.AutoBlock", 1, "get"),
        q(dsm, "SYNO.Core.Security.AutoBlock.Rules", 1, "list", { type: "allow", offset: 0, limit: 200 }),
        q(dsm, "SYNO.Core.OTP.EnforcePolicy", 1, "get"), q(dsm, "SYNO.Core.User.PasswordPolicy", 1, "get"), q(dsm, "SYNO.Core.Security.DSM", 4, "get")]);
      const failed = Object.values(rules.items ?? {}).filter((r) => r.status === "fail")
        .map((r) => ({ check: r.strId, id: r.id, category: r.category, severity: r.severity }));
      return {
        advisor: { overall: scan.sysStatus, last_scan: scan.lastScanTime ? new Date(Number(scan.lastScanTime) * 1000).toISOString() : null,
          by_category: Object.fromEntries(Object.entries(scan.items ?? {}).map(([k, v]) => [k, v.failSeverity])), failed_checks: failed },
        firewall: fw, auto_block: ab, auto_block_allow_list: allow.rules ?? allow, two_step_policy: otp, password_policy: pw, dsm_login_security: secDsm,
      };
    },
  },
  {
    name: "logs",
    description: "Recent entries from DSM's logs, newest first. 'system' covers packages, settings and services; 'connection' covers sign-ins and sign-in failures; 'file_transfer' covers SMB/File Station/FTP file activity.",
    parameters: {
      type: { type: "string", enum: ["system", "connection", "file_transfer"] },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "How many entries (1-100)" },
      keyword: { type: ["string", "null"], description: "Only entries containing this text, or null for all" },
    },
    run: async (dsm, { type, limit, keyword }) => {
      const logtype = { system: "system", connection: "connection", file_transfer: "ftp,filestation,webdav,cifs,tftp" }[type];
      if (!logtype) return { error: `unknown log type ${type}` };
      const p = { start: 0, limit: Math.min(Math.max(Number(limit) || 30, 1), 100), target: "LOCAL", logtype, dir: "desc" };
      if (keyword) p.keyword = String(keyword).slice(0, 80);
      const r = await q(dsm, "SYNO.Core.SyslogClient.Log", 1, "list", p);
      if (r.error) return r;
      return { total: r.total, errors: r.errorCount, warnings: r.warnCount,
        entries: (r.items ?? []).map((e) => ({ time: e.time, level: e.level, who: e.who, text: e.descr })) };
    },
  },
  {
    name: "sign_in_activity",
    description: "Security Advisor's record of recent sign-ins: who, from where, when, and whether it was unusual.",
    parameters: {},
    run: async (dsm) => {
      const r = await q(dsm, "SYNO.SecurityAdvisor.LoginActivity", 1, "list", { offset: 0, limit: 50 });
      if (r.error) return r;
      return { total: r.total, entries: (r.items ?? []).map((e) => ({ time: e.create_time, severity: e.severity, type: e.type ?? e.str_id,
        user: e.str_args?.user, from: e.str_args?.ip, country: e.str_args?.country_code, protocol: e.str_args?.protocol })) };
    },
  },
  {
    name: "current_connections",
    description: "Who is connected to the NAS right now, and through which service.",
    parameters: {},
    run: async (dsm) => q(dsm, "SYNO.Core.CurrentConnection", 1, "get"),
  },
  {
    name: "certificates",
    description: "TLS certificates: name, issuer, expiry, whether it's the default, and which services use it.",
    parameters: {},
    run: async (dsm) => {
      const r = await q(dsm, "SYNO.Core.Certificate.CRT", 1, "list");
      if (r.error) return r;
      return (r.certificates ?? []).map((c) => ({ description: c.desc, id: c.id, default: c.is_default, subject: c.subject?.common_name,
        alt_names: c.subject?.sub_alt_name, issuer: c.issuer?.common_name ?? c.issuer?.organization, valid_from: c.valid_from, valid_till: c.valid_till,
        services: (c.services ?? []).map((s) => s.display_name ?? s.service) }));
    },
  },
  {
    name: "scheduled_tasks",
    description: "Task Scheduler tasks: name, owner, command, enabled, next run.",
    parameters: {},
    run: async (dsm) => q(dsm, "SYNO.Core.TaskScheduler", 3, "list", { offset: 0, limit: 100 }),
  },
  {
    name: "network",
    description: "Network settings: host name, gateway, DNS, interfaces and bond, with their addresses, speed and MTU.",
    parameters: {},
    run: async (dsm) => {
      const [net, ifs, bond] = await Promise.all([q(dsm, "SYNO.Core.Network", 2, "get"), q(dsm, "SYNO.Core.Network.Interface", 1, "list"), q(dsm, "SYNO.Core.Network.Bond", 2, "list")]);
      return { general: net, interfaces: ifs, bonds: bond };
    },
  },
  {
    name: "remote_access",
    description: "Everything about reaching the NAS from outside: DSM ports and HTTPS settings, external access, DDNS, router port-forwarding rules DSM manages, QuickConnect UPnP and permissions, login portal apps and reverse proxy entries.",
    parameters: {},
    run: async (dsm) => {
      const [web, ext, ddns, pf, qcUpnp, qcPerm, portal, rp] = await Promise.all([
        q(dsm, "SYNO.Core.Web.DSM", 2, "get"), q(dsm, "SYNO.Core.Web.DSM.External", 2, "get"), q(dsm, "SYNO.Core.DDNS.Record", 1, "list"),
        q(dsm, "SYNO.Core.PortForwarding.Rules", 1, "load"), q(dsm, "SYNO.Core.QuickConnect.Upnp", 1, "get"), q(dsm, "SYNO.Core.QuickConnect.Permission", 1, "get"),
        q(dsm, "SYNO.Core.AppPortal", 2, "list"), q(dsm, "SYNO.Core.AppPortal.ReverseProxy", 1, "list")]);
      return { dsm_web: web, external_access: ext, ddns, router_port_forwarding: pf, quickconnect_upnp: qcUpnp, quickconnect_permissions: qcPerm, login_portal_apps: portal, reverse_proxy: rp };
    },
  },
  {
    name: "containers",
    description: "Container Manager: containers (image, state, published ports) and stored images with sizes.",
    parameters: {},
    run: async (dsm) => {
      const c = await q(dsm, "SYNO.Docker.Container", 1, "list", { offset: 0, limit: -1, type: "all" });
      const i = await q(dsm, "SYNO.Docker.Image", 1, "list", { offset: 0, limit: -1, show_dsm: false });
      return {
        containers: (c.containers ?? []).map((x) => ({ name: x.name, image: x.image, status: x.status, state: x.State?.Status, up_time: x.up_time,
          ports: (x.Ports ?? x.ports ?? []).map((p) => `${p.host_port ?? p.PublicPort}->${p.container_port ?? p.PrivatePort}/${p.type ?? p.Type}`) })),
        images: (i.images ?? []).map((x) => ({ repository: x.repository, tags: x.tags, size_gb: gb(x.size) })),
      };
    },
  },
];

// The Responses API's function-tool format. Strict mode: every parameter required (nullable where optional).
export function toolSchemas() {
  return TOOLS.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    strict: true,
    parameters: { type: "object", properties: t.parameters, required: Object.keys(t.parameters), additionalProperties: false },
  }));
}

// Runs tool calls one batch at a time, reporting progress through onEvent. Works with any DSM
// client that has call(api, version, method, params): the browser one (nas/ui/js/dsm.js) or lib/dsm.mjs.
export async function executeLocally(dsm, calls, onEvent) {
  return Promise.all(calls.map(async (c) => {
    onEvent({ type: "tool_start", id: c.call_id, name: c.name, args: c.arguments });
    const started = Date.now();
    const output = await runTool(dsm, c.name, c.arguments);
    onEvent({ type: "tool_end", id: c.call_id, name: c.name, ms: Date.now() - started, chars: output.length, error: output.startsWith('{"error"') });
    return { call_id: c.call_id, output };
  }));
}

export async function runTool(dsm, name, argsJson) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return finish({ error: `no tool named ${name}` });
  let args;
  try { args = argsJson ? JSON.parse(argsJson) : {}; } catch { return finish({ error: "arguments were not valid JSON" }); }
  try { return finish(await tool.run(dsm, args)); }
  catch (e) { return finish({ error: e.message }); }
}
