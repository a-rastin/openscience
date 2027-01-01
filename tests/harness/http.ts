import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export interface BufferedResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  setCookies: string[];
  body: Buffer;
  text(): string;
}

export async function sendRequest(
  url: string,
  options: RequestOptions = {},
): Promise<BufferedResponse> {
  const parsed = new URL(url);
  const requestFn = parsed.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = { ...(options.headers ?? {}) };
  const body =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body);
  if (body !== undefined && headers["Content-Length"] === undefined) {
    headers["Content-Length"] = String(body.length);
  }
  return new Promise((resolve, reject) => {
    const request = requestFn(
      parsed,
      {
        method: options.method ?? "GET",
        headers,
        rejectUnauthorized: false,
      },
      (response: IncomingMessage) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => {
          const responseBody = Buffer.concat(chunks);
          const raw = response.headers["set-cookie"];
          const setCookies = Array.isArray(raw)
            ? raw
            : raw
              ? [raw]
              : [];
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            setCookies,
            body: responseBody,
            text: () => responseBody.toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}
