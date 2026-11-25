// apps/daemon/src/ide/host/main.ts
//
// Entry of the yuri-ide session host: a detached process that owns every IDE PTY and Claude chat so
// they survive daemon restarts (spec §5.1). Bundled on its own (dist/yuri-ide-host.cjs). The socket
// server and its ops are added by the host tasks; for now it only proves the bundle runs.

console.log('yuri-ide-host ready');
