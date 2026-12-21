import { statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const configSchema = z.object({
  AGENT_MODEL: z.string(),
  MAX_STEPS: z.coerce.number().default(10),
  // the project being analyzed: search_codebase and read_file never leave it
  CODEBASE_ROOT: z
    .string({ error: 'CODEBASE_ROOT must point to the project being analyzed' })
    .min(1)
    .transform((dir) => path.resolve(dir))
    .refine((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true, {
      error: 'CODEBASE_ROOT must be an existing directory',
    }),
});

export const config = configSchema.parse(process.env);
