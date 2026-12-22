import { statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const configSchema = z.object({
  // the model that runs the agent unless --model says otherwise; its name decides the provider,
  // see createProvider
  AGENT_MODEL: z.string(),
  LOCAL_LLM_BASE_URL: z.url().default('http://127.0.0.1:1234/v1'), // LM Studio's default port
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
