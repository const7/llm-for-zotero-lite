import { readDataUrl, saveDataUrl } from "../../utils/messageMedia";
import {
  decodeMediaPath,
  encodeMediaPath,
} from "../../utils/attachmentRecords";

const MEDIA_PREFIX = /^data:(image\/[a-z0-9.+-]+|application\/pdf);base64,/i;
const MIN_INLINE_LENGTH = 8 * 1024;
const REF_KEY = "__liteMediaRef";
const ESCAPED_KEY = "__liteEscapedMediaObject";

type MediaRef = { hash: string; mimeType: string };

/** Detect stored files and escaped marker keys without walking ordinary events. */
function hasMarker(json: string): boolean {
  return json.includes(REF_KEY) || json.includes(ESCAPED_KEY);
}

/** Serialize ordinary text once. Only walk JSON trees that may need file I/O or escaping. */
export async function serializePersistedMedia(value: unknown): Promise<string> {
  const json = JSON.stringify(value);
  if (
    !json ||
    (!hasMarker(json) &&
      !json.includes("llm-for-zotero-lite") &&
      !json.includes('"zoteroAttachment"') &&
      (json.length < MIN_INLINE_LENGTH ||
        !/data:(?:image\/|application\/pdf)/i.test(json)))
  )
    return json;
  return JSON.stringify(await externalizePersistedMedia(JSON.parse(json)));
}

/** Replace large inline media strings with owned content-file references. */
async function externalizePersistedMedia(value: unknown): Promise<unknown> {
  if (typeof value === "string") {
    if (value.length < MIN_INLINE_LENGTH || !MEDIA_PREFIX.test(value))
      return value;
    const saved = await saveDataUrl(value);
    return { [REF_KEY]: { hash: saved.hash, mimeType: saved.mimeType } };
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => externalizePersistedMedia(item)));
  }
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    if (
      record.zoteroAttachment &&
      (key === "storedPath" || key === "contentHash")
    )
      continue;
    const field =
      (key === "storedPath" || key === "path") && typeof item === "string"
        ? encodeMediaPath(item)
        : await externalizePersistedMedia(item);
    Object.defineProperty(output, key, {
      value: field,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return REF_KEY in output || ESCAPED_KEY in output
    ? { [ESCAPED_KEY]: Object.entries(output) }
    : output;
}

/**
 * Expand only validated Lite references. Pass the source JSON when available
 * so plain records return immediately without allocating a second object tree.
 */
export async function restorePersistedMedia(
  value: unknown,
  source?: unknown,
): Promise<unknown> {
  if (
    typeof source === "string" &&
    !hasMarker(source) &&
    !source.includes("attachments/blobs/")
  )
    return value;
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => restorePersistedMedia(item)));
  }
  if (!value || typeof value !== "object") return value;
  const fields = Object.entries(value);
  if (fields.length === 1 && fields[0][0] === ESCAPED_KEY) {
    const entries = fields[0][1];
    if (Array.isArray(entries)) {
      const restored: Record<string, unknown> = {};
      for (const entry of entries) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 2 ||
          typeof entry[0] !== "string"
        ) {
          throw new Error("Invalid escaped media object");
        }
        Object.defineProperty(restored, entry[0], {
          value: await restorePersistedMedia(entry[1]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return restored;
    }
  }
  if (fields.length === 1 && fields[0][0] === REF_KEY) {
    const ref = fields[0][1];
    if (ref && typeof ref === "object" && !Array.isArray(ref)) {
      const media = ref as Record<string, unknown>;
      if (
        Object.keys(media).length === 2 &&
        typeof media.hash === "string" &&
        /^[a-f0-9]{64}$/.test(media.hash) &&
        typeof media.mimeType === "string" &&
        /^(?:image\/[a-z0-9.+-]+|application\/pdf)$/i.test(media.mimeType)
      ) {
        return readDataUrl(media as MediaRef);
      }
    }
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of fields) {
    const field =
      (key === "storedPath" || key === "path") && typeof item === "string"
        ? decodeMediaPath(item)
        : await restorePersistedMedia(item);
    Object.defineProperty(output, key, {
      value: field,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return output;
}
