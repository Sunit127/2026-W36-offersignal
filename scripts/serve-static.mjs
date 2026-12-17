import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const root = resolve('dist');
const requestedPort = Number.parseInt(process.argv[2] || '8080', 10);

if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65_535) {
  throw new Error('Preview port must be an integer from 1 to 65535');
}

const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
]);

function parseHeaderRules(source) {
  const rules = [];
  let current = null;

  for (const sourceLine of source.split(/\r?\n/)) {
    if (!sourceLine.trim()) {
      continue;
    }
    if (!sourceLine.startsWith(' ')) {
      current = { pattern: sourceLine.trim(), headers: {} };
      rules.push(current);
      continue;
    }
    if (!current) {
      throw new Error('Header entry appears before a path rule');
    }

    const separator = sourceLine.indexOf(':');
    if (separator < 1) {
      throw new Error(`Invalid header entry: ${sourceLine.trim()}`);
    }
    const name = sourceLine.slice(0, separator).trim();
    const value = sourceLine.slice(separator + 1).trim();
    current.headers[name] = value;
  }

  return rules;
}

function headersFor(pathname, rules) {
  return Object.assign(
    {},
    ...rules
      .filter(({ pattern }) => pattern === '/*' || pattern === pathname)
      .map(({ headers }) => headers),
  );
}

const headerRules = parseHeaderRules(await readFile(resolve(root, '_headers'), 'utf8'));

const server = createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
    return;
  }

  const url = new URL(request.url || '/', 'http://127.0.0.1');
  let pathname;

  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400).end('Bad request');
    return;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.slice(1);
  const filePath = resolve(root, relativePath);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    response.writeHead(403).end('Forbidden');
    return;
  }

  try {
    const file = await stat(filePath);
    if (!file.isFile()) {
      throw new Error('not a file');
    }

    response.writeHead(200, {
      ...headersFor(pathname, headerRules),
      'Content-Length': file.size,
      'Content-Type': contentTypes.get(extname(filePath)) || 'application/octet-stream',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    createReadStream(filePath).pipe(response);
  } catch {
    response.writeHead(404, headersFor(pathname, headerRules)).end('Not found');
  }
});

server.listen(requestedPort, '127.0.0.1', () => {
  console.log(`Secure preview ready on http://127.0.0.1:${requestedPort}/`);
});
