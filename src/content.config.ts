import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const books = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/books' }),
  schema: z.object({
    title: z.string(),
    category: z.string(),
    series: z.string().optional(),
    seriesId: z.string().optional(),
    description: z.string().optional(),
    cover: z.string().optional(),
    chapterCount: z.number().optional(),
    sourceUrl: z.string().url().optional(),
  }),
});

const chapters = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/chapters' }),
  schema: z.object({
    book: z.string(),
    title: z.string(),
    order: z.number(),
    sourceUrl: z.string().url().optional(),
  }),
});

export const collections = { books, chapters };
