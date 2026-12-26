import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const pages = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/pages' }),
  schema: z.object({
    title: z.string(),
    route: z.string(),
    section: z.string(),
    parent: z.string(),
    site: z.enum(['xianmi', 'famen']).default('xianmi'),
    order: z.number().default(0),
    description: z.string().optional(),
    cover: z.string().optional(),
    restricted: z.boolean().optional(),
  }),
});

export const collections = { pages };
