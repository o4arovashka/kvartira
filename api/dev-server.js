// Локальный сервер API для разработки: node dev-server.js [port]  (память процесса, STORE=memory)
process.env.STORE = process.env.STORE || 'memory';
const http = require('http');
const { handler } = require('./src/index.js');
const port = +process.argv[2] || 8787;
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const r = await handler({ httpMethod: req.method, body });
    res.writeHead(r.statusCode, r.headers);
    res.end(r.body);
  });
}).listen(port, () => console.log('API dev server on http://localhost:' + port));
