import { createRequire } from "node:module";
import type { ImageOptions } from "./config.ts";

const require = createRequire(import.meta.url);

interface PhotonImageLike {
  get_width(): number;
  get_height(): number;
  get_bytes(): Uint8Array;
  get_bytes_jpeg(quality: number): Uint8Array;
  free(): void;
}

interface PhotonModule {
  PhotonImage: { new_from_byteslice(bytes: Uint8Array): PhotonImageLike };
  resize(img: PhotonImageLike, width: number, height: number, filter: number): PhotonImageLike;
  SamplingFilter: { Lanczos3: number };
}

export interface ResizedImage {
  data: string;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  wasResized: boolean;
}

let photonCache: PhotonModule | null | undefined;
function loadPhoton(): PhotonModule | null {
  if (photonCache !== undefined) return photonCache;
  try {
    photonCache = require("@silvia-odwyer/photon-node") as PhotonModule;
  } catch {
    photonCache = null;
  }
  return photonCache;
}

function encode(bytes: Uint8Array, mimeType: string): { data: string; encodedSize: number; mimeType: string } {
  const data = Buffer.from(bytes).toString("base64");
  return { data, encodedSize: Buffer.byteLength(data, "utf8"), mimeType };
}

/** 按最大边长和字节上限缩放图片（Photon WASM，无原生编译依赖）。 */
export function resizeImage(inputBytes: Buffer, mimeType: string, opts: ImageOptions): ResizedImage | null {
  const photon = loadPhoton();
  if (!photon) return null;
  const inputBase64Size = Math.ceil(inputBytes.byteLength / 3) * 4;
  let image: PhotonImageLike | undefined;
  try {
    image = photon.PhotonImage.new_from_byteslice(inputBytes);
    const originalWidth = image.get_width();
    const originalHeight = image.get_height();
    if (originalWidth <= opts.maxWidth && originalHeight <= opts.maxHeight && inputBase64Size <= opts.maxBytes) {
      return {
        data: inputBytes.toString("base64"),
        mimeType,
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        wasResized: false,
      };
    }

    let width = originalWidth;
    let height = originalHeight;
    if (width > opts.maxWidth) {
      height = Math.max(1, Math.round((height * opts.maxWidth) / width));
      width = opts.maxWidth;
    }
    if (height > opts.maxHeight) {
      width = Math.max(1, Math.round((width * opts.maxHeight) / height));
      height = opts.maxHeight;
    }

    const qualities = Array.from(new Set([opts.jpegQuality, 85, 70, 55, 40]));
    for (;;) {
      const resized = photon.resize(image, width, height, photon.SamplingFilter.Lanczos3);
      let candidates: { data: string; encodedSize: number; mimeType: string }[];
      try {
        const png = encode(resized.get_bytes(), "image/png");
        const jpegs = qualities.map((q) => encode(resized.get_bytes_jpeg(q), "image/jpeg"));
        const [firstJpeg, ...restJpegs] = jpegs;
        const preferred = firstJpeg && firstJpeg.encodedSize < png.encodedSize ? [firstJpeg, png] : [png, ...(firstJpeg ? [firstJpeg] : [])];
        candidates = [...preferred, ...restJpegs];
      } finally {
        resized.free();
      }

      for (const c of candidates) {
        if (c.encodedSize <= opts.maxBytes) {
          return { data: c.data, mimeType: c.mimeType, originalWidth, originalHeight, width, height, wasResized: true };
        }
      }
      if (width === 1 && height === 1) break;
      const nextW = width === 1 ? 1 : Math.max(1, Math.floor(width * 0.75));
      const nextH = height === 1 ? 1 : Math.max(1, Math.floor(height * 0.75));
      if (nextW === width && nextH === height) break;
      width = nextW;
      height = nextH;
    }
    return null;
  } catch {
    return null;
  } finally {
    image?.free();
  }
}
