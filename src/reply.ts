import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { GrammyError, InputFile } from "grammy";
import { MEDIA_FIELDS, type Telegram } from "./telegram.ts";
import { conversation, type Conversation } from "./timeline.ts";

export type ReplyParams = { content: string; file?: string; replyTo?: number };
type Request = Record<string, unknown>;

const POLLING_METHODS = new Set(["getupdates", "setwebhook", "deletewebhook", "logout", "close"]);
const HTML_TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/?>/g;

// Bound the original HTML length (conservative) and close/reopen formatting at each break.
export function splitHtml(html: string, maxLen = 4096): string[] {
  if (!Number.isSafeInteger(maxLen) || maxLen < 1) throw new RangeError("maxLen must be a positive integer");
  if (html.length <= maxLen) return [html];
  const stack: Array<{ open: string; close: string; name: string }> = [];
  const chunks: string[] = [];
  let buf = "";
  let hasContent = false;
  const openTags = () => stack.map((tag) => tag.open).join("");
  const closeTags = () => stack.slice().reverse().map((tag) => tag.close).join("");
  const room = () => maxLen - buf.length - closeTags().length;
  const flush = () => {
    if (hasContent) chunks.push(buf + closeTags());
    buf = openTags();
    hasContent = false;
  };

  const appendText = (raw: string) => {
    let text = raw;
    while (text) {
      if (room() <= 0) {
        flush();
        if (room() <= 0) {
          stack.length = 0;
          buf = "";
        }
      }
      const avail = room();
      if (text.length <= avail) {
        buf += text;
        hasContent ||= /\S/.test(text);
        return;
      }
      const slice = text.slice(0, avail);
      let cut = 0;
      for (const sep of ["\n\n", "\n", " "]) {
        const pos = slice.lastIndexOf(sep);
        if (pos > 0 && /\S/.test(slice.slice(0, pos))) {
          cut = pos + sep.length;
          break;
        }
      }
      if (!cut) {
        if (hasContent && text.length <= maxLen - openTags().length - closeTags().length) {
          flush();
          continue;
        }
        cut = avail;
        const entity = slice.match(/&[a-zA-Z0-9#]*$/);
        if (entity && /^[a-zA-Z0-9#]*;/.test(text.slice(cut))) cut -= entity[0].length;
        if (cut && /[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--;
        if (!cut) {
          if (hasContent) {
            flush();
            continue;
          }
          cut = avail;
        }
      }
      const part = text.slice(0, cut);
      buf += part;
      hasContent ||= /\S/.test(part);
      text = text.slice(cut);
      flush();
    }
  };

  let last = 0;
  for (const match of html.matchAll(HTML_TAG_RE)) {
    const token = match[0];
    const name = match[1]!.toLowerCase();
    appendText(html.slice(last, match.index));
    last = match.index + token.length;
    if (token.startsWith("</")) {
      const pos = stack.findLastIndex((tag) => tag.name === name);
      if (pos >= 0) stack.splice(pos, 1);
      else if (hasContent && token.length > room()) flush();
    } else if (token.endsWith("/>")) {
      if (hasContent && token.length > room()) flush();
    } else {
      const close = `</${name}>`;
      if (hasContent && token.length + close.length >= room()) flush();
      if (token.length + close.length < room()) stack.push({ open: token, close, name });
    }
    buf += token;
  }
  appendText(html.slice(last));
  if (hasContent) chunks.push(buf + closeTags());
  return chunks.length ? chunks : [html];
}

function mediaSpec(file: string): [method: string, field: string] {
  const ext = path.extname(file).toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return ["sendPhoto", "photo"];
  if ([".ogg", ".oga", ".opus"].includes(ext)) return ["sendVoice", "voice"];
  if ([".mp3", ".m4a", ".flac", ".wav"].includes(ext)) return ["sendAudio", "audio"];
  if ([".mp4", ".mov"].includes(ext)) return ["sendVideo", "video"];
  return ["sendDocument", "document"];
}

function isObject(value: unknown): value is Request {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyAttachRefs(request: Request, file?: string) {
  const replace = (value: unknown) => {
    if (value !== "attach://file") return value;
    if (!file) throw new Error("attach://file requires --attach");
    return new InputFile(file);
  };
  const mapMedia = (item: unknown) => {
    if (!isObject(item)) return replace(item);
    const copy = { ...item };
    for (const field of ["media", "thumbnail", "cover"]) {
      if (field in copy) copy[field] = replace(copy[field]);
    }
    return copy;
  };
  for (const field of MEDIA_FIELDS) {
    if (field in request) request[field] = replace(request[field]);
  }
  if ("media" in request) {
    request.media = Array.isArray(request.media) ? request.media.map(mapMedia) : mapMedia(request.media);
  }
}

async function storeDownload(telegram: Telegram, filePath: string, attachmentsDir: string): Promise<string> {
  const bytes = await telegram.downloadFile(filePath);
  const root = path.resolve(attachmentsDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(root, "getFile-"));
  const base = path.basename(filePath);
  const name = !base || base === "." || base === ".." || base.includes("\0") || Buffer.byteLength(base) > 255 ? "file" : base;
  const localPath = path.join(directory, name);
  try {
    await writeFile(localPath, bytes, { mode: 0o600, flag: "wx" });
    return localPath;
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function reply(telegram: Telegram, conv: Conversation, params: ReplyParams, attachmentsDir: string): Promise<unknown> {
  const { content, file, replyTo } = params;
  if (typeof content !== "string") throw new Error("reply content must be a string");
  if (file !== undefined && (typeof file !== "string" || !path.isAbsolute(file))) throw new Error("attachment must be an absolute path");
  if (replyTo !== undefined && (!Number.isSafeInteger(replyTo) || replyTo <= 0)) throw new Error("invalid Telegram reply message id");
  const replyParameters = replyTo === undefined ? undefined : { message_id: replyTo, allow_sending_without_reply: true };

  if (/^tg:\s/.test(content)) {
    const request: unknown = JSON.parse(content.slice(3));
    if (!isObject(request) || typeof request.method !== "string" || !/^[A-Za-z0-9_]+$/.test(request.method)
      || POLLING_METHODS.has(request.method.toLowerCase())) throw new Error("invalid Bot API call");
    for (const key of Object.keys(request)) {
      const lower = key.toLowerCase();
      if (lower === "inline_message_id" || (key !== lower && ["chat_id", "from_chat_id", "message_thread_id", "reply_parameters", "scope"].includes(lower))) {
        throw new Error(`unsupported target override: ${key}`);
      }
    }
    for (const field of ["reply_parameters", "scope"]) {
      if (request[field] != null && !isObject(request[field])) throw new Error(`${field} must be a JSON object`);
    }
    for (const [field, value] of [["chat_id", request], ["from_chat_id", request], ["chat_id", request.reply_parameters], ["chat_id", request.scope]] as const) {
      if (isObject(value) && Object.keys(value).some((key) => key.toLowerCase() === field && value[key] !== conv.chat_id)) {
        throw new Error(`${field} is outside bound chat`);
      }
    }
    let target = conv;
    if ("message_thread_id" in request) {
      const id = request.message_thread_id;
      if (id !== null && (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)) {
        throw new Error("message_thread_id must be a positive integer or null");
      }
      target = conversation(conv.chat_id, id ?? undefined);
      delete request.message_thread_id;
    }
    if (replyParameters) request.reply_parameters ??= replyParameters;
    applyAttachRefs(request, file);
    // Telegram.send must not turn arbitrary JSON strings into local uploads.
    const result = await telegram.send(target, request, { raw: true });
    if (request.method.toLowerCase() === "getfile" && isObject(result) && typeof result.file_path === "string" && result.file_path) {
      return { ...result, local_path: await storeDownload(telegram, result.file_path, attachmentsDir) };
    }
    return result;
  }

  const send = async (request: Request) => {
    if (replyParameters) request.reply_parameters = replyParameters;
    try {
      await telegram.send(conv, request, { raw: true });
    } catch (error) {
      const message = error instanceof GrammyError ? error.description : error instanceof Error ? error.message : String(error);
      if (request.parse_mode !== "HTML" || !/can't parse entities/i.test(message)) throw error;
      const plain = { ...request };
      delete plain.parse_mode;
      await telegram.send(conv, plain, { raw: true });
    }
  };

  const trimmed = content.trim();
  if (!file && !trimmed) throw new Error("reply requires text or a file");
  const caption = file && trimmed.length <= 1024 ? trimmed : "";
  if (!caption) {
    for (const text of splitHtml(content)) {
      if (/\S/.test(text)) await send({ method: "sendMessage", text, parse_mode: "HTML" });
    }
  }
  if (file) {
    const [method, field] = mediaSpec(file);
    const upload = (method: string, field: string) => send({
      method, [field]: new InputFile(file), ...(caption ? { caption, parse_mode: "HTML" } : {}),
    });
    try {
      await upload(method, field);
    } catch (error) {
      if (method === "sendDocument") throw error;
      await upload("sendDocument", "document");
    }
  }
}
