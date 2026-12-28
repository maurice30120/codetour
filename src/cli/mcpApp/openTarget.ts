/**
 * The opening port used by the MCP App View. A file URL uses the declared
 * server adapter only when the reading carries `editorOpen`; every other URL,
 * and every surface without that declaration, keeps `ui/open-link`. The server
 * call carries only reading identity, revision and target kind. The returned
 * string is the limit or error to paint; an empty string means the selected
 * port accepted the request, not that a real editor GUI was observed.
 */

export interface OpenTargetApp {
  getHostCapabilities(): { openLinks?: {} } | null | undefined;
  openLink(request: { url: string }): Promise<{ isError?: boolean }>;
  callServerTool(request: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{ isError?: boolean; structuredContent?: unknown; content?: unknown }>;
}

export interface OpenTargetReading {
  sessionId: string;
  revision: number;
  editorOpen?: boolean;
}

export type OpenTargetKind = "target" | "base" | "arrival";

export function hostCanOpenLinks(app: Pick<OpenTargetApp, "getHostCapabilities">): boolean {
  return app.getHostCapabilities()?.openLinks !== undefined;
}

export function limitText(url: string): string {
  return "This host cannot open links; open " + url + " manually.";
}

function toolErrorText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") return record.text;
  }
  return undefined;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export async function openTarget(
  app: OpenTargetApp,
  options: { reading: OpenTargetReading; target: OpenTargetKind; url: string }
): Promise<string> {
  let protocol = "";
  try {
    protocol = new URL(options.url).protocol;
  } catch {
    // The Host reports an unparseable link through the same honest error path.
  }
  const useEditor = protocol === "file:" && options.reading.editorOpen === true;
  try {
    if (useEditor) {
      const result = await app.callServerTool({
        name: "codetour_open",
        arguments: {
          sessionId: options.reading.sessionId,
          revision: options.reading.revision,
          target: options.target
        }
      });
      if (result.isError) {
        return toolErrorText(result.content) ?? "The declared editor refused the open request.";
      }
      return "";
    }
    if (hostCanOpenLinks(app)) {
      const result = await app.openLink({ url: options.url });
      return result.isError ? `The host refused to open ${options.url}.` : "";
    }
    return limitText(options.url);
  } catch (cause) {
    return useEditor
      ? `The declared editor could not open the target: ${messageOf(cause)}`
      : `The host could not open the link: ${messageOf(cause)}`;
  }
}
