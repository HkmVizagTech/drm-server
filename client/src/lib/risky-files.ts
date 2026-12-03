// A first look at a chat file by its name and claimed type, so the inbox can show it as blocked before
// anyone clicks it - including a zip stored before the server began refusing them.
//
// The server makes the real decision from the file's bytes (inboundVerdict in server/src/services/whatsappChat.ts)
// and refuses these when the file is served. This list mirrors its DANGEROUS_EXT: keep the two the same.

const DANGEROUS_EXT = new Set([
  "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "cab", "iso", "img", "dmg", "jar", "apk", "xapk", "ipa", "aab",
  "exe", "msi", "msix", "dll", "sys", "scr", "com", "pif", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta", "lnk", "url", "reg", "inf",
  "sh", "bash", "py", "pl", "rb", "php", "jsp", "asp", "aspx", "cpl", "msc", "msp", "gadget", "appx", "application", "deb", "rpm", "bin", "run",
  "html", "htm", "xhtml", "svg", "xml", "swf", "chm", "one", "iqy", "slk",
  "docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "potm", "ppam", "ppsm", "sldm",
]);

/** Archive and program types a sender may claim even when the name hides it. */
const DANGEROUS_MIME = new Set([
  "application/zip", "application/x-zip", "application/x-zip-compressed", "multipart/x-zip",
  "application/x-rar", "application/x-rar-compressed", "application/vnd.rar", "application/x-7z-compressed",
  "application/x-tar", "application/gzip", "application/x-gzip", "application/x-gtar", "application/x-compressed",
  "application/vnd.ms-cab-compressed", "application/x-iso9660-image",
  "application/x-msdownload", "application/x-ms-dos-executable", "application/x-dosexec", "application/x-msdos-program",
  "application/x-executable", "application/vnd.microsoft.portable-executable", "application/x-msi", "application/x-ms-installer",
  "application/java-archive", "application/vnd.android.package-archive", "application/x-ms-shortcut",
  "application/javascript", "text/javascript", "application/x-vbscript", "text/vbscript", "application/hta", "text/html",
]);

/** True for a file the inbox shows as blocked. Every extension counts: "report.exe.pdf" is blocked. */
export function isRiskyFile(name: string | null | undefined, mime: string | null | undefined): boolean {
  const parts = String(name ?? "").toLowerCase().split(".").slice(1).map((e) => e.trim());
  if (parts.some((e) => DANGEROUS_EXT.has(e))) return true;
  return DANGEROUS_MIME.has(String(mime ?? "").toLowerCase().split(";")[0].trim());
}
