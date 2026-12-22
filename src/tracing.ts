// Langfuse tracing over OpenTelemetry. Import before the Anthropic client is created, after dotenv.
//
// Tracing is on only when LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set (LANGFUSE_BASE_URL
// picks the region or a self-hosted instance); without them every span below is a no-op.
// The Anthropic SDK emits an `anthropic.messages.create` span per request with the model and
// token usage (gen_ai.* attributes): Langfuse shows it as a generation and prices it.
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

const enabled = Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);

// Prompts, SQL, schemas, plans and source code go to Langfuse only when this is set to "content".
// The Anthropic SDK reads the same variable for its own spans.
export const captureContent =
  process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE === 'content';

const provider = enabled
  ? new NodeTracerProvider({ spanProcessors: [new LangfuseSpanProcessor()] })
  : undefined;

// also registers the async context manager (so SDK spans nest under ours) and W3C propagation
provider?.register();

// the CLI exits right after a run: export the spans still waiting in the batch
export async function shutdownTracing(): Promise<void> {
  try {
    await provider?.shutdown();
  } catch (err) {
    // the report is already out: a Langfuse outage or a bad key must not fail the run
    console.error('⚠️ Langfuse export failed, traces of this run may be missing:', err);
  }
}
