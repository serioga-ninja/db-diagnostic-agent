import { statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const configSchema = z.object({
  // which model runs the agent: Claude (AGENT_MODEL) or a local OpenAI-compatible server
  LLM_PROVIDER: z.enum(['claude', 'local']).default('claude'),
  AGENT_MODEL: z.string(), // the Claude model
  LOCAL_LLM_BASE_URL: z.url().default('http://127.0.0.1:1234/v1'), // LM Studio's default port
  // the local models the agent is set up for, by the key LM Studio lists them under (lms ls)
  LOCAL_LLM_MODEL: z
    .enum(['gpt-oss-20b', 'qwen/qwen4-35b-a3b', 'qwen/qwen3.5-9b'])
    .default('gpt-oss-20b'),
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
