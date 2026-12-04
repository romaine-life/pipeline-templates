// A file cgo's C was linked into (a Go DLL, go/build.mjs; ordos.exe with its Go archive,
// rust/build.mjs) comes through MinGW's gcc, which can leave it importing a MinGW runtime DLL
// (libwinpthread-1.dll, libgcc_s_seh-1.dll). Nothing ships that DLL beside it, so the process
// loading it fails; fzt-picker's frontend DLL loads into every app that opens a file dialog. The
// imports are objdump -p's "DLL Name:" lines (its whole dump of a Go DLL runs to megabytes).
export function mingwRuntimeImports(objdump) {
  const names=[...objdump.matchAll(/DLL Name: (\S+)/g)].map(m=>m[1]);
  if (!names.length) throw new Error('objdump listed no imports');
  return names.filter(name=>/^lib.*\.dll$/i.test(name));
}
