// A tiny stdio language server for the IdeLsp tests: answers initialize / hover / shutdown, publishes one
// diagnostic per opened document, and exits when a document whose uri contains "crash" is opened.
let buf = Buffer.alloc(0);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const handle = (m) => {
  if (m.method === 'initialize') send({ id: m.id, result: { capabilities: { hoverProvider: true } } });
  else if (m.method === 'textDocument/hover') send({ id: m.id, result: { contents: { kind: 'markdown', value: `hover at ${m.params.position.line}` } } });
  else if (m.method === 'shutdown') send({ id: m.id, result: null });
  else if (m.method === 'exit') process.exit(0);
  else if (m.method === 'textDocument/didOpen') {
    const uri = m.params.textDocument.uri;
    if (uri.includes('crash')) process.exit(3);
    send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 1, message: 'fake error' }] } });
  } else if (m.id !== undefined) send({ id: m.id, result: null });
};
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buf.slice(0, sep).toString())?.[1]);
    if (buf.length < sep + 4 + len) return;
    const body = buf.slice(sep + 4, sep + 4 + len).toString('utf8');
    buf = buf.slice(sep + 4 + len);
    handle(JSON.parse(body));
  }
});
