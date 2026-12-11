const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // Auth
  register:        (u, p)   => ipcRenderer.invoke("auth-register", u, p),
  login:           (u, p)   => ipcRenderer.invoke("auth-login", u, p),
  logout:          ()        => ipcRenderer.invoke("auth-logout"),
  resetPassword:   (email)   => ipcRenderer.invoke("auth-reset-password", email),
  resendVerification: ()    => ipcRenderer.invoke("auth-resend-verification"),
  checkVerification:  ()    => ipcRenderer.invoke("auth-check-verification"),
  currentUser:     ()        => ipcRenderer.invoke("auth-current"),

  // Folder & species
  pickFolder:         ()        => ipcRenderer.invoke("pick-folder"),
  browseForFolder:    ()        => ipcRenderer.invoke("browse-for-folder"),
  openExternal:       (url)     => ipcRenderer.invoke("open-external", url),
  getLastFolder:      ()        => ipcRenderer.invoke("get-last-folder"),
  loadFolderFromDb:   (r)       => ipcRenderer.invoke("load-folder-from-db", r),
  loadOutputRoot:     ()        => ipcRenderer.invoke("load-output-root"),
  createSpecies:      (n, imgs, o) => ipcRenderer.invoke("create-species", n, imgs, o),
  deleteSpecies:      (r, s)   => ipcRenderer.invoke("delete-species", r, s),
  readSummary:     (r, s)   => ipcRenderer.invoke("read-summary", r, s),
  resolvePics:     (r, s)   => ipcRenderer.invoke("resolve-pics", r, s),
  readSpecimens:   (r, s)   => ipcRenderer.invoke("read-specimens", r, s),
  refreshSpecies:  (r, s)   => ipcRenderer.invoke("refresh-species", r, s),
  pendingImages:   (r, s, o) => ipcRenderer.invoke("pending-images", r, s, o),
  speciesMode:     (r, s)   => ipcRenderer.invoke("species-mode", r, s),

  // API key & credentials
  getOutputRoot:      ()        => ipcRenderer.invoke("get-output-root"),
  setOutputRoot:      (v)       => ipcRenderer.invoke("set-output-root", v),
  getApiKey:          ()        => ipcRenderer.invoke("get-api-key"),
  setApiKey:          (v)       => ipcRenderer.invoke("set-api-key", v),

  // VoucherVision + Red List option blocks
  getVvSettings:      ()        => ipcRenderer.invoke("get-vv-settings"),
  setVvSettings:      (v)       => ipcRenderer.invoke("set-vv-settings", v),
  getRedlistSettings: ()        => ipcRenderer.invoke("get-redlist-settings"),
  setRedlistSettings: (v)       => ipcRenderer.invoke("set-redlist-settings", v),

  // Images
  pickImages:         ()        => ipcRenderer.invoke("pick-images"),
  copyImagesToPics:   (r,s,ps)  => ipcRenderer.invoke("copy-images-to-pics", r, s, ps),

  // Voucher pipeline (native JS: vouchervision-emulator by default)
  runVoucherPipeline: (r,s,o)   => ipcRenderer.invoke("run-voucher-pipeline", r, s, o),
  onVoucherEvent:     (cb)      => ipcRenderer.on("voucher-event", (_e,msg) => cb(msg)),
  offVoucherEvent:    ()        => ipcRenderer.removeAllListeners("voucher-event"),

  // Red list pipeline
  runPipeline:        (r,s,lang) => ipcRenderer.invoke("run-pipeline", r, s, lang),
  cancelPipeline:     ()        => ipcRenderer.invoke("cancel-pipeline"),
  onPipelineEvent:    (cb)      => ipcRenderer.on("pipeline-event", (_e,msg) => cb(msg)),
  offPipelineEvent:   ()        => ipcRenderer.removeAllListeners("pipeline-event"),

  // GBIF import — handlers return { error } on failure; unwrap so the renderer's
  // try/catch (ported from the source app) sees a thrown Error.
  gbif: {
    setCapture:      (on)             => gbifInvoke("gbif:setCapture", on),
    getOccurrence:   (root, ref)      => gbifInvoke("gbif:getOccurrence", root, ref),
    saveImport:      (root, ref, d)   => gbifInvoke("gbif:saveImport", root, ref, d),
    list:            (root)           => gbifInvoke("gbif:list", root),
    remove:          (id)             => gbifInvoke("gbif:remove", id),
    setHidden:       (root, ids, h)   => gbifInvoke("gbif:setHidden", root, ids, h),
    createProject:   (root, name, ids) => gbifInvoke("gbif:createProject", root, name, ids),
    enumerateSearch: (root, url, o)   => gbifInvoke("gbif:enumerateSearch", root, url, o),
    bookmark:        (root, url, lbl) => gbifInvoke("gbif:bookmark", root, url, lbl),
    bookmarks:       (root)           => gbifInvoke("gbif:bookmarks", root),
    removeBookmark:  (id)             => gbifInvoke("gbif:removeBookmark", id),
    onDownload:      (cb)             => ipcRenderer.on("gbif:download", (_e, d) => cb(d)),
    offDownload:     ()              => ipcRenderer.removeAllListeners("gbif:download"),
  },
});

async function gbifInvoke(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (r && r.error) throw new Error(r.error);
  return r;
}
