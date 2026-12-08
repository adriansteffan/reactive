import path from 'path';
import { uploadRoutes } from '@adriansteffan/reactive/server';
import index from './index.html';

const dataFolder = path.join(import.meta.dir, 'data');
const publicFolder = path.join(import.meta.dir, 'public');

const PORT = Number(process.env.PORT ?? 8001);

export const api = {
  ...uploadRoutes(dataFolder),

  // your routes below this line ------------

  // ---------
};

if (import.meta.main) {
  const server = Bun.serve({
    port: PORT,
    // Uploads carry audio as base64 in one request, which can pass Bun's default of 128 MB
    maxRequestBodySize: 256 * 1024 * 1024,
    routes: { ...api, '/': index, '/settings': index },
    // Anything else is served from public/
    async fetch(req) {
      const file = Bun.file(path.join(publicFolder, new URL(req.url).pathname));
      return (await file.exists()) ? new Response(file) : new Response('Not Found', { status: 404 });
    },
    // --dev adds hot reloading and readable errors; without it, the page is built for production
    development: process.argv.includes('--dev'),
  });

  console.log(`Server running at ${server.url}`);
}
