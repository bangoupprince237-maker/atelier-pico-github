// Atelier Pico de Prince — point d'entrée du Worker Cloudflare
// Les adresses /api/... vont au serveur des comptes ; tout le reste = les pages du dossier public.
import { onRequest } from './api.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const route = url.pathname.slice(5).split('/').filter(Boolean);
      return onRequest({ request, env, params: { route } });
    }
    return env.ASSETS.fetch(request);
  },
};
