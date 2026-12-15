// A stand-in for DSM with a few canned answers: used by the tests, and by the dev rig through
// DEV_DSM_MODULE=dev/fake-dsm.mjs to try the page without a NAS.
const DATA = {
  "SYNO.Core.Share list": { shares: [
    { name: "homes", vol_path: "/volume1", desc: "user home", share_quota_used: 2048 },
    { name: "media", vol_path: "/volume1", share_quota_used: 512000 },
    { name: "SynoloGPT", vol_path: "/volume1", share_quota_used: 1 },
  ] },
  "SYNO.Storage.CGI.Storage load_info": {
    volumes: [{ id: "volume_1", vol_path: "/volume1", fs_type: "btrfs", status: "normal", size: { total: "4000000000000", used: "1000000000000" } }],
    storagePools: [{ id: "reuse_1", status: "normal", raid_type: "shr_without_disk_protect", disks: ["sata1", "sata2"] }],
    disks: [
      { id: "sata1", name: "Drive 1", device: "/dev/sata1", model: "HAT5300-4T", temp: 34, status: "normal", smart_status: "normal", size_total: "4000787030016" },
      { id: "sata2", name: "Drive 2", device: "/dev/sata2", model: "HAT5300-4T", temp: 36, status: "normal", smart_status: "normal", size_total: "4000787030016" },
    ],
  },
  "SYNO.Storage.CGI.Smart get_smart_info": { smartInfo: [{ id: 5, name: "Reallocated_Sector_Ct", current: 100, worst: 100, threshold: 10, raw: "0", status: "OK" }] },
  "SYNO.Storage.CGI.Smart get_health_info": { healthInfo: { history: { incremental: { unc: [[1, 0]], retry: [[1, 0]], idnf: [[1, 0]] } } } },
};

export class Dsm {
  constructor() { this.calls = []; }
  async call(api, version, method, params = {}) {
    this.calls.push({ api, method, params });
    const data = DATA[`${api} ${method}`];
    return data ? { success: true, data: structuredClone(data) } : { success: false, error: { code: 103 } };
  }
  async signOut() {}
}
