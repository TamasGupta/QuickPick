export function getEvolutionConfig() {
  const baseUrl = (process.env.EVOLUTION_API_URL || "").trim().replace(/\/+$/, "");
  const apiKey = (process.env.EVOLUTION_API_KEY || "").trim();
  const instanceName = (process.env.EVOLUTION_OTP_INSTANCE_NAME || "").trim();

  if (!baseUrl) {
    throw new Error("Missing EVOLUTION_API_URL environment variable");
  }
  if (!apiKey) {
    throw new Error("Missing EVOLUTION_API_KEY environment variable");
  }
  if (!instanceName) {
    throw new Error("Missing EVOLUTION_OTP_INSTANCE_NAME environment variable");
  }

  return { baseUrl, apiKey, instanceName };
}

function resolveInstanceName(instanceName?: string): string {
  if (instanceName && instanceName.trim()) {
    return instanceName.trim();
  }
  return getEvolutionConfig().instanceName;
}

interface EvolutionInstance {
  id: string;
  name: string;
  token: string;
  webhook?: string;
  connected: boolean;
  qrcode?: string;
  jid?: string;
}

const DEFAULT_EVOLUTION_TIMEOUT_MS = 4500;

function isHtmlPayload(text: string, contentType: string | null): boolean {
  if (contentType && contentType.toLowerCase().includes("text/html")) {
    return true;
  }
  return /^\s*(<!doctype|<html|<head|<body|<title|<)/i.test(text);
}

function extractEvolutionErrorMessage(data: unknown): string | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const record = data as Record<string, unknown>;
  for (const key of ["error", "message", "detail", "msg"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
    if (Array.isArray(val)) {
      const parts = val.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
      if (parts.length > 0) {
        return parts.join(", ");
      }
    }
    if (val && typeof val === "object" && "message" in val) {
      const nested = (val as { message?: unknown }).message;
      if (typeof nested === "string" && nested.trim()) {
        return nested.trim();
      }
    }
  }
  return null;
}

/**
 * Generic request helper
 */
async function evolutionFetch<T>(
  path: string,
  options: RequestInit = {},
  apiKey?: string,
  timeoutMs = DEFAULT_EVOLUTION_TIMEOUT_MS,
): Promise<T> {
  const config = getEvolutionConfig();
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${config.baseUrl}${cleanPath}`;
  const keyToUse = apiKey || config.apiKey;

  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        apikey: keyToUse,
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      console.error(`[evolution] Request timed out (${timeoutMs}ms): ${cleanPath}`);
      throw new Error("WhatsApp service timed out. Please try again.");
    }
    console.error(`[evolution] Network error calling ${cleanPath}:`, err);
    throw new Error("Unable to reach WhatsApp service. Please try again shortly.");
  }

  const responseText = await response.text().catch(() => "");
  const trimmed = responseText.trim();
  const htmlResponse = isHtmlPayload(trimmed, response.headers.get("content-type"));

  let data: unknown = {};
  let jsonParseFailed = false;

  if (trimmed) {
    try {
      data = JSON.parse(trimmed);
    } catch {
      jsonParseFailed = true;
      data = {};
    }
  }

  if (!response.ok) {
    const apiMessage = extractEvolutionErrorMessage(data);
    const rawMsg =
      !htmlResponse && jsonParseFailed && trimmed && trimmed.length < 200 && !trimmed.startsWith("<")
        ? trimmed
        : null;
    console.error(
      `[evolution] ${cleanPath} failed with status ${response.status}:`,
      trimmed.slice(0, 300),
    );
    throw new Error(
      apiMessage ||
        rawMsg ||
        `WhatsApp service error (${response.status}). Please try again.`,
    );
  }

  if (trimmed && (htmlResponse || jsonParseFailed)) {
    console.error(
      `[evolution] ${cleanPath} returned unexpected non-JSON response (${response.status}):`,
      trimmed.slice(0, 300),
    );
    throw new Error(
      `WhatsApp service returned an invalid response (${response.status}).`,
    );
  }

  if (data && typeof data === "object" && "error" in data && (data as { error?: unknown }).error) {
    const okError = extractEvolutionErrorMessage({ error: (data as { error?: unknown }).error });
    if (okError) {
      throw new Error(okError);
    }
  }

  return data as T;
}

/**
 * Get all Evolution Go instances
 */
async function getAllInstances(): Promise<EvolutionInstance[]> {
  const response = await evolutionFetch<
    | EvolutionInstance[]
    | {
        data?: EvolutionInstance[];
        message?: string;
      }
  >("/instance/all");

  if (Array.isArray(response)) {
    return response;
  }
  return Array.isArray(response?.data) ? response.data : [];
}

/**
 * Get existing instance or create a new one
 */
export async function getOrCreateInstance(
  instanceName?: string,
): Promise<EvolutionInstance> {
  const targetInstance = resolveInstanceName(instanceName);
  const instances = await getAllInstances();

  const existing = instances.find((instance) => instance.name === targetInstance);

  if (existing) {
    return existing;
  }

  const instanceToken = crypto.randomUUID();

  const response = await evolutionFetch<{
    data: EvolutionInstance;
    message?: string;
  }>("/instance/create", {
    method: "POST",
    body: JSON.stringify({
      name: targetInstance,
      token: instanceToken,
    }),
  });

  return response.data;
}

/**
 * Get instance token
 */
async function getInstanceToken(instanceName?: string): Promise<string> {
  const targetInstance = resolveInstanceName(instanceName);
  const instances = await getAllInstances();

  const instance =
    instances.find((item) => item.name === targetInstance) ||
    instances.find((item) => item.name?.toLowerCase() === targetInstance?.toLowerCase()) ||
    (instances.length === 1 ? instances[0] : undefined);

  if (!instance) {
    throw new Error(`Evolution Go instance "${targetInstance}" not found`);
  }

  if (!instance.token) {
    throw new Error(`Evolution Go instance "${targetInstance}" has no token`);
  }

  return instance.token;
}

/**
 * Connect instance
 */
export async function connectInstance(instanceName?: string): Promise<void> {
  const targetInstance = resolveInstanceName(instanceName);
  const instanceToken = await getInstanceToken(targetInstance);

  const webhookUrl = process.env.NEXT_PUBLIC_APP_URL
    ? `${process.env.NEXT_PUBLIC_APP_URL}/api/webhook/evolution`
    : undefined;

  const body: Record<string, unknown> = {};

  if (webhookUrl) {
    body.webhookUrl = webhookUrl;
    body.subscribe = ["messages.upsert", "connection.update"];
  }

  await evolutionFetch(
    "/instance/connect",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    instanceToken,
  );
}

/**
 * Get QR code
 */
export async function getInstanceQrCode(
  instanceName?: string,
): Promise<{ base64: string; code: string }> {
  const targetInstance = resolveInstanceName(instanceName);
  const instanceToken = await getInstanceToken(targetInstance);

  const response = await evolutionFetch<{
    data: {
      qrcode?: string;
      QRCode?: string;
      code?: string;
      Code?: string;
    };
  }>("/instance/qr", {}, instanceToken);

  const data = response.data;
  const qrcode = data?.qrcode || data?.QRCode || "";
  const code = data?.code || data?.Code || "";

  let base64 = qrcode;

  if (base64.startsWith("data:image")) {
    base64 = base64.replace(/^data:image\/png;base64,/, "");
  }

  if (!base64 && code.startsWith("data:image")) {
    base64 = code.replace(/^data:image\/png;base64,/, "");
  }

  return {
    base64,
    code,
  };
}

/**
 * Get instance connection status
 */
export async function getInstanceStatus(
  instanceName?: string,
): Promise<{ state: string }> {
  const targetInstance = resolveInstanceName(instanceName);
  const instanceToken = await getInstanceToken(targetInstance);

  const response = await evolutionFetch<{
    data: {
      connected?: boolean;
      Connected?: boolean;
      loggedIn?: boolean;
      LoggedIn?: boolean;
    };
  }>("/instance/status", {}, instanceToken);

  const data = response.data;
  const isConnected = Boolean(data?.connected ?? data?.Connected);
  const isLoggedIn = Boolean(data?.loggedIn ?? data?.LoggedIn);

  if (isConnected && isLoggedIn) {
    return { state: "open" };
  }

  if (isConnected) {
    return { state: "connecting" };
  }

  return { state: "close" };
}

/**
 * Send WhatsApp text message
 */
export async function sendTextMessage(
  instanceName: string | undefined,
  number: string,
  text: string,
): Promise<void> {
  const targetInstance = resolveInstanceName(instanceName);
  const instanceToken = await getInstanceToken(targetInstance);

  const cleanNumber = number.replace(/\D/g, "");

  await evolutionFetch(
    "/send/text",
    {
      method: "POST",
      body: JSON.stringify({
        number: cleanNumber,
        text,
      }),
    },
    instanceToken,
  );
}

/**
 * Send button message
 */
export async function sendButtonMessage(
  instanceName: string | undefined,
  number: string,
  bodyText: string,
  buttonText: string,
  buttonId: string,
): Promise<void> {
  const targetInstance = resolveInstanceName(instanceName);
  const instanceToken = await getInstanceToken(targetInstance);

  const cleanNumber = number.replace(/\D/g, "");

  await evolutionFetch(
    "/send/button",
    {
      method: "POST",
      body: JSON.stringify({
        number: cleanNumber,
        body: bodyText,
        buttons: [
          {
            type: "reply",
            reply: {
              id: buttonId,
              title: buttonText,
            },
          },
        ],
      }),
    },
    instanceToken,
  );
}

/**
 * Delete instance
 */
export async function deleteInstance(instanceName?: string): Promise<void> {
  const config = getEvolutionConfig();
  const targetInstance = resolveInstanceName(instanceName);
  const instances = await getAllInstances();

  const instance = instances.find((item) => item.name === targetInstance);

  if (!instance) {
    return;
  }

  await evolutionFetch(
    `/instance/delete/${instance.id}`,
    {
      method: "DELETE",
    },
    config.apiKey,
  );
}

/**
 * Logout instance
 */
export async function logoutInstance(instanceName?: string): Promise<void> {
  const targetInstance = resolveInstanceName(instanceName);
  const instanceToken = await getInstanceToken(targetInstance);

  await evolutionFetch(
    "/instance/logout",
    {
      method: "DELETE",
    },
    instanceToken,
  );
}
