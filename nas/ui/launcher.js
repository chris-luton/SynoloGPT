// Opens SynoloGPT in a window on the DSM desktop. The page itself is
// index.html in a same-origin frame; it uses the DSM session of this window.
Ext.namespace("SYNO.SDS.SynoloGPT");

Ext.define("SYNO.SDS.SynoloGPT.Instance", {
  extend: "SYNO.SDS.AppInstance",
  appWindowName: "SYNO.SDS.SynoloGPT.MainWindow",
  constructor: function () { this.callParent(arguments); }
});

Ext.define("SYNO.SDS.SynoloGPT.MainWindow", {
  extend: "SYNO.SDS.AppWindow",
  constructor: function (config) {
    this.callParent([Ext.apply({
      width: 1040,
      height: 700,
      minWidth: 640,
      minHeight: 420,
      resizable: true,
      maximizable: true,
      minimizable: true,
      layout: "fit",
      items: [{
        xtype: "box",
        autoEl: {
          tag: "iframe",
          // A fresh address each time, so the browser never shows a cached page from an older version.
          src: "/webman/3rdparty/SynoloGPT/index.html?in=dsm&t=" + Date.now(),
          frameborder: 0,
          title: "SynoloGPT",
          style: "width:100%;height:100%;border:0;display:block"
        }
      }]
    }, config)]);
  }
});
