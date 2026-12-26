import { defineConfig } from 'astro/config';

// SITE_URL can be set in Cloudflare Pages once a custom domain is attached,
// e.g. SITE_URL=https://mirror.example.com
export default defineConfig({
  site: process.env.SITE_URL || undefined,
  output: 'static',
});
