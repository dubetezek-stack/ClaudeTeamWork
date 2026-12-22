/* Turns files picked, pasted or dropped by the user into attachments for a chat
   message. Everything stays in memory as base64: the panel's CSP only allows
   data: images. */

export interface OutgoingAttachment {
  id: string;
  name: string;
  mediaType: string;
  /** Size in bytes of the content that is sent (after any image resize). */
  size: number;
  kind: "image" | "pdf" | "text";
  /** Base64, without the data: prefix. */
  data: string;
  previewDataUrl?: string;
}

export const MAX_ATTACHMENTS = 10;

const KB = 1024;
const MB = 1024 * KB;

const MAX_IMAGE_INPUT_BYTES = 50 * MB;
const MAX_IMAGE_BYTES = 4 * MB;
const MAX_IMAGE_SIDE = 2000;
const MAX_GIF_BYTES = 5 * MB;
const MAX_PDF_BYTES = 20 * MB;
const MAX_TEXT_BYTES = 512 * KB;

const PREVIEW_SIDE = 240;
const MAX_PREVIEW_CHARS = 60_000;

let nextId = 1;

/** Reads and validates a file. Throws an Error whose message can be shown to the user. */
export async function readAttachment(file: File): Promise<OutgoingAttachment> {
  const name = file.name || "file";
  const head = await readBytes(file.slice(0, KB), name);
  if (file.size === 0) throw new Error(`${name} is empty.`);

  // The content decides the type: extensions and MIME types are often missing or wrong.
  const imageType = sniffImageType(head);
  if (imageType) return readImage(file, name, imageType);
  if (startsWithPdfHeader(head)) return readPdf(file, name);
  if (looksLikeText(head, file.size > head.length)) return readText(file, name);

  throw new Error(
    `${name} is not supported. Attach PNG, JPEG, GIF or WebP images, PDFs, or text files.`
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${Math.round(bytes / KB)} KB`;
  return `${(bytes / MB).toFixed(1).replace(/\.0$/, "")} MB`;
}

/* --------------------------------------------------------------------------
   Images
   -------------------------------------------------------------------------- */

async function readImage(file: File, name: string, type: string): Promise<OutgoingAttachment> {
  const isGif = type === "image/gif";
  assertSize(file, name, isGif ? MAX_GIF_BYTES : MAX_IMAGE_INPUT_BYTES);

  let mediaType = type;
  let data = await readBase64(file, name);
  const image = await decodeImage(`data:${type};base64,${data}`, name);

  const longestSide = Math.max(image.naturalWidth, image.naturalHeight);
  if (!isGif && (longestSide > MAX_IMAGE_SIDE || file.size > MAX_IMAGE_BYTES)) {
    // A photo redrawn as PNG only gets bigger, so JPEG stays JPEG.
    const canvas = drawScaled(image, MAX_IMAGE_SIDE, type === "image/jpeg");
    let url = canvas.toDataURL(type === "image/jpeg" ? "image/jpeg" : "image/png", 0.85);
    if (base64Size(stripDataUrl(url)) > MAX_IMAGE_BYTES) {
      url = drawScaled(image, MAX_IMAGE_SIDE, true).toDataURL("image/jpeg", 0.85);
    }
    data = stripDataUrl(url);
    mediaType = url.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png";
    if (!data) throw new Error(`${name} could not be resized.`);
  }

  return {
    id: createId(),
    name: mediaType === type ? name : withExtension(name, mediaType === "image/png" ? "png" : "jpg"),
    mediaType,
    size: base64Size(data),
    kind: "image",
    data,
    previewDataUrl: createPreview(image),
  };
}

function decodeImage(url: string, name: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`${name} could not be read as an image.`));
    image.src = url;
  });
}

/** Draws the image so its longest side is at most `maxSide`. JPEG has no transparency, so it gets a white background. */
function drawScaled(image: HTMLImageElement, maxSide: number, opaque: boolean): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This image could not be processed.");
  if (opaque) {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function createPreview(image: HTMLImageElement): string | undefined {
  const png = drawScaled(image, PREVIEW_SIDE, false).toDataURL("image/png");
  if (png.length <= MAX_PREVIEW_CHARS) return png;

  for (const side of [PREVIEW_SIDE, PREVIEW_SIDE / 2]) {
    const canvas = drawScaled(image, side, true);
    for (const quality of [0.8, 0.5]) {
      const jpeg = canvas.toDataURL("image/jpeg", quality);
      if (jpeg.length <= MAX_PREVIEW_CHARS) return jpeg;
    }
  }
  return undefined;
}

function sniffImageType(bytes: Uint8Array): string | null {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/* --------------------------------------------------------------------------
   PDFs and text
   -------------------------------------------------------------------------- */

async function readPdf(file: File, name: string): Promise<OutgoingAttachment> {
  assertSize(file, name, MAX_PDF_BYTES);
  return {
    id: createId(),
    name,
    mediaType: "application/pdf",
    size: file.size,
    kind: "pdf",
    data: await readBase64(file, name),
  };
}

function startsWithPdfHeader(bytes: Uint8Array): boolean {
  return String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";
}

async function readText(file: File, name: string): Promise<OutgoingAttachment> {
  assertSize(file, name, MAX_TEXT_BYTES);
  if (!looksLikeText(await readBytes(file, name), false)) {
    throw new Error(`${name} is not a UTF-8 text file.`);
  }
  return {
    id: createId(),
    name,
    mediaType: "text/plain",
    size: file.size,
    kind: "text",
    data: await readBase64(file, name),
  };
}

/** `partial` allows a character cut in half at the end of the bytes. */
function looksLikeText(bytes: Uint8Array, partial: boolean): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: partial });
    return true;
  } catch {
    return false;
  }
}

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

function assertSize(file: File, name: string, maxBytes: number): void {
  if (file.size > maxBytes) {
    throw new Error(`${name} is over the ${formatBytes(maxBytes)} limit for this type of file.`);
  }
}

async function readBytes(blob: Blob, name: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    // Also what happens when a folder is dropped.
    throw new Error(`${name} could not be read. Folders cannot be attached.`);
  }
}

function readBase64(file: File, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(stripDataUrl(String(reader.result)));
    reader.onerror = () => reject(new Error(`${name} could not be read.`));
    reader.readAsDataURL(file);
  });
}

function stripDataUrl(url: string): string {
  return url.slice(url.indexOf(",") + 1);
}

function base64Size(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

function withExtension(name: string, extension: string): string {
  return `${name.replace(/\.[^.]+$/, "")}.${extension}`;
}

function createId(): string {
  return `att-${Date.now().toString(36)}-${nextId++}`;
}
