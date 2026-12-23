// Shared request helpers for the two setup web routes (onboarding settings UI
// plan, U3, second part): one fixed error answer, one header guard and one
// bounded byte reader. Headers and bodies are read once as plain values and
// bytes; nothing here parses a body or echoes a header or credential.
import { checkSetupRequest } from "./guard";
import type { SetupRequestVerdict } from "./guard";

/** The typed result of reading a request body as bounded bytes. */
export type SetupBodyRead =
  | { readonly ok: true; readonly body: Buffer }
  | {
      readonly ok: false;
      readonly status: 400 | 413;
      readonly error: "invalid-input" | "payload-too-large";
    };

/** One fixed `{ error }` JSON answer, never cached. */
export function setupErrorResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** Missing headers are omitted keys, never `null`; the path comes from the URL. */
export function guardSetupRequest(request: Request, webPort: number): SetupRequestVerdict {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  let path: string;
  try {
    path = new URL(request.url).pathname;
  } catch {
    return { ok: false, reason: "invalid-input" };
  }
  return checkSetupRequest({
    method: request.method,
    host: request.headers.get("host") ?? "",
    path,
    webPort,
    ...(origin === null ? {} : { origin }),
    ...(site === null ? {} : { secFetchSite: site }),
  });
}

/** A failing `cancel` never changes the answer already chosen. */
async function cancelQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    return;
  }
}

/** Read at most `maxBytes` of the request body as bytes, without parsing. */
export async function readSetupBody(request: Request, maxBytes: number): Promise<SetupBodyRead> {
  const reader = request.body?.getReader();
  if (reader === undefined) {
    return { ok: true, body: Buffer.alloc(0) };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const bytes = value ?? new Uint8Array(0);
      total += bytes.byteLength;
      if (total > maxBytes) {
        await cancelQuietly(reader);
        return { ok: false, status: 413, error: "payload-too-large" };
      }
      chunks.push(Buffer.from(bytes));
    }
  } catch {
    return { ok: false, status: 400, error: "invalid-input" };
  } finally {
    reader.releaseLock();
  }
  return { ok: true, body: Buffer.concat(chunks, total) };
}
