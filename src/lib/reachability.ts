import { normalizeServerUrl, type Server } from "../api/config";
import { HonkApi } from "../api/honk";

export async function probeServerReachable(
  server: Server,
  _language: string,
  signal: AbortSignal,
): Promise<void> {
  const api = new HonkApi(server);
  await Promise.race([
    api.serverInfo(),
    new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    }),
  ]);
}

export async function checkServerReachable(
  url: string,
  secret: string,
  language: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await probeServerReachable(
      { id: "", name: "", url: normalizeServerUrl(url), secret },
      language,
      signal,
    );
    return true;
  } catch {
    return false;
  }
}
