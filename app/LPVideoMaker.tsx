"use client";

import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

type RatioKey = "portrait" | "portrait45" | "square" | "landscape";
type QualityKey = "fast" | "compact" | "full";
type TextPositionKey = "below" | "bottom";
type TextAlignKey = "left" | "center" | "right";
type ExtraTextItem = { id: string; text: string; align: TextAlignKey; x: number; y: number; size: number; opacity: number; color: string; font: string; weight: number };
type RenderWakeLock = { release: () => Promise<void>; released?: boolean };
type ManualCanvasTrack = MediaStreamTrack & { requestFrame?: () => void };
type StoredFile = { blob: Blob; name: string; type: string; lastModified: number };
type CustomFontItem = { id: string; family: string; label: string; fileName: string; size: number; data: ArrayBuffer };
type StoredCustomFont = { id: string; label: string; fileName: string; size: number; data: ArrayBuffer };
type SavedProject = {
  version: 1;
  savedAt: number;
  audio: StoredFile | null;
  background: StoredFile | null;
  label: StoredFile | null;
  labelUsesBackground: boolean;
  customFonts?: StoredCustomFont[];
  settings: {
    ratio: RatioKey; quality: QualityKey; title: string; subtitle: string; textPosition: TextPositionKey;
    titleAlign: TextAlignKey; subtitleAlign: TextAlignKey; textOffsetX: number; textOffsetY: number;
    titleSize: number; subtitleSize: number; textGapSize: number; titleOpacity: number; subtitleOpacity: number;
    titleColor: string; subtitleColor: string; imageZoom: number; imageOffsetX: number; imageOffsetY: number;
    labelZoom: number; labelOffsetX: number; labelOffsetY: number; lightDirection: number; rimMotion: number;
    filterColor: string; filterOpacity: number; grainEnabled: boolean; grainAmount: number;
    extraTexts: ExtraTextItem[]; accent: string;
    titleFont?: string; subtitleFont?: string; titleWeight?: number; subtitleWeight?: number;
  };
};

const DEFAULT_FONT_KEY = "suit";
const DEFAULT_TITLE_WEIGHT = 700;
const DEFAULT_SUBTITLE_WEIGHT = 500;
const DEFAULT_EXTRA_WEIGHT = 600;
const MAX_CUSTOM_FONT_BYTES = 30 * 1024 * 1024;
const ENCODE_FINALIZE_TIMEOUT_MS = 30000;
const RENDER_END_HOLD_MS = 400;

const FALLBACK_FONT_TAIL = '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
const FONT_OPTIONS: { key: string; label: string; stack: string; loadFamily?: string }[] = [
  { key: "suit", label: "SUIT", stack: `"SUIT Variable", SUIT, ${FALLBACK_FONT_TAIL}`, loadFamily: "SUIT Variable" },
  { key: "pretendard", label: "Pretendard", stack: `"Pretendard Variable", Pretendard, ${FALLBACK_FONT_TAIL}`, loadFamily: "Pretendard Variable" },
  { key: "gothic", label: "기본 고딕", stack: FALLBACK_FONT_TAIL },
  { key: "myeongjo", label: "명조", stack: '"AppleMyungjo", "Nanum Myeongjo", "Noto Serif KR", Georgia, serif' },
  { key: "mono", label: "모노", stack: "ui-monospace, SFMono-Regular, Menlo, monospace" },
];
const WEIGHT_OPTIONS: { value: number; label: string }[] = [
  { value: 300, label: "얇게" },
  { value: 400, label: "보통" },
  { value: 500, label: "중간" },
  { value: 600, label: "약간 굵게" },
  { value: 700, label: "굵게" },
  { value: 800, label: "아주 굵게" },
];

function customFontFamily(id: string) {
  return `LPCustomFont_${id}`;
}

function customFontKey(id: string) {
  return `custom:${id}`;
}

function resolveFontStack(key: string | undefined, customFonts: CustomFontItem[]) {
  if (key && key.startsWith("custom:")) {
    const found = customFonts.find((font) => font.id === key.slice("custom:".length));
    if (found) return `"${found.family}", "SUIT Variable", SUIT, ${FALLBACK_FONT_TAIL}`;
  }
  return (FONT_OPTIONS.find((option) => option.key === key) ?? FONT_OPTIONS[0]).stack;
}

function fontLoadFamily(key: string | undefined, customFonts: CustomFontItem[]) {
  if (key && key.startsWith("custom:")) {
    return customFonts.find((font) => font.id === key.slice("custom:".length))?.family ?? null;
  }
  return FONT_OPTIONS.find((option) => option.key === key)?.loadFamily ?? null;
}

function normalizeFontKey(key: string | undefined, customFonts: CustomFontItem[]) {
  if (key && key.startsWith("custom:")) {
    return customFonts.some((font) => customFontKey(font.id) === key) ? key : DEFAULT_FONT_KEY;
  }
  return FONT_OPTIONS.some((option) => option.key === key) ? key! : DEFAULT_FONT_KEY;
}

function normalizeWeight(value: unknown, fallback: number) {
  const weight = typeof value === "number" ? value : Number(value);
  return WEIGHT_OPTIONS.some((option) => option.value === weight) ? weight : fallback;
}

// WOFF2 사양의 알려진 테이블 태그 목록(63개, 0~62). 63이면 파일에 태그가 직접 적혀 있다.
const WOFF2_KNOWN_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT",
  "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH",
  "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar",
  "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

function tagAt(view: DataView, offset: number) {
  if (offset + 4 > view.byteLength) return "";
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

// 가변 폰트인지(fvar 테이블)와 기본 굵기(OS/2 usWeightClass)를 폰트 파일에서 직접 읽는다.
// 가변 폰트는 굵기 범위를 선언해야 300~800이 실제로 달라지고, 일반 폰트는 기본 굵기를 선언해야 합성 굵기가 동작한다.
function inspectFontFile(data: ArrayBuffer): { variable: boolean; weight: number | null } {
  try {
    const view = new DataView(data);
    const bytes = new Uint8Array(data);
    const signature = tagAt(view, 0);
    if (signature === "wOF2") {
      const numTables = view.getUint16(12);
      let pos = 48;
      const readBase128 = () => {
        for (let i = 0; i < 5; i += 1) {
          const byte = bytes[pos];
          pos += 1;
          if ((byte & 0x80) === 0) break;
        }
      };
      for (let i = 0; i < numTables; i += 1) {
        const flags = bytes[pos];
        pos += 1;
        const tagIndex = flags & 0x3f;
        const transformVersion = (flags >> 6) & 0x03;
        let tableTag = WOFF2_KNOWN_TAGS[tagIndex] ?? "";
        if (tagIndex === 63) {
          tableTag = tagAt(view, pos);
          pos += 4;
        }
        if (tableTag === "fvar") return { variable: true, weight: null };
        const transformed = tableTag === "glyf" || tableTag === "loca" ? transformVersion === 0 : transformVersion !== 0;
        readBase128();
        if (transformed) readBase128();
      }
      return { variable: false, weight: null };
    }
    if (signature === "wOFF") {
      const numTables = view.getUint16(12);
      let variable = false;
      let weight: number | null = null;
      for (let i = 0; i < numTables; i += 1) {
        const record = 44 + i * 20;
        if (record + 20 > data.byteLength) break;
        const tableTag = tagAt(view, record);
        if (tableTag === "fvar") variable = true;
        if (tableTag === "OS/2") {
          const offset = view.getUint32(record + 4);
          const compressedLength = view.getUint32(record + 8);
          const originalLength = view.getUint32(record + 12);
          if (compressedLength === originalLength && offset + 6 <= data.byteLength) weight = view.getUint16(offset + 4);
        }
      }
      return { variable, weight };
    }
    if (signature === "\u0000\u0001\u0000\u0000" || signature === "OTTO" || signature === "true") {
      const numTables = view.getUint16(4);
      let variable = false;
      let weight: number | null = null;
      for (let i = 0; i < numTables; i += 1) {
        const record = 12 + i * 16;
        if (record + 16 > data.byteLength) break;
        const tableTag = tagAt(view, record);
        if (tableTag === "fvar") variable = true;
        if (tableTag === "OS/2") {
          const offset = view.getUint32(record + 8);
          if (offset + 6 <= data.byteLength) weight = view.getUint16(offset + 4);
        }
      }
      return { variable, weight };
    }
  } catch {
    // 폰트 구조를 해석하지 못하면 기본 방식(일반 폰트)으로 등록한다.
  }
  return { variable: false, weight: null };
}

function fontFaceDescriptors(data: ArrayBuffer): FontFaceDescriptors | undefined {
  const info = inspectFontFile(data);
  if (info.variable) return { weight: "100 900", style: "normal" };
  if (info.weight && Number.isFinite(info.weight)) return { weight: String(Math.min(1000, Math.max(1, info.weight))), style: "normal" };
  return undefined;
}

function saveFailureHint(error: unknown) {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  if (name === "SecurityError" || name === "NotAllowedError") return "브라우저가 이 기기의 저장을 막고 있어요. 시크릿 모드나 사이트 저장 설정을 확인해 주세요.";
  if (name === "InvalidStateError" || name === "VersionError") return "저장 공간을 다른 탭이 쓰고 있거나 예전 데이터와 충돌했어요. 앱을 다시 열어 시도해 주세요.";
  if (name === "DataCloneError") return "내 폰트처럼 큰 데이터를 복사하지 못했어요. 내 폰트를 빼고 다시 저장해 주세요.";
  if (name === "UnknownError" || name === "AbortError") return "기기 저장 공간에 문제가 생겼어요. 저장 공간을 확인한 뒤 다시 시도해 주세요.";
  return name ? `원인: ${name}. 저장 공간을 확인한 뒤 다시 시도해 주세요.` : "저장 공간을 확인한 뒤 다시 시도해 주세요.";
}

const PROJECT_DB = "lp-video-maker-projects";
const PROJECT_STORE = "projects";
const CURRENT_PROJECT_KEY = "current";

function openProjectDb() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(PROJECT_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(PROJECT_STORE)) request.result.createObjectStore(PROJECT_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("저장 공간을 열지 못했어요."));
  });
}

async function saveProjectRecord(project: SavedProject) {
  const db = await openProjectDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(PROJECT_STORE, "readwrite");
    transaction.objectStore(PROJECT_STORE).put(project, CURRENT_PROJECT_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("프로젝트를 저장하지 못했어요."));
    transaction.onabort = () => reject(transaction.error ?? new Error("프로젝트 저장이 중단됐어요."));
  });
  db.close();
}

async function readProjectRecord() {
  const db = await openProjectDb();
  const project = await new Promise<SavedProject | undefined>((resolve, reject) => {
    const request = db.transaction(PROJECT_STORE, "readonly").objectStore(PROJECT_STORE).get(CURRENT_PROJECT_KEY);
    request.onsuccess = () => resolve(request.result as SavedProject | undefined);
    request.onerror = () => reject(request.error ?? new Error("저장한 프로젝트를 읽지 못했어요."));
  });
  db.close();
  return project;
}

function storeFile(file: File | null): StoredFile | null {
  return file ? { blob: file, name: file.name, type: file.type, lastModified: file.lastModified } : null;
}

function restoreFile(file: StoredFile | null) {
  return file ? new File([file.blob], file.name, { type: file.type, lastModified: file.lastModified }) : null;
}

const RATIOS: Record<RatioKey, { label: string; ratio: number }> = {
  portrait: { label: "스토리 9:16", ratio: 9 / 16 },
  portrait45: { label: "피드 4:5", ratio: 4 / 5 },
  square: { label: "정사각 1:1", ratio: 1 },
  landscape: { label: "가로 16:9", ratio: 16 / 9 },
};

const QUALITIES: Record<QualityKey, { label: string; width: number; bitrate: number; audioBitrate: number; fps: number; hint: string; fixedWidth?: boolean }> = {
  fast: { label: "빠른 저용량", width: 1080, bitrate: 1_050_000, audioBitrate: 96_000, fps: 15, hint: "15fps", fixedWidth: true },
  compact: { label: "용량 절약", width: 720, bitrate: 1_400_000, audioBitrate: 128_000, fps: 30, hint: "추천" },
  full: { label: "고화질", width: 1080, bitrate: 9_000_000, audioBitrate: 128_000, fps: 30, hint: "고선명" },
};

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds)) return "00:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes > 100 * 1024 * 1024 ? 0 : 1)}MB`;
}

function fileStem(name: string) {
  return name.replace(/\.[^/.]+$/, "").replace(/[\\/:*?"<>|]+/g, "-").trim() || "LP-video";
}

function coverImage(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
) {
  const sourceRatio = image.naturalWidth / image.naturalHeight;
  const targetRatio = w / h;
  let sw = image.naturalWidth;
  let sh = image.naturalHeight;
  if (sourceRatio > targetRatio) {
    sw = sh * targetRatio;
  } else {
    sh = sw / targetRatio;
  }
  sw /= Math.max(1, zoom);
  sh /= Math.max(1, zoom);
  const sx = (image.naturalWidth - sw) * ((Math.max(-100, Math.min(100, offsetX)) + 100) / 200);
  const sy = (image.naturalHeight - sh) * ((Math.max(-100, Math.min(100, offsetY)) + 100) / 200);
  ctx.drawImage(image, sx, sy, sw, sh, x, y, w, h);
}

function drawStaticBackgroundLayer(
  canvas: HTMLCanvasElement,
  backgroundImage: HTMLImageElement | null,
  imageZoom: number,
  imageOffsetX: number,
  imageOffsetY: number,
  filterColor: string,
  filterOpacity: number,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width: w, height: h } = canvas;
  const short = Math.min(w, h);
  ctx.clearRect(0, 0, w, h);
  if (backgroundImage) {
    ctx.filter = `blur(${Math.round(short * 0.045)}px) saturate(.72) brightness(.43)`;
    coverImage(ctx, backgroundImage, -short * 0.08, -short * 0.08, w + short * 0.16, h + short * 0.16, imageZoom, imageOffsetX, imageOffsetY);
    ctx.filter = "none";
  } else {
    ctx.fillStyle = "#282823";
    ctx.fillRect(0, 0, w, h);
  }
  if (filterOpacity > 0) {
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(100, filterOpacity)) / 100;
    ctx.fillStyle = filterColor;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }
  const shade = ctx.createLinearGradient(0, 0, 0, h);
  shade.addColorStop(0, "rgba(10,10,8,.2)");
  shade.addColorStop(.55, "rgba(10,10,8,.36)");
  shade.addColorStop(1, "rgba(10,10,8,.78)");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, w, h);
}

function drawFilmGrain(ctx: CanvasRenderingContext2D, w: number, h: number, amount: number, angle: number) {
  if (amount <= 0) return;
  const strength = Math.max(0, Math.min(100, amount));
  const count = Math.round(120 + strength * 6);
  let seed = (Math.floor(angle * 10000) + 0x6d2b79f5) >>> 0;
  const random = () => {
    seed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    seed ^= seed + Math.imul(seed ^ (seed >>> 7), 61 | seed);
    return ((seed ^ (seed >>> 14)) >>> 0) / 4294967296;
  };
  ctx.save();
  ctx.globalAlpha = .025 + strength * .0015;
  for (let i = 0; i < count; i += 1) {
    const size = 1 + random() * Math.max(1.2, Math.min(w, h) * .003);
    ctx.fillStyle = random() > .5 ? "#ffffff" : "#000000";
    ctx.fillRect(random() * w, random() * h, size, size);
  }
  ctx.restore();
}

function drawRotatingVinylTexture(ctx: CanvasRenderingContext2D, radius: number, short: number, lightAngle: number) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(0, 0, radius * .982, 0, Math.PI * 2);
  ctx.clip();
  ctx.globalCompositeOperation = "screen";
  ctx.lineCap = "round";

  const glints = [
    { radius: .56, start: lightAngle - .3, length: .54, alpha: .22 },
    { radius: .64, start: lightAngle - .24, length: .43, alpha: .17 },
    { radius: .73, start: lightAngle - .18, length: .64, alpha: .2 },
    { radius: .82, start: lightAngle - .1, length: .47, alpha: .16 },
    { radius: .9, start: lightAngle, length: .58, alpha: .21 },
  ];
  glints.forEach((glint) => {
    ctx.strokeStyle = `rgba(255,255,248,${glint.alpha})`;
    ctx.lineWidth = Math.max(1, short * .0022);
    ctx.beginPath();
    ctx.arc(0, 0, radius * glint.radius, glint.start, glint.start + glint.length);
    ctx.stroke();
  });

  ctx.fillStyle = "rgba(255,255,248,.055)";
  ctx.beginPath();
  const bandStart = lightAngle + .65;
  const bandEnd = bandStart + .22;
  ctx.moveTo(Math.cos(bandStart) * radius * .47, Math.sin(bandStart) * radius * .47);
  ctx.arc(0, 0, radius * .95, bandStart, bandEnd);
  ctx.lineTo(Math.cos(bandEnd + .08) * radius * .47, Math.sin(bandEnd + .08) * radius * .47);
  ctx.arc(0, 0, radius * .47, bandEnd + .08, bandStart, true);
  ctx.closePath();
  ctx.fill();

  const scratches = [
    { radius: .58, start: -2.42, length: .34, alpha: .24 },
    { radius: .67, start: .38, length: .19, alpha: .18 },
    { radius: .77, start: 2.08, length: .42, alpha: .21 },
    { radius: .87, start: -1.08, length: .27, alpha: .2 },
    { radius: .93, start: 1.18, length: .16, alpha: .17 },
  ];
  scratches.forEach((scratch) => {
    ctx.strokeStyle = `rgba(255,255,248,${scratch.alpha})`;
    ctx.lineWidth = Math.max(1, short * .00135);
    ctx.beginPath();
    ctx.arc(0, 0, radius * scratch.radius, scratch.start, scratch.start + scratch.length);
    ctx.stroke();
  });

  ctx.restore();
}

function lightDirectionLabel(degrees: number) {
  if (degrees >= -22 && degrees < 22) return "오른쪽";
  if (degrees >= 22 && degrees < 68) return "오른쪽 아래";
  if (degrees >= 68 && degrees < 112) return "아래";
  if (degrees >= 112 && degrees < 158) return "왼쪽 아래";
  if (degrees >= 158 || degrees < -158) return "왼쪽";
  if (degrees >= -158 && degrees < -112) return "왼쪽 위";
  if (degrees >= -112 && degrees < -68) return "위";
  return "오른쪽 위";
}

function textLines(text: string) {
  return text.replace(/\r/g, "").split("\n");
}

function colorWithOpacity(color: string, opacity: number) {
  const normalized = color.replace("#", "");
  const expanded = normalized.length === 3 ? normalized.split("").map((value) => value + value).join("") : normalized;
  const value = Number.parseInt(expanded, 16);
  const red = Number.isFinite(value) ? (value >> 16) & 255 : 255;
  const green = Number.isFinite(value) ? (value >> 8) & 255 : 255;
  const blue = Number.isFinite(value) ? value & 255 : 255;
  return `rgba(${red}, ${green}, ${blue}, ${Math.max(0, Math.min(100, opacity)) / 100})`;
}

function drawTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  firstBaseline: number,
  maxWidth: number,
  fontSize: number,
  lineHeight: number,
  align: TextAlignKey,
  color: string,
  opacity: number,
) {
  ctx.save();
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = color;
  ctx.globalAlpha = Math.max(0, Math.min(100, opacity)) / 100;
  textLines(text).forEach((line, index) => {
    const cleanLine = line.trim();
    if (!cleanLine) return;
    const measuredWidth = ctx.measureText(cleanLine).width;
    const renderedWidth = Math.min(measuredWidth, maxWidth);
    const drawX = align === "center" ? x - renderedWidth / 2 : align === "right" ? x - renderedWidth : x;
    ctx.fillText(cleanLine, drawX, firstBaseline + index * fontSize * lineHeight, maxWidth);
  });
  ctx.restore();
}

function drawFrame(
  canvas: HTMLCanvasElement,
  backgroundLayer: HTMLCanvasElement | null,
  backgroundImage: HTMLImageElement | null,
  labelImage: HTMLImageElement | null,
  angle: number,
  title: string,
  subtitle: string,
  accent: string,
  textPosition: TextPositionKey,
  titleAlign: TextAlignKey,
  subtitleAlign: TextAlignKey,
  textOffsetX: number,
  textOffsetY: number,
  titleSize: number,
  subtitleSize: number,
  textGapSize: number,
  titleOpacity: number,
  subtitleOpacity: number,
  titleColor: string,
  subtitleColor: string,
  labelZoom: number,
  labelOffsetX: number,
  labelOffsetY: number,
  lightDirection: number,
  rimMotion: number,
  grainAmount: number,
  extraTexts: ExtraTextItem[],
  textFonts: { title: string; subtitle: string; titleWeight: number; subtitleWeight: number },
  fontStackFor: (key: string) => string,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width: w, height: h } = canvas;
  const short = Math.min(w, h);
  ctx.clearRect(0, 0, w, h);

  ctx.save();
  if (backgroundLayer && backgroundLayer.width === w && backgroundLayer.height === h) {
    ctx.drawImage(backgroundLayer, 0, 0);
  } else {
    ctx.fillStyle = "#282823";
    ctx.fillRect(0, 0, w, h);
  }
  drawFilmGrain(ctx, w, h, grainAmount, angle);

  const discRadius = short * (w < h ? 0.39 : 0.31);
  const discX = w / 2;
  const discY = h * (w < h ? 0.43 : 0.47);
  const lightAngle = lightDirection * Math.PI / 180;
  const motion = Math.max(0, Math.min(100, rimMotion)) / 100;
  const shadowPulse = .5 + .5 * Math.sin(angle * 1.35 + lightAngle);
  const shadowDistance = short * (.018 + motion * (.008 + shadowPulse * .012));
  const shadowAngle = lightAngle + Math.PI + Math.sin(angle * .72) * .16 * motion;

  ctx.save();
  ctx.translate(discX, discY);
  ctx.shadowColor = `rgba(0,0,0,${.48 + shadowPulse * .24 * motion})`;
  ctx.shadowBlur = short * (.038 + motion * (.014 + shadowPulse * .018));
  ctx.shadowOffsetX = Math.cos(shadowAngle) * shadowDistance;
  ctx.shadowOffsetY = Math.sin(shadowAngle) * shadowDistance;
  ctx.beginPath();
  ctx.arc(0, 0, discRadius, 0, Math.PI * 2);
  ctx.fillStyle = "#0b0b0b";
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  const sheen = ctx.createRadialGradient(-discRadius * .28, -discRadius * .32, 0, 0, 0, discRadius);
  sheen.addColorStop(0, "rgba(255,255,255,.16)");
  sheen.addColorStop(.32, "rgba(255,255,255,.02)");
  sheen.addColorStop(.64, "rgba(255,255,255,.075)");
  sheen.addColorStop(1, "rgba(255,255,255,.02)");
  ctx.fillStyle = sheen;
  ctx.beginPath();
  ctx.arc(0, 0, discRadius * .985, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(255,255,255,.12)";
  ctx.lineWidth = Math.max(1, short * .0012);
  for (let r = discRadius * .52; r < discRadius * .94; r += discRadius * .027) {
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.rotate(angle);
  drawRotatingVinylTexture(ctx, discRadius, short, lightAngle);
  const labelRadius = discRadius * .43;
  ctx.save();
  ctx.beginPath();
  ctx.arc(0, 0, labelRadius, 0, Math.PI * 2);
  ctx.clip();
  const centerImage = labelImage ?? backgroundImage;
  if (centerImage) {
    ctx.imageSmoothingQuality = "high";
    coverImage(ctx, centerImage, -labelRadius, -labelRadius, labelRadius * 2, labelRadius * 2, labelZoom, labelOffsetX, labelOffsetY);
  } else {
    ctx.fillStyle = accent;
    ctx.fillRect(-labelRadius, -labelRadius, labelRadius * 2, labelRadius * 2);
  }
  ctx.fillStyle = "rgba(0,0,0,.08)";
  ctx.fillRect(-labelRadius, -labelRadius, labelRadius * 2, labelRadius * 2);
  ctx.restore();

  ctx.fillStyle = "#0a0a0a";
  ctx.beginPath();
  ctx.arc(0, 0, discRadius * .035, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,.75)";
  ctx.beginPath();
  ctx.arc(-discRadius * .009, -discRadius * .009, discRadius * .012, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  if (title || subtitle) {
    const titleFontSize = short * (titleSize / 100);
    const subtitleFontSize = short * (subtitleSize / 100);
    const titleInternalLineHeight = 1.15;
    const subtitleInternalLineHeight = 1.35;
    const titleRows = title ? textLines(title).length : 0;
    const subtitleRows = subtitle ? textLines(subtitle).length : 0;
    const titleHeight = titleRows ? titleFontSize + Math.max(0, titleRows - 1) * titleFontSize * titleInternalLineHeight : 0;
    const subtitleHeight = subtitleRows ? subtitleFontSize + Math.max(0, subtitleRows - 1) * subtitleFontSize * subtitleInternalLineHeight : 0;
    const textGap = title && subtitle ? short * (textGapSize / 100) : 0;
    const blockHeight = titleHeight + textGap + subtitleHeight;
    const naturalTop = textPosition === "below"
      ? discY + discRadius + short * .058
      : h - short * .08 - blockHeight;
    const blockTop = Math.min(h - short * .06 - blockHeight, naturalTop);
    const rawShiftY = (textOffsetY / 100) * h * .36;
    const shiftY = Math.max(short * .06 - blockTop, Math.min(h - short * .06 - (blockTop + blockHeight), rawShiftY));
    const anchorX = (align: TextAlignKey) => {
      const base = align === "left" ? short * .09 : align === "right" ? w - short * .09 : w / 2;
      return Math.max(short * .04, Math.min(w - short * .04, base + (textOffsetX / 100) * w * .22));
    };
    let nextTop = blockTop + shiftY;
    ctx.font = `${textFonts.titleWeight} ${Math.round(titleFontSize)}px ${fontStackFor(textFonts.title)}`;
    if (title) {
      drawTextLines(ctx, title, anchorX(titleAlign), nextTop + titleFontSize, w - short * .18, titleFontSize, titleInternalLineHeight, titleAlign, titleColor, titleOpacity);
      nextTop += titleHeight + textGap;
    }
    if (subtitle) {
      ctx.font = `${textFonts.subtitleWeight} ${Math.round(subtitleFontSize)}px ${fontStackFor(textFonts.subtitle)}`;
      drawTextLines(ctx, subtitle, anchorX(subtitleAlign), nextTop + subtitleFontSize, w - short * .18, subtitleFontSize, subtitleInternalLineHeight, subtitleAlign, subtitleColor, subtitleOpacity);
    }
  }
  if (extraTexts.length) {
    ctx.save();
    ctx.fillStyle = "#fffdf5";
    ctx.shadowColor = "rgba(0,0,0,.5)";
    ctx.shadowBlur = short * .012;
    extraTexts.forEach((item) => {
      if (!item.text.trim()) return;
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.fillStyle = colorWithOpacity(item.color, item.opacity);
      ctx.textAlign = item.align;
      ctx.textBaseline = "middle";
      ctx.font = `${normalizeWeight(item.weight, DEFAULT_EXTRA_WEIGHT)} ${Math.round(short * (item.size / 100))}px ${fontStackFor(item.font ?? DEFAULT_FONT_KEY)}`;
      ctx.fillText(item.text, w * (item.x / 100), h * (item.y / 100), w - short * .16);
      ctx.restore();
    });
    ctx.restore();
  }
  ctx.restore();
}

export default function LPVideoMaker() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const labelImageRef = useRef<HTMLImageElement | null>(null);
  const backgroundLayerRef = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);
  const animationRef = useRef<number | null>(null);
  const renderTimerRef = useRef<number | null>(null);
  const captureFrameRef = useRef<() => void>(() => undefined);
  const paintStillRef = useRef<(angle?: number) => void>(() => undefined);
  const audioContextRef = useRef<AudioContext | null>(null);
  const monitorGainRef = useRef<GainNode | null>(null);
  const mediaDestinationRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const renderStreamRef = useRef<MediaStream | null>(null);
  const wakeLockRef = useRef<RenderWakeLock | null>(null);
  const renderActiveRef = useRef(false);
  const renderPausedRef = useRef(false);
  const pauseRenderRef = useRef<() => void>(() => undefined);
  const lastProgressRef = useRef(0);
  const finishPlaybackRef = useRef<(() => void) | null>(null);
  const finalizeCancelRef = useRef<(() => void) | null>(null);
  const customFontFacesRef = useRef<Map<string, FontFace>>(new Map());

  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [labelImageFile, setLabelImageFile] = useState<File | null>(null);
  const [labelUsesBackground, setLabelUsesBackground] = useState(true);
  const [duration, setDuration] = useState(0);
  const [ratio, setRatio] = useState<RatioKey>("portrait");
  const [quality, setQuality] = useState<QualityKey>("compact");
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [textPosition, setTextPosition] = useState<TextPositionKey>("below");
  const [titleAlign, setTitleAlign] = useState<TextAlignKey>("center");
  const [subtitleAlign, setSubtitleAlign] = useState<TextAlignKey>("center");
  const [textOffsetX, setTextOffsetX] = useState(0);
  const [textOffsetY, setTextOffsetY] = useState(0);
  const [titleSize, setTitleSize] = useState(5.2);
  const [subtitleSize, setSubtitleSize] = useState(2.5);
  const [textGapSize, setTextGapSize] = useState(2.2);
  const [titleOpacity, setTitleOpacity] = useState(100);
  const [subtitleOpacity, setSubtitleOpacity] = useState(72);
  const [titleColor, setTitleColor] = useState("#fffdf5");
  const [subtitleColor, setSubtitleColor] = useState("#fffdf5");
  const [titleFont, setTitleFont] = useState(DEFAULT_FONT_KEY);
  const [subtitleFont, setSubtitleFont] = useState(DEFAULT_FONT_KEY);
  const [titleWeight, setTitleWeight] = useState(DEFAULT_TITLE_WEIGHT);
  const [subtitleWeight, setSubtitleWeight] = useState(DEFAULT_SUBTITLE_WEIGHT);
  const [customFonts, setCustomFonts] = useState<CustomFontItem[]>([]);
  const [isFontBusy, setIsFontBusy] = useState(false);
  const [customFontNotice, setCustomFontNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [imageZoom, setImageZoom] = useState(100);
  const [imageOffsetX, setImageOffsetX] = useState(0);
  const [imageOffsetY, setImageOffsetY] = useState(0);
  const [labelZoom, setLabelZoom] = useState(100);
  const [labelOffsetX, setLabelOffsetX] = useState(0);
  const [labelOffsetY, setLabelOffsetY] = useState(0);
  const [lightDirection, setLightDirection] = useState(-45);
  const [rimMotion, setRimMotion] = useState(72);
  const [filterColor, setFilterColor] = useState("#111827");
  const [filterOpacity, setFilterOpacity] = useState(0);
  const [grainEnabled, setGrainEnabled] = useState(false);
  const [grainAmount, setGrainAmount] = useState(24);
  const [extraTexts, setExtraTexts] = useState<ExtraTextItem[]>([]);
  const [accent, setAccent] = useState("#e2ff62");
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isPreviewHidden, setIsPreviewHidden] = useState(false);
  const [isRendering, setIsRendering] = useState(false);
  const [isRenderPaused, setIsRenderPaused] = useState(false);
  const [progress, setProgress] = useState(0);
  const [output, setOutput] = useState<{ url: string; file: File } | null>(null);
  const [message, setMessage] = useState("");
  const [saveMessage, setSaveMessage] = useState("");
  const [isSharing, setIsSharing] = useState(false);
  const [installHint, setInstallHint] = useState(false);
  const [projectStatus, setProjectStatus] = useState("저장한 프로젝트를 확인하는 중이에요.");
  const [projectSavedAt, setProjectSavedAt] = useState<number | null>(null);
  const [isProjectBusy, setIsProjectBusy] = useState(false);

  const dims = useMemo(() => {
    const preset = QUALITIES[quality];
    const width = preset.width;
    const selected = RATIOS[ratio].ratio;
    if (preset.fixedWidth) return { width, height: Math.round(width / selected) };
    if (selected <= 1) return { width, height: Math.round(width / selected) };
    return { width: Math.round(width * selected), height: width };
  }, [quality, ratio]);

  const estimatedBytes = duration ? (duration * (QUALITIES[quality].bitrate + QUALITIES[quality].audioBitrate)) / 8 : 0;

  const fontStackFor = useCallback((key: string) => resolveFontStack(key, customFonts), [customFonts]);

  const paintStill = useCallback((angle = 0) => {
    if (!canvasRef.current) return;
    const canvas = canvasRef.current;
    const backgroundKey = [
      canvas.width, canvas.height, imageFile?.name ?? "", imageFile?.size ?? 0, imageFile?.lastModified ?? 0,
      imageZoom, imageOffsetX, imageOffsetY, filterColor, filterOpacity,
    ].join(":");
    if (!backgroundLayerRef.current || backgroundLayerRef.current.key !== backgroundKey) {
      const backgroundCanvas = document.createElement("canvas");
      backgroundCanvas.width = canvas.width;
      backgroundCanvas.height = canvas.height;
      drawStaticBackgroundLayer(
        backgroundCanvas,
        imageRef.current,
        imageZoom / 100,
        imageOffsetX,
        imageOffsetY,
        filterColor,
        filterOpacity,
      );
      backgroundLayerRef.current = { key: backgroundKey, canvas: backgroundCanvas };
    }
    drawFrame(
      canvas,
      backgroundLayerRef.current.canvas,
      imageRef.current,
      labelImageRef.current,
      angle,
      title,
      subtitle,
      accent,
      textPosition,
      titleAlign,
      subtitleAlign,
      textOffsetX,
      textOffsetY,
      titleSize,
      subtitleSize,
      textGapSize,
      titleOpacity,
      subtitleOpacity,
      titleColor,
      subtitleColor,
      labelZoom / 100,
      labelOffsetX,
      labelOffsetY,
      lightDirection,
      rimMotion,
      grainEnabled ? grainAmount : 0,
      extraTexts,
      { title: titleFont, subtitle: subtitleFont, titleWeight, subtitleWeight },
      fontStackFor,
    );
  }, [title, subtitle, accent, textPosition, titleAlign, subtitleAlign, textOffsetX, textOffsetY, titleSize, subtitleSize, textGapSize, titleOpacity, subtitleOpacity, titleColor, subtitleColor, titleFont, subtitleFont, titleWeight, subtitleWeight, fontStackFor, imageFile, imageZoom, imageOffsetX, imageOffsetY, labelZoom, labelOffsetX, labelOffsetY, lightDirection, rimMotion, filterColor, filterOpacity, grainEnabled, grainAmount, extraTexts]);

  useEffect(() => {
    paintStillRef.current = paintStill;
  }, [paintStill]);

  function addExtraText() {
    if (extraTexts.length >= 6) return;
    const index = extraTexts.length;
    setExtraTexts((items) => [...items, {
      id: `${Date.now()}-${index}`,
      text: "추가 텍스트",
      align: "center",
      x: 50,
      y: Math.min(90, 68 + index * 7),
      size: 3.2,
      opacity: 100,
      color: "#fffdf5",
      font: DEFAULT_FONT_KEY,
      weight: DEFAULT_EXTRA_WEIGHT,
    }]);
  }

  function updateExtraText(id: string, patch: Partial<ExtraTextItem>) {
    setExtraTexts((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item));
  }

  useEffect(() => {
    let cancelled = false;
    const decodeImage = (file: File) => new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      const url = URL.createObjectURL(file);
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("저장된 이미지를 다시 불러오지 못했어요."));
      };
      image.src = url;
    });

    const restoreSavedProject = async () => {
      if (!("indexedDB" in window)) {
        setProjectStatus("이 브라우저에서는 프로젝트 저장을 지원하지 않아요.");
        return;
      }
      try {
        const project = await readProjectRecord();
        if (!project || cancelled) {
          setProjectStatus("현재 작업을 이 기기에 저장할 수 있어요.");
          return;
        }
        const settings = project.settings;
        const restoredFonts: CustomFontItem[] = [];
        if ("fonts" in document) {
          for (const storedFont of Array.isArray(project.customFonts) ? project.customFonts : []) {
            if (!storedFont?.id || !storedFont.data) continue;
            try {
              const data = storedFont.data instanceof ArrayBuffer ? storedFont.data : await new Response(storedFont.data).arrayBuffer();
              const family = customFontFamily(storedFont.id);
              const face = new FontFace(family, data, fontFaceDescriptors(data));
              await face.load();
              document.fonts.add(face);
              customFontFacesRef.current.set(storedFont.id, face);
              restoredFonts.push({
                id: storedFont.id, family,
                label: storedFont.label || storedFont.fileName || "내 폰트",
                fileName: storedFont.fileName || "font",
                size: storedFont.size ?? data.byteLength,
                data,
              });
            } catch {
              // 저장해 둔 내 폰트를 다시 등록하지 못해도 나머지 프로젝트는 그대로 불러온다.
            }
          }
        }
        if (cancelled) return;
        if (restoredFonts.length) setCustomFonts(restoredFonts);
        setRatio(settings.ratio); setQuality(settings.quality); setTitle(settings.title); setSubtitle(settings.subtitle);
        setTextPosition(settings.textPosition); setTitleAlign(settings.titleAlign); setSubtitleAlign(settings.subtitleAlign);
        setTextOffsetX(settings.textOffsetX); setTextOffsetY(settings.textOffsetY); setTitleSize(settings.titleSize);
        setSubtitleSize(settings.subtitleSize); setTextGapSize(settings.textGapSize); setTitleOpacity(settings.titleOpacity);
        setSubtitleOpacity(settings.subtitleOpacity); setTitleColor(settings.titleColor); setSubtitleColor(settings.subtitleColor);
        setImageZoom(settings.imageZoom); setImageOffsetX(settings.imageOffsetX); setImageOffsetY(settings.imageOffsetY);
        setLabelZoom(settings.labelZoom); setLabelOffsetX(settings.labelOffsetX); setLabelOffsetY(settings.labelOffsetY);
        setLightDirection(settings.lightDirection); setRimMotion(settings.rimMotion); setFilterColor(settings.filterColor);
        setFilterOpacity(settings.filterOpacity); setGrainEnabled(settings.grainEnabled); setGrainAmount(settings.grainAmount);
        setExtraTexts((Array.isArray(settings.extraTexts) ? settings.extraTexts : []).map((item) => ({
          ...item,
          font: normalizeFontKey(item.font, restoredFonts),
          weight: normalizeWeight(item.weight, DEFAULT_EXTRA_WEIGHT),
        })));
        setTitleFont(normalizeFontKey(settings.titleFont, restoredFonts));
        setSubtitleFont(normalizeFontKey(settings.subtitleFont, restoredFonts));
        setTitleWeight(normalizeWeight(settings.titleWeight, DEFAULT_TITLE_WEIGHT));
        setSubtitleWeight(normalizeWeight(settings.subtitleWeight, DEFAULT_SUBTITLE_WEIGHT));
        setAccent(settings.accent);

        const restoredAudio = restoreFile(project.audio);
        if (restoredAudio) {
          const audio = new Audio();
          audio.preload = "metadata";
          audio.src = URL.createObjectURL(restoredAudio);
          audioRef.current = audio;
          setAudioFile(restoredAudio);
          audio.addEventListener("loadedmetadata", () => setDuration(audio.duration), { once: true });
          audio.load();
        }

        const restoredBackground = restoreFile(project.background);
        const restoredLabel = restoreFile(project.label);
        if (restoredBackground) {
          const backgroundImage = await decodeImage(restoredBackground);
          if (cancelled) return;
          imageRef.current = backgroundImage;
          setImageFile(restoredBackground);
          if (project.labelUsesBackground) {
            labelImageRef.current = backgroundImage;
            setLabelImageFile(restoredBackground);
          }
        }
        if (!project.labelUsesBackground && restoredLabel) {
          const labelImage = await decodeImage(restoredLabel);
          if (cancelled) return;
          labelImageRef.current = labelImage;
          setLabelImageFile(restoredLabel);
        }
        setLabelUsesBackground(project.labelUsesBackground);
        setProjectSavedAt(project.savedAt);
        setProjectStatus("저장한 프로젝트를 다시 불러왔어요.");
        paintStillRef.current();
      } catch {
        if (!cancelled) setProjectStatus("저장한 프로젝트를 불러오지 못했어요. 새로 저장해 주세요.");
      }
    };
    void restoreSavedProject();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!canvasRef.current) return;
    canvasRef.current.width = dims.width;
    canvasRef.current.height = dims.height;
    paintStill();
  }, [dims, paintStill]);

  // SUIT 웹폰트가 늦게 도착해도 캔버스 글자가 같은 서체로 다시 그려지도록 한다.
  useEffect(() => {
    if (!("fonts" in document) || !document.fonts?.ready) return;
    let cancelled = false;
    void document.fonts.ready.then(() => { if (!cancelled) paintStillRef.current(); });
    return () => { cancelled = true; };
  }, []);

  // 제목·설명·추가 텍스트에 고른 웹폰트(Pretendard 등)가 필요한 순간에만 불려오고, 도착하면 캔버스를 다시 그린다.
  useEffect(() => {
    if (!("fonts" in document) || !document.fonts?.load) return;
    const keys = new Set<string>([titleFont, subtitleFont, ...extraTexts.map((item) => item.font ?? DEFAULT_FONT_KEY)]);
    const loads: Promise<unknown>[] = [];
    keys.forEach((key) => {
      const family = fontLoadFamily(key, customFonts);
      if (!family) return;
      loads.push(document.fonts.load(`700 32px "${family}"`).catch(() => []));
    });
    if (!loads.length) return;
    let cancelled = false;
    void Promise.all(loads).then(() => { if (!cancelled) paintStillRef.current(); });
    return () => { cancelled = true; };
  }, [titleFont, subtitleFont, extraTexts, customFonts]);

  async function onCustomFont(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (!/\.(ttf|otf|woff2?)$/i.test(file.name)) {
      setCustomFontNotice({ text: "폰트 파일 형식이 아니에요. .ttf, .otf, .woff, .woff2 파일을 골라 주세요.", error: true });
      return;
    }
    if (file.size > MAX_CUSTOM_FONT_BYTES) {
      setCustomFontNotice({ text: `폰트 파일이 너무 커요. 30MB 이하의 폰트를 골라 주세요. (${formatBytes(file.size)})`, error: true });
      return;
    }
    if (file.size < 12) {
      setCustomFontNotice({ text: "파일이 비어 있어 폰트로 읽지 못했어요. 다른 폰트 파일을 골라 주세요.", error: true });
      return;
    }
    setIsFontBusy(true);
    setCustomFontNotice(null);
    try {
      const data = await file.arrayBuffer();
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      const family = customFontFamily(id);
      const face = new FontFace(family, data, fontFaceDescriptors(data));
      await face.load();
      document.fonts.add(face);
      customFontFacesRef.current.set(id, face);
      const label = file.name.replace(/\.[^.]+$/, "").trim() || file.name;
      setCustomFonts((fonts) => [...fonts, { id, family, label, fileName: file.name, size: file.size, data }]);
      setTitleFont(customFontKey(id));
      setSubtitleFont(customFontKey(id));
      setCustomFontNotice({ text: `‘${label}’ 폰트를 추가해 제목·설명에 바로 적용했어요.`, error: false });
    } catch {
      setCustomFontNotice({ text: "이 파일은 사용할 수 있는 폰트가 아니거나 파일이 손상됐어요. 다른 폰트 파일(.ttf, .otf, .woff, .woff2)을 골라 주세요.", error: true });
    } finally {
      setIsFontBusy(false);
    }
  }

  function removeCustomFont(id: string) {
    const face = customFontFacesRef.current.get(id);
    if (face) {
      try { document.fonts.delete(face); } catch { /* 이미 사라진 폰트면 그냥 넘어간다 */ }
      customFontFacesRef.current.delete(id);
    }
    const key = customFontKey(id);
    setCustomFonts((fonts) => fonts.filter((font) => font.id !== id));
    setTitleFont((current) => current === key ? DEFAULT_FONT_KEY : current);
    setSubtitleFont((current) => current === key ? DEFAULT_FONT_KEY : current);
    setExtraTexts((items) => items.map((item) => item.font === key ? { ...item, font: DEFAULT_FONT_KEY } : item));
    setCustomFontNotice(null);
  }

  useEffect(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => undefined);
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone;
    const hintTimer = window.setTimeout(() => setInstallHint(isIos && !standalone), 0);
    return () => {
      window.clearTimeout(hintTimer);
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
      if (renderTimerRef.current) window.clearTimeout(renderTimerRef.current);
      if (audioRef.current?.src) URL.revokeObjectURL(audioRef.current.src);
    };
  }, []);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        pauseRenderRef.current();
      } else if (renderActiveRef.current && !renderPausedRef.current && audioRef.current?.paused) {
        pauseRenderRef.current();
      }
    };
    const handlePageHide = () => pauseRenderRef.current();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, []);

  useEffect(() => {
    if (!isPreviewing && !isRendering) paintStill();
  }, [paintStill, isPreviewing, isRendering]);

  async function ensureAudioGraph() {
    const audio = audioRef.current;
    if (!audio) throw new Error("먼저 녹음파일을 선택해 주세요.");
    if (!audioContextRef.current) {
      const context = new AudioContext();
      const source = context.createMediaElementSource(audio);
      const monitor = context.createGain();
      const mediaDestination = context.createMediaStreamDestination();
      source.connect(monitor);
      monitor.connect(context.destination);
      source.connect(mediaDestination);
      audioContextRef.current = context;
      monitorGainRef.current = monitor;
      mediaDestinationRef.current = mediaDestination;
    }
    await audioContextRef.current.resume();
  }

  function stopAnimationLoop() {
    if (animationRef.current) cancelAnimationFrame(animationRef.current);
    if (renderTimerRef.current) window.clearTimeout(renderTimerRef.current);
    animationRef.current = null;
    renderTimerRef.current = null;
  }

  function animate(mode: "preview" | "render") {
    const targetFps = mode === "render" ? QUALITIES[quality].fps : 30;
    stopAnimationLoop();
    if (mode === "render") {
      const frameInterval = 1000 / targetFps;
      const renderLoop = () => {
        const audio = audioRef.current;
        if (!audio || renderPausedRef.current || !renderActiveRef.current) return;
        if (audio.ended) { finishPlaybackRef.current?.(); return; }
        if (audio.paused) return;
        const frameStarted = performance.now();
        const videoTrack = renderStreamRef.current?.getVideoTracks()[0];
        if (!videoTrack || videoTrack.readyState !== "live") {
          setMessage("영상 프레임 기록이 멈춰 만들기를 중단했어요. 앱을 완전히 종료한 뒤 다시 시도해 주세요.");
          stopEverything();
          return;
        }
        try {
          const angle = audio.currentTime * (33.333 / 60) * Math.PI * 2;
          paintStillRef.current(angle);
          captureFrameRef.current();
          const now = performance.now();
          if (now - lastProgressRef.current > 250) {
            lastProgressRef.current = now;
            setProgress(Math.min(1, audio.currentTime / Math.max(audio.duration, .01)));
          }
          const elapsed = performance.now() - frameStarted;
          renderTimerRef.current = window.setTimeout(renderLoop, Math.max(4, frameInterval - elapsed));
        } catch {
          setMessage("LP 회전 프레임을 계속 만들지 못해 중단했어요. 앱을 완전히 종료한 뒤 다시 시도해 주세요.");
          stopEverything();
        }
      };
      renderLoop();
      return;
    }

    let lastFrame = 0;
    const loop = (now: number) => {
      const audio = audioRef.current;
      if (!audio || audio.paused || audio.ended) return;
      if (!lastFrame || now - lastFrame >= 1000 / targetFps) {
        lastFrame = now;
        const seconds = audio.currentTime;
        const angle = seconds * (33.333 / 60) * Math.PI * 2;
        paintStillRef.current(angle);
      }
      animationRef.current = requestAnimationFrame(loop);
    };
    animationRef.current = requestAnimationFrame(loop);
  }

  async function onAudio(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    stopEverything();
    if (audioRef.current?.src) URL.revokeObjectURL(audioRef.current.src);
    const audio = audioRef.current ?? new Audio();
    audio.preload = "metadata";
    audio.src = URL.createObjectURL(file);
    audioRef.current = audio;
    setAudioFile(file);
    setTitle((current) => current || fileStem(file.name));
    setOutput((old) => {
      if (old) URL.revokeObjectURL(old.url);
      return null;
    });
    setMessage("");
    audio.addEventListener("loadedmetadata", () => setDuration(audio.duration), { once: true });
    audio.addEventListener("error", () => setMessage("이 녹음파일을 읽지 못했어요. m4a, mp3, wav 파일을 사용해 주세요."), { once: true });
    audio.load();
  }

  function onImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      imageRef.current = image;
      setImageFile(file);
      if (labelUsesBackground) {
        labelImageRef.current = image;
        setLabelImageFile(file);
      }
      paintStill();
      URL.revokeObjectURL(url);
    };
    image.onerror = () => {
      setMessage("이 이미지를 읽지 못했어요. JPG, PNG 파일을 사용해 주세요.");
      URL.revokeObjectURL(url);
    };
    image.src = url;
  }

  function onLabelImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      labelImageRef.current = image;
      setLabelImageFile(file);
      setLabelUsesBackground(false);
      paintStill();
      URL.revokeObjectURL(url);
    };
    image.onerror = () => {
      setMessage("LP 가운데 이미지를 읽지 못했어요. JPG, PNG 파일을 사용해 주세요.");
      URL.revokeObjectURL(url);
    };
    image.src = url;
  }

  function useBackgroundForLabel() {
    if (!imageRef.current || !imageFile) return;
    labelImageRef.current = imageRef.current;
    setLabelImageFile(imageFile);
    setLabelUsesBackground(true);
    paintStill();
  }

  async function saveCurrentProject() {
    if (!("indexedDB" in window)) {
      setProjectStatus("이 브라우저에서는 프로젝트 저장을 지원하지 않아요.");
      return;
    }
    try {
      setIsProjectBusy(true);
      setProjectStatus("녹음과 사진, 설정을 저장하는 중이에요.");
      const savedAt = Date.now();
      const record: SavedProject = {
        version: 1,
        savedAt,
        audio: storeFile(audioFile),
        background: storeFile(imageFile),
        label: labelUsesBackground ? null : storeFile(labelImageFile),
        labelUsesBackground,
        settings: {
          ratio, quality, title, subtitle, textPosition, titleAlign, subtitleAlign, textOffsetX, textOffsetY,
          titleSize, subtitleSize, textGapSize, titleOpacity, subtitleOpacity, titleColor, subtitleColor,
          titleFont, subtitleFont, titleWeight, subtitleWeight,
          imageZoom, imageOffsetX, imageOffsetY, labelZoom, labelOffsetX, labelOffsetY, lightDirection, rimMotion,
          filterColor, filterOpacity, grainEnabled, grainAmount, extraTexts, accent,
        },
      };
      let fontsSkipped = false;
      if (customFonts.length) {
        try {
          await saveProjectRecord({
            ...record,
            customFonts: customFonts.map((font) => ({ id: font.id, label: font.label, fileName: font.fileName, size: font.size, data: font.data })),
          });
        } catch (fontError) {
          // 내 폰트 데이터를 저장하지 못해도 나머지 프로젝트는 그대로 저장한다.
          try {
            await saveProjectRecord(record);
            fontsSkipped = true;
          } catch {
            throw fontError;
          }
        }
      } else {
        await saveProjectRecord(record);
      }
      if (navigator.storage?.persist) await navigator.storage.persist().catch(() => false);
      setProjectSavedAt(savedAt);
      setProjectStatus(fontsSkipped ? "현재 프로젝트를 저장했어요. 내 폰트는 함께 저장하지 못해 다시 추가해야 해요." : "현재 프로젝트를 이 기기에 저장했어요.");
    } catch (error) {
      const quotaError = error instanceof DOMException && error.name === "QuotaExceededError";
      setProjectStatus(quotaError ? "기기 저장 공간이 부족해요. 용량을 비운 뒤 다시 저장해 주세요." : `프로젝트 저장에 실패했어요. ${saveFailureHint(error)}`);
    } finally {
      setIsProjectBusy(false);
    }
  }

  async function requestRenderWakeLock() {
    if (!("wakeLock" in navigator) || document.hidden) return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    wakeLockRef.current = await (navigator as Navigator & {
      wakeLock: { request: (type: "screen") => Promise<RenderWakeLock> };
    }).wakeLock.request("screen").catch(() => null);
  }

  function releaseRenderWakeLock() {
    const wakeLock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (wakeLock) void wakeLock.release().catch(() => undefined);
  }

  function cleanupRenderStream() {
    const stream = renderStreamRef.current;
    if (stream) {
      stream.getVideoTracks().forEach((track) => track.stop());
      stream.getAudioTracks().forEach((track) => stream.removeTrack(track));
    }
    renderStreamRef.current = null;
    captureFrameRef.current = () => undefined;
  }

  function pauseRenderingForVisibility() {
    if (!renderActiveRef.current || renderPausedRef.current) return;
    const recorder = recorderRef.current;
    const audio = audioRef.current;
    renderPausedRef.current = true;
    audio?.pause();
    stopAnimationLoop();
    releaseRenderWakeLock();
    try {
      if (!recorder || recorder.state !== "recording") throw new Error("영상 기록을 일시정지하지 못했어요.");
      recorder.pause();
      setIsRenderPaused(true);
    } catch {
      renderPausedRef.current = false;
      setMessage("다른 앱으로 이동하는 동안 영상 기록을 안전하게 멈추지 못해 만들기를 중단했어요. 다시 만들어 주세요.");
      stopEverything();
    }
  }

  pauseRenderRef.current = pauseRenderingForVisibility;

  async function continueRendering() {
    const recorder = recorderRef.current;
    const audio = audioRef.current;
    if (!renderActiveRef.current || !renderPausedRef.current || !recorder || !audio) return;
    if (document.hidden) {
      setMessage("앱 화면으로 완전히 돌아온 뒤 다시 눌러 주세요.");
      return;
    }
    try {
      setMessage("");
      await ensureAudioGraph();
      if (recorder.state !== "paused") throw new Error("일시정지된 영상 기록을 찾지 못했어요.");
      recorder.resume();
      const playback = audio.play();
      await requestRenderWakeLock();
      if (document.hidden) throw new Error("앱 화면으로 돌아온 뒤 영상 만들기를 다시 시작해 주세요.");
      await playback;
      renderPausedRef.current = false;
      setIsRenderPaused(false);
      animate("render");
    } catch (error) {
      if (recorder.state === "recording") recorder.pause();
      audio.pause();
      renderPausedRef.current = true;
      setIsRenderPaused(true);
      setMessage(error instanceof Error ? error.message : "영상 만들기를 다시 시작하지 못했어요.");
    }
  }

  function stopEverything() {
    stopAnimationLoop();
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
    cleanupRenderStream();
    releaseRenderWakeLock();
    renderActiveRef.current = false;
    renderPausedRef.current = false;
    finishPlaybackRef.current?.();
    finishPlaybackRef.current = null;
    const cancelFinalize = finalizeCancelRef.current;
    finalizeCancelRef.current = null;
    cancelFinalize?.();
    setIsFinalizing(false);
    setIsPreviewing(false);
    setIsRendering(false);
    setIsRenderPaused(false);
  }

  function hidePreview() {
    if (isPreviewing && !isRendering) {
      audioRef.current?.pause();
      stopAnimationLoop();
      setIsPreviewing(false);
    }
    setIsPreviewHidden(true);
  }

  async function togglePreview() {
    try {
      await ensureAudioGraph();
      const audio = audioRef.current!;
      if (isPreviewing) {
        audio.pause();
        setIsPreviewing(false);
        stopAnimationLoop();
        return;
      }
      if (audio.ended) audio.currentTime = 0;
      if (monitorGainRef.current) monitorGainRef.current.gain.value = 1;
      await audio.play();
      setIsPreviewing(true);
      animate("preview");
      audio.addEventListener("ended", () => {
        setIsPreviewing(false);
        paintStill();
      }, { once: true });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "미리보기를 시작하지 못했어요.");
    }
  }

  function supportedMime() {
    const candidates = [
      "video/mp4",
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm",
    ];
    return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
  }

  async function renderVideo() {
    if (!audioFile || !imageFile || !canvasRef.current || !audioRef.current) {
      setMessage("녹음파일과 썸네일 이미지를 모두 선택해 주세요.");
      return;
    }
    if (!("MediaRecorder" in window) || !("captureStream" in canvasRef.current)) {
      setMessage("이 브라우저에서는 영상 만들기를 지원하지 않아요. 아이폰의 최신 Safari로 열어 주세요.");
      return;
    }
    if (document.hidden) {
      setMessage("앱 화면으로 완전히 돌아온 뒤 영상 만들기를 시작해 주세요.");
      return;
    }
    try {
      setMessage("");
      setProgress(0);
      setIsRenderPaused(false);
      renderPausedRef.current = false;
      setOutput((old) => {
        if (old) URL.revokeObjectURL(old.url);
        return null;
      });
      await ensureAudioGraph();
      if (monitorGainRef.current) monitorGainRef.current.gain.value = .0001;
      let canvasStream = canvasRef.current.captureStream(0);
      const manualTrack = canvasStream.getVideoTracks()[0] as ManualCanvasTrack | undefined;
      if (manualTrack && typeof manualTrack.requestFrame === "function") {
        captureFrameRef.current = () => manualTrack.requestFrame?.();
      } else {
        manualTrack?.stop();
        canvasStream = canvasRef.current.captureStream(QUALITIES[quality].fps);
        captureFrameRef.current = () => undefined;
      }
      const sourceAudioTrack = mediaDestinationRef.current?.stream.getAudioTracks()[0];
      if (!sourceAudioTrack || sourceAudioTrack.readyState !== "live") throw new Error("오디오 트랙을 준비하지 못했어요. 앱을 완전히 종료한 뒤 다시 열어 주세요.");
      sourceAudioTrack.enabled = true;
      const stream = new MediaStream();
      canvasStream.getVideoTracks().forEach((track) => stream.addTrack(track));
      stream.addTrack(sourceAudioTrack);
      if (stream.getAudioTracks().length !== 1 || stream.getVideoTracks().length !== 1) throw new Error("영상과 소리를 하나로 합치지 못했어요.");
      renderStreamRef.current = stream;
      const mimeType = supportedMime();
      const recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        videoBitsPerSecond: QUALITIES[quality].bitrate,
        audioBitsPerSecond: QUALITIES[quality].audioBitrate,
      });
      recorderRef.current = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };

      await requestRenderWakeLock();

      const completed = new Promise<void>((resolve, reject) => {
        recorder.onerror = () => reject(new Error("영상 기록 중 문제가 생겼어요."));
        recorder.onstop = () => resolve();
      });

      const audio = audioRef.current!;
      audio.pause();
      audio.currentTime = 0;
      paintStill(0);
      captureFrameRef.current();
      const recorderStarted = new Promise<void>((resolve) => {
        recorder.addEventListener("start", () => resolve(), { once: true });
        window.setTimeout(resolve, 300);
      });
      recorder.start(1000);
      await recorderStarted;
      if (document.hidden) throw new Error("앱 화면으로 돌아온 뒤 영상 만들기를 다시 시작해 주세요.");
      renderActiveRef.current = true;
      setIsRendering(true);
      lastProgressRef.current = 0;
      captureFrameRef.current();
      await audio.play();
      animate("render");

      let reachedEndByTime = false;
      await new Promise<void>((resolve) => {
        let settled = false;
        let nearEndSince = 0;
        let watchId = 0;
        const knownDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
        const cleanup = () => {
          if (watchId) window.clearInterval(watchId);
          audio.removeEventListener("ended", onEnded);
          if (finishPlaybackRef.current === finish) finishPlaybackRef.current = null;
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onEnded = () => finish();
        // ended 이벤트가 오지 않아도 재생이 끝자리에 도달한 상태가 잠시 유지되면 한 번만 안전하게 마무리한다.
        const checkEnd = () => {
          if (settled || !renderActiveRef.current) return;
          const current = audioRef.current;
          if (!current) return;
          // 사용자가 앱을 벗어나 일시정지한 동안에는 끝자리 체크를 쉬고, 그 밖에는 ended 이벤트·ended 플래그 없이도 시간으로 끝을 확인한다.
          if (renderPausedRef.current) { nearEndSince = 0; return; }
          const limit = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : knownDuration;
          const atEnd = current.ended || (limit > 0 && current.currentTime >= limit - 0.12);
          if (!atEnd) { nearEndSince = 0; return; }
          if (!nearEndSince) nearEndSince = performance.now();
          if (current.ended || performance.now() - nearEndSince >= RENDER_END_HOLD_MS) {
            if (!current.ended) {
              reachedEndByTime = true;
              current.pause();
            }
            finish();
          }
        };
        finishPlaybackRef.current = finish;
        audio.addEventListener("ended", onEnded, { once: true });
        watchId = window.setInterval(checkEnd, 120);
        checkEnd();
      });
      finishPlaybackRef.current = null;
      renderActiveRef.current = false;
      renderPausedRef.current = false;
      setIsRenderPaused(false);
      stopAnimationLoop();
      const cancelled = !audio.ended && !reachedEndByTime;

      // 녹화 종료·인코딩 마무리: onstop이 오지 않아도 무한히 기다리지 않도록 시간 제한을 두고, 중단 버튼은 즉시 듣는다.
      let settleFinalize: ((value: "stopped" | "timeout" | "cancelled" | "error") => void) | null = null;
      const finalizePromise = new Promise<"stopped" | "timeout" | "cancelled" | "error">((resolve) => {
        let done = false;
        let timeoutId = 0;
        const settle = (value: "stopped" | "timeout" | "cancelled" | "error") => {
          if (done) return;
          done = true;
          window.clearTimeout(timeoutId);
          settleFinalize = null;
          resolve(value);
        };
        settleFinalize = (value) => settle(value);
        timeoutId = window.setTimeout(() => settle("timeout"), ENCODE_FINALIZE_TIMEOUT_MS);
        completed.then(() => settle("stopped"), () => settle("error"));
      });
      finalizeCancelRef.current = () => settleFinalize?.("cancelled");
      if (!cancelled) {
        setIsFinalizing(true);
        await new Promise((resolve) => window.setTimeout(resolve, 160));
      }
      try {
        if (recorder.state === "recording") recorder.requestData();
      } catch {
        // 남은 버퍼를 미리 요청하지 못해도 stop은 그대로 진행한다.
      }
      if (recorder.state !== "inactive") recorder.stop();
      const finalizeState = await finalizePromise;
      finalizeCancelRef.current = null;
      setIsFinalizing(false);
      releaseRenderWakeLock();
      cleanupRenderStream();
      recorderRef.current = null;

      if (cancelled || finalizeState === "cancelled") {
        setProgress(0);
        setIsRendering(false);
        paintStill();
        if (finalizeState === "cancelled") setMessage("영상 만들기를 중단했어요.");
        return;
      }
      if (finalizeState === "timeout") {
        throw new Error("영상 파일 마무리(인코딩)가 30초 안에 끝나지 않아 기다림을 멈췄어요. ‘용량 절약’이나 ‘빠른 저용량’으로 다시 만들어 주세요.");
      }
      if (finalizeState === "error") {
        throw new Error("영상 기록 중 문제가 생겼어요.");
      }

      const finalType = (recorder.mimeType || mimeType || "video/mp4").split(";")[0].trim();
      const extension = finalType === "video/webm" ? "webm" : "mp4";
      const file = new File(chunks, `${fileStem(audioFile.name)}-LP.${extension}`, { type: finalType });
      if (file.size === 0) throw new Error("완성 영상에 기록된 데이터가 없어요. ‘용량 절약’으로 다시 만들어 주세요.");
      setSaveMessage("");
      setOutput({ url: URL.createObjectURL(file), file });
      setProgress(1);
      setIsRendering(false);
      paintStill();
      if (finalType.includes("webm")) setMessage("영상은 완성됐지만 이 기기에서는 WebM 형식으로 저장됐어요.");
    } catch (error) {
      renderActiveRef.current = false;
      renderPausedRef.current = false;
      finalizeCancelRef.current = null;
      setIsFinalizing(false);
      setIsRendering(false);
      setIsRenderPaused(false);
      stopAnimationLoop();
      if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
      recorderRef.current = null;
      cleanupRenderStream();
      releaseRenderWakeLock();
      setMessage(error instanceof Error ? error.message : "영상을 만들지 못했어요. 다시 시도해 주세요.");
    }
  }

  async function shareOutput() {
    if (!output || isSharing) return;
    const shareData = { files: [output.file] };
    try {
      if (!navigator.share || !navigator.canShare?.(shareData)) {
        setSaveMessage("이 환경에서는 영상 파일을 바로 공유할 수 없어요. 위에서 파일을 내려받아 주세요.");
        return;
      }

      setIsSharing(true);
      setSaveMessage("");
      await navigator.share(shareData);
    } catch {
      setSaveMessage("파일 공유를 완료하지 못했어요. 위에서 파일을 내려받은 뒤 파일 앱에서 공유할 수 있어요.");
    } finally {
      setIsSharing(false);
    }
  }

  const ready = Boolean(audioFile && imageFile && duration);

  const renderFontControls = (
    ariaPrefix: string,
    fontKey: string,
    weight: number,
    onFont: (key: string) => void,
    onWeight: (weight: number) => void,
    className = "",
  ) => (
    <div className={`font-controls ${className}`.trim()}>
      <label className="select-control">
        <span>폰트</span>
        <select aria-label={`${ariaPrefix} 폰트`} value={fontKey} onChange={(e) => onFont(e.target.value)}>
          {FONT_OPTIONS.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
          {customFonts.length > 0 && (
            <optgroup label="내 폰트">
              {customFonts.map((font) => <option key={font.id} value={customFontKey(font.id)}>{font.label}</option>)}
            </optgroup>
          )}
        </select>
      </label>
      <label className="select-control">
        <span>굵기</span>
        <select aria-label={`${ariaPrefix} 글자 굵기`} value={String(weight)} onChange={(e) => onWeight(Number(e.target.value))}>
          {WEIGHT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
    </div>
  );

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-mark" aria-hidden="true"><i /></div>
        <div>
          <p className="eyebrow">LOCAL VIDEO STUDIO</p>
          <h1>LP 영상 만들기</h1>
        </div>
        <span className="privacy-pill"><i /> 기기 안에서만 처리</span>
      </header>

      <section className="maker-grid">
        <div className="preview-column">
          <div id="design-preview" className={`canvas-shell ratio-${ratio}`} hidden={isPreviewHidden}>
            <canvas ref={canvasRef} aria-label="LP 영상 미리보기" />
            {!imageFile && (
              <div className="empty-preview">
                <div className="mini-record"><i /></div>
                <p>사진을 고르면<br />LP 라벨이 완성돼요</p>
              </div>
            )}
            <button
              type="button"
              className="preview-button"
              aria-controls="design-preview"
              aria-expanded="true"
              onClick={hidePreview}
              style={{ position: "absolute", top: 8, right: 8, width: "auto", margin: 0, padding: "0 12px", background: "var(--paper)" }}
            >
              미리보기 숨기기
            </button>
          </div>
          {isPreviewHidden ? (
            <button
              type="button"
              className="preview-button"
              aria-controls="design-preview"
              aria-expanded="false"
              onClick={() => setIsPreviewHidden(false)}
            >
              미리보기 다시 보기
            </button>
          ) : (
            <button className="preview-button" onClick={togglePreview} disabled={!audioFile || isRendering}>
              <span aria-hidden="true">{isPreviewing ? "Ⅱ" : "▶"}</span>
              {isPreviewing ? "미리보기 멈춤" : "소리와 함께 미리보기"}
            </button>
          )}
          {installHint && (
            <p className="install-tip"><span aria-hidden="true">↥</span> Safari의 공유 버튼 → <b>홈 화면에 추가</b>를 누르면 앱처럼 쓸 수 있어요.</p>
          )}
        </div>

        <div className="controls-column">
          <section className="project-save-card" aria-live="polite">
            <div className="project-save-copy">
              <span aria-hidden="true">●</span>
              <div>
                <b>현재 프로젝트</b>
                <p>{projectStatus}</p>
                {projectSavedAt && <small>{new Date(projectSavedAt).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} 저장</small>}
              </div>
            </div>
            <button onClick={saveCurrentProject} disabled={isProjectBusy}>{isProjectBusy ? "저장 중…" : "현재 프로젝트 저장"}</button>
          </section>
          <section className="control-card">
            <div className="step-title"><span>1</span><div><h2>파일 고르기</h2><p>녹음과 배경 사진을 고르고, LP 가운데 사진은 선택할 수 있어요.</p></div></div>
            <div className="upload-grid three-files">
              <label className={`upload-box ${audioFile ? "selected" : ""}`}>
                <input type="file" accept="audio/*,.m4a,.mp3,.wav,.aac" onChange={onAudio} />
                <span className="upload-icon">♪</span>
                <b>{audioFile ? audioFile.name : "녹음파일"}</b>
                <small>{audioFile ? `${formatTime(duration)} · ${formatBytes(audioFile.size)}` : "m4a, mp3, wav"}</small>
              </label>
              <label className={`upload-box ${imageFile ? "selected" : ""}`}>
                <input type="file" accept="image/*,.heic,.heif" onChange={onImage} />
                <span className="upload-icon">▣</span>
                <b>{imageFile ? imageFile.name : "배경 이미지"}</b>
                <small>{imageFile ? formatBytes(imageFile.size) : "jpg, png, heic"}</small>
              </label>
              <label className={`upload-box ${labelImageFile ? "selected" : ""}`}>
                <input type="file" accept="image/*,.heic,.heif" onChange={onLabelImage} />
                <span className="upload-icon">●</span>
                <b>{labelImageFile ? labelImageFile.name : "LP 가운데 이미지"}</b>
                <small>{labelImageFile ? (labelUsesBackground ? "배경 사진과 동일 · 눌러서 변경" : `${formatBytes(labelImageFile.size)} · 별도 사진`) : "배경 사진 선택 시 자동 적용"}</small>
              </label>
            </div>
            {labelImageFile && (
              <div className="label-image-status">
                <span>{labelUsesBackground ? "LP 가운데에도 배경 사진을 사용 중이에요." : "LP 가운데에 다른 사진을 사용 중이에요."}</span>
                {!labelUsesBackground && <button onClick={useBackgroundForLabel}>배경 사진으로 되돌리기</button>}
              </div>
            )}
          </section>

          <section className="control-card">
            <div className="step-title"><span>2</span><div><h2>화면 꾸미기</h2><p>원하는 비율과 글자를 정해 주세요.</p></div></div>
            <div className="field-label"><span>영상 비율</span></div>
            <div className="segmented ratio-grid">
              {(Object.keys(RATIOS) as RatioKey[]).map((key) => (
                <button key={key} className={ratio === key ? "active" : ""} onClick={() => setRatio(key)}>{RATIOS[key].label}</button>
              ))}
            </div>
            <div className="text-fields">
              <label><span>제목 <small>선택 · 줄바꿈 가능</small></span><textarea rows={2} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={68} placeholder="예: 시편 23편" /></label>
              <label><span>작은 설명 <small>선택 · 줄바꿈 가능</small></span><textarea rows={2} value={subtitle} onChange={(e) => setSubtitle(e.target.value)} maxLength={100} placeholder="예: 임마누엘성가대 리허설" /></label>
            </div>
            <div className="text-position-field">
              <div className="field-label"><span>텍스트 위치</span></div>
              <div className="segmented text-position">
                <button className={textPosition === "below" ? "active" : ""} onClick={() => setTextPosition("below")}>LP 바로 아래</button>
                <button className={textPosition === "bottom" ? "active" : ""} onClick={() => setTextPosition("bottom")}>화면 하단</button>
              </div>
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>텍스트 정렬·위치</h3><p>정렬을 누르면 기준 위치도 정확히 초기화돼요.</p></div><button className="reset-button" onClick={() => { setTitleAlign("center"); setSubtitleAlign("center"); setTextOffsetX(0); setTextOffsetY(0); }}>초기화</button></div>
              <div className="align-row">
                <span>제목 정렬</span>
                <div className="segmented align-options">
                  {([['left', '왼쪽'], ['center', '가운데'], ['right', '오른쪽']] as const).map(([key, label]) => (
                    <button key={key} className={titleAlign === key ? "active" : ""} onClick={() => { setTitleAlign(key); setTextOffsetX(0); }}>{label}</button>
                  ))}
                </div>
              </div>
              <div className="align-row">
                <span>설명 정렬</span>
                <div className="segmented align-options">
                  {([['left', '왼쪽'], ['center', '가운데'], ['right', '오른쪽']] as const).map(([key, label]) => (
                    <button key={key} className={subtitleAlign === key ? "active" : ""} onClick={() => { setSubtitleAlign(key); setTextOffsetX(0); }}>{label}</button>
                  ))}
                </div>
              </div>
              <div className="slider-grid">
                <label className="range-control"><span><b>가로 위치</b><small>{textOffsetX > 0 ? `+${textOffsetX}` : textOffsetX}</small></span><input aria-label="텍스트 가로 위치" type="range" min="-100" max="100" value={textOffsetX} onChange={(e) => setTextOffsetX(Number(e.target.value))} /></label>
                <label className="range-control"><span><b>세로 위치</b><small>{textOffsetY > 0 ? `+${textOffsetY}` : textOffsetY}</small></span><input aria-label="텍스트 세로 위치" type="range" min="-100" max="100" value={textOffsetY} onChange={(e) => setTextOffsetY(Number(e.target.value))} /></label>
              </div>
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>기본 텍스트 스타일</h3><p>제목·설명의 폰트·굵기·스타일과 두 줄 사이 간격을 조절해요.</p></div><button className="reset-button" onClick={() => { setTitleSize(5.2); setSubtitleSize(2.5); setTextGapSize(2.2); setTitleOpacity(100); setSubtitleOpacity(72); setTitleColor("#fffdf5"); setSubtitleColor("#fffdf5"); setTitleFont(DEFAULT_FONT_KEY); setSubtitleFont(DEFAULT_FONT_KEY); setTitleWeight(DEFAULT_TITLE_WEIGHT); setSubtitleWeight(DEFAULT_SUBTITLE_WEIGHT); }}>초기화</button></div>
              <div className="base-text-style-card">
                <div className="style-card-head"><b>제목</b><label className="color-control"><span>색상</span><input aria-label="제목 색상" type="color" value={titleColor} onChange={(e) => setTitleColor(e.target.value)} /></label></div>
                {renderFontControls("제목", titleFont, titleWeight, setTitleFont, (weight) => setTitleWeight(normalizeWeight(weight, DEFAULT_TITLE_WEIGHT)))}
                <div className="slider-grid style-sliders">
                  <label className="range-control"><span><b>글자 크기</b><small>{titleSize.toFixed(1)}%</small></span><input aria-label="제목 글자 크기" type="range" min="2.5" max="10" step="0.1" value={titleSize} onChange={(e) => setTitleSize(Number(e.target.value))} /></label>
                  <label className="range-control"><span><b>투명도</b><small>{titleOpacity}%</small></span><input aria-label="제목 투명도" type="range" min="0" max="100" value={titleOpacity} onChange={(e) => setTitleOpacity(Number(e.target.value))} /></label>
                </div>
              </div>
              <div className="base-text-style-card">
                <div className="style-card-head"><b>설명</b><label className="color-control"><span>색상</span><input aria-label="설명 색상" type="color" value={subtitleColor} onChange={(e) => setSubtitleColor(e.target.value)} /></label></div>
                {renderFontControls("설명", subtitleFont, subtitleWeight, setSubtitleFont, (weight) => setSubtitleWeight(normalizeWeight(weight, DEFAULT_SUBTITLE_WEIGHT)))}
                <div className="slider-grid style-sliders">
                  <label className="range-control"><span><b>글자 크기</b><small>{subtitleSize.toFixed(1)}%</small></span><input aria-label="설명 글자 크기" type="range" min="1.3" max="7" step="0.1" value={subtitleSize} onChange={(e) => setSubtitleSize(Number(e.target.value))} /></label>
                  <label className="range-control"><span><b>투명도</b><small>{subtitleOpacity}%</small></span><input aria-label="설명 투명도" type="range" min="0" max="100" value={subtitleOpacity} onChange={(e) => setSubtitleOpacity(Number(e.target.value))} /></label>
                </div>
              </div>
              <label className="range-control text-gap-control"><span><b>제목과 설명 사이 간격</b><small>{textGapSize.toFixed(1)}%</small></span><input aria-label="제목과 설명 사이 간격" type="range" min="0" max="12" step="0.2" value={textGapSize} onChange={(e) => setTextGapSize(Number(e.target.value))} /></label>
              <div className="custom-font-box">
                <div className="custom-font-copy"><b>내 폰트</b><p>.ttf · .otf · .woff · .woff2 폰트를 이 기기에만 등록해요.</p></div>
                <label className={`custom-font-add ${isFontBusy ? "busy" : ""}`}>
                  <input type="file" accept=".ttf,.otf,.woff,.woff2,font/ttf,font/otf,font/woff,font/woff2" onChange={onCustomFont} disabled={isFontBusy} />
                  {isFontBusy ? "읽는 중…" : "＋ 내 폰트 추가"}
                </label>
              </div>
              {customFonts.length > 0 && (
                <ul className="custom-font-list">
                  {customFonts.map((font) => (
                    <li key={font.id}>
                      <span style={{ fontFamily: `"${font.family}"` }}>{font.label}</span>
                      <small>{formatBytes(font.size)}</small>
                      <button type="button" aria-label={`${font.label} 폰트 삭제`} onClick={() => removeCustomFont(font.id)}>삭제</button>
                    </li>
                  ))}
                </ul>
              )}
              {customFontNotice && <p className={`custom-font-message ${customFontNotice.error ? "error" : ""}`} role="status">{customFontNotice.text}</p>}
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>추가 텍스트</h3><p>최대 6개까지 각각 자유롭게 배치할 수 있어요.</p></div><button className="add-text-button" onClick={addExtraText} disabled={extraTexts.length >= 6}>＋ 추가</button></div>
              {!extraTexts.length && <p className="empty-editor-note">추가 버튼을 누르면 새 텍스트 조절 항목이 생겨요.</p>}
              <div className="extra-text-list">
                {extraTexts.map((item, index) => (
                  <div className="extra-text-card" key={item.id}>
                    <div className="extra-text-head"><b>텍스트 {index + 1}</b><button aria-label={`텍스트 ${index + 1} 삭제`} onClick={() => setExtraTexts((items) => items.filter((candidate) => candidate.id !== item.id))}>삭제</button></div>
                    <input className="extra-text-input" aria-label={`추가 텍스트 ${index + 1} 내용`} value={item.text} maxLength={80} onChange={(e) => updateExtraText(item.id, { text: e.target.value })} />
                    <label className="color-control extra-text-color"><span>글자 색상</span><input aria-label={`추가 텍스트 ${index + 1} 색상`} type="color" value={item.color} onChange={(e) => updateExtraText(item.id, { color: e.target.value })} /></label>
                    {renderFontControls(`추가 텍스트 ${index + 1}`, item.font ?? DEFAULT_FONT_KEY, item.weight ?? DEFAULT_EXTRA_WEIGHT, (font) => updateExtraText(item.id, { font }), (weight) => updateExtraText(item.id, { weight: normalizeWeight(weight, DEFAULT_EXTRA_WEIGHT) }), "extra-text-fonts")}
                    <div className="align-row compact">
                      <span>정렬</span>
                      <div className="segmented align-options">
                        {([['left', '왼쪽'], ['center', '가운데'], ['right', '오른쪽']] as const).map(([key, label]) => (
                          <button key={key} className={item.align === key ? "active" : ""} onClick={() => updateExtraText(item.id, { align: key })}>{label}</button>
                        ))}
                      </div>
                    </div>
                    <div className="slider-grid extra-text-sliders">
                      <label className="range-control full"><span><b>글자 크기</b><small>{item.size.toFixed(1)}%</small></span><input aria-label={`추가 텍스트 ${index + 1} 글자 크기`} type="range" min="1.8" max="8" step="0.2" value={item.size} onChange={(e) => updateExtraText(item.id, { size: Number(e.target.value) })} /></label>
                      <label className="range-control"><span><b>가로 위치</b><small>{item.x}%</small></span><input aria-label={`추가 텍스트 ${index + 1} 가로 위치`} type="range" min="4" max="96" value={item.x} onChange={(e) => updateExtraText(item.id, { x: Number(e.target.value) })} /></label>
                      <label className="range-control"><span><b>세로 위치</b><small>{item.y}%</small></span><input aria-label={`추가 텍스트 ${index + 1} 세로 위치`} type="range" min="4" max="96" value={item.y} onChange={(e) => updateExtraText(item.id, { y: Number(e.target.value) })} /></label>
                      <label className="range-control full"><span><b>투명도</b><small>{item.opacity}%</small></span><input aria-label={`추가 텍스트 ${index + 1} 투명도`} type="range" min="0" max="100" value={item.opacity} onInput={(e) => updateExtraText(item.id, { opacity: Number(e.currentTarget.value) })} onChange={(e) => updateExtraText(item.id, { opacity: Number(e.target.value) })} /></label>
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>배경 사진 위치·확대</h3><p>화면을 채우는 배경 사진에 적용돼요.</p></div><button className="reset-button" onClick={() => { setImageZoom(100); setImageOffsetX(0); setImageOffsetY(0); }}>초기화</button></div>
              <div className="slider-grid">
                <label className="range-control full"><span><b>확대</b><small>{imageZoom}%</small></span><input aria-label="사진 확대" type="range" min="100" max="240" value={imageZoom} onChange={(e) => setImageZoom(Number(e.target.value))} /></label>
                <label className="range-control"><span><b>가로 이동</b><small>{imageOffsetX > 0 ? `+${imageOffsetX}` : imageOffsetX}</small></span><input aria-label="사진 가로 이동" type="range" min="-100" max="100" value={imageOffsetX} onChange={(e) => setImageOffsetX(Number(e.target.value))} /></label>
                <label className="range-control"><span><b>세로 이동</b><small>{imageOffsetY > 0 ? `+${imageOffsetY}` : imageOffsetY}</small></span><input aria-label="사진 세로 이동" type="range" min="-100" max="100" value={imageOffsetY} onChange={(e) => setImageOffsetY(Number(e.target.value))} /></label>
              </div>
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>LP 가운데 사진 위치·확대</h3><p>LP 라벨 안의 둥근 사진에만 적용돼요.</p></div><button className="reset-button" onClick={() => { setLabelZoom(100); setLabelOffsetX(0); setLabelOffsetY(0); }}>초기화</button></div>
              <div className="slider-grid">
                <label className="range-control full"><span><b>확대</b><small>{labelZoom}%</small></span><input aria-label="LP 가운데 사진 확대" type="range" min="100" max="240" value={labelZoom} onChange={(e) => setLabelZoom(Number(e.target.value))} /></label>
                <label className="range-control"><span><b>가로 이동</b><small>{labelOffsetX > 0 ? `+${labelOffsetX}` : labelOffsetX}</small></span><input aria-label="LP 가운데 사진 가로 이동" type="range" min="-100" max="100" value={labelOffsetX} onChange={(e) => setLabelOffsetX(Number(e.target.value))} /></label>
                <label className="range-control"><span><b>세로 이동</b><small>{labelOffsetY > 0 ? `+${labelOffsetY}` : labelOffsetY}</small></span><input aria-label="LP 가운데 사진 세로 이동" type="range" min="-100" max="100" value={labelOffsetY} onChange={(e) => setLabelOffsetY(Number(e.target.value))} /></label>
              </div>
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>LP 회전 조명</h3><p>빛 방향과 외곽 그림자 변화를 보면서 조절해요.</p></div><button className="reset-button" onClick={() => { setLightDirection(-45); setRimMotion(72); }}>초기화</button></div>
              <div className="slider-grid">
                <label className="range-control full"><span><b>빛 방향</b><small>{lightDirectionLabel(lightDirection)} · {lightDirection}°</small></span><input aria-label="LP 빛 방향" type="range" min="-180" max="180" step="5" value={lightDirection} onInput={(e) => setLightDirection(Number(e.currentTarget.value))} onChange={(e) => setLightDirection(Number(e.target.value))} /></label>
                <label className="range-control full"><span><b>외곽 그림자 변화</b><small>{rimMotion}%</small></span><input aria-label="LP 외곽 그림자 변화" type="range" min="0" max="100" value={rimMotion} onInput={(e) => setRimMotion(Number(e.currentTarget.value))} onChange={(e) => setRimMotion(Number(e.target.value))} /></label>
              </div>
            </div>
            <div className="editor-section">
              <div className="editor-heading"><div><h3>배경 필터·필름 그레인</h3><p>LP판과 글자는 선명하게 유지돼요.</p></div></div>
              <div className="filter-row">
                <label className="color-control"><span>필터 색상</span><input aria-label="배경 필터 색상" type="color" value={filterColor} onChange={(e) => setFilterColor(e.target.value)} /></label>
                <div className="filter-swatches" aria-label="추천 필터 색상">
                  {["#111827", "#24160f", "#17312b", "#321c35"].map((color) => (
                    <button key={color} aria-label={`${color} 필터`} className={filterColor === color ? "active" : ""} style={{ background: color }} onClick={() => setFilterColor(color)} />
                  ))}
                </div>
              </div>
              <label className="range-control full"><span><b>필터 농도</b><small>{filterOpacity}%</small></span><input aria-label="배경 필터 농도" type="range" min="0" max="75" value={filterOpacity} onChange={(e) => setFilterOpacity(Number(e.target.value))} /></label>
              <div className="grain-row">
                <span>필름 그레인</span>
                <div className="segmented grain-toggle">
                  <button className={!grainEnabled ? "active" : ""} onClick={() => setGrainEnabled(false)}>끄기</button>
                  <button className={grainEnabled ? "active" : ""} onClick={() => setGrainEnabled(true)}>켜기</button>
                </div>
              </div>
              <label className={`range-control full ${grainEnabled ? "" : "disabled"}`}><span><b>그레인 강도</b><small>{grainAmount}%</small></span><input aria-label="필름 그레인 강도" type="range" min="5" max="100" value={grainAmount} disabled={!grainEnabled} onChange={(e) => setGrainAmount(Number(e.target.value))} /></label>
            </div>
            <div className="accent-row">
              <span>포인트 색상</span>
              {["#e2ff62", "#ff8064", "#86d8ff", "#cab2ff"].map((color) => (
                <button key={color} aria-label={`${color} 색상`} className={accent === color ? "active" : ""} style={{ background: color }} onClick={() => setAccent(color)} />
              ))}
            </div>
          </section>

          <section className="control-card">
            <div className="step-title"><span>3</span><div><h2>영상 만들기</h2><p>녹음 길이만큼 실시간으로 만들어져요.</p></div></div>
            <div className="segmented quality">
              {(Object.keys(QUALITIES) as QualityKey[]).map((key) => (
                <button key={key} className={quality === key ? "active" : ""} onClick={() => setQuality(key)} disabled={isRendering}>
                  <b>{QUALITIES[key].label}</b><small>{QUALITIES[key].hint}</small>
                </button>
              ))}
            </div>
            <div className="render-summary">
              <span>{dims.width} × {dims.height}px</span>
              <span>예상 용량 {estimatedBytes ? `약 ${formatBytes(estimatedBytes)}` : "—"}</span>
            </div>
            {quality === "fast" && <p className="quality-note">15fps로 기기 부담과 용량을 줄여요. 완성 시간은 녹음 길이와 같아요.</p>}
            {quality === "full" && <p className="quality-note">30fps · 영상 9Mbps 목표. 실제 파일 크기는 기기와 영상에 따라 달라요.</p>}
            {isRendering && (
              <div className="progress-wrap" aria-live="polite">
                <div><span>{isRenderPaused ? "영상 만들기 안전 일시정지" : isFinalizing ? "영상 파일 마무리 중" : "LP가 녹음 끝까지 돌아가는 중"}</span><b>{Math.round(progress * 100)}%</b></div>
                <progress value={progress} max={1} />
                <small>{isRenderPaused ? "다른 앱으로 이동해 영상과 소리를 함께 멈췄어요." : isFinalizing ? "녹화를 마치고 파일을 정리하고 있어요. ‘영상 만들기 중단’으로 언제든 멈출 수 있어요." : "다른 앱으로 이동하면 자동으로 일시정지돼요."} · {formatTime(progress * duration)} / {formatTime(duration)}</small>
              </div>
            )}
            {isRenderPaused && (
              <div className="render-paused-card" role="alert">
                <div><b>영상은 손상되지 않았어요</b><p>이 화면을 유지한 채 아래 버튼을 눌러 이어서 만들어 주세요.</p></div>
                <button onClick={continueRendering}>영상 만들기 계속</button>
              </div>
            )}
            {message && <p className="message" role="status">{message}</p>}
            <button className="make-button" onClick={isRendering ? stopEverything : renderVideo} disabled={!ready && !isRendering}>
              {isRendering ? "영상 만들기 중단" : "LP 영상 만들기"}
              {!isRendering && <span aria-hidden="true">→</span>}
            </button>
          </section>

          {output && (
            <section className="output-card">
              <div className="output-heading"><span>✓</span><div><h2>영상이 완성됐어요</h2><p>{output.file.name} · {formatBytes(output.file.size)}</p></div></div>
              <video src={output.url} controls playsInline preload="metadata" />
              <a
                className="share-button"
                href={output.url}
                download={output.file.name}
                onClick={() => setSaveMessage("다운로드 확인창이 뜨면 ‘다운로드’를 누르고, 파일 앱에서 받은 영상을 확인해 주세요.")}
                style={{ textDecoration: "none" }}
              >
                영상 파일 다운로드
              </a>
              <button className="make-button" onClick={shareOutput} disabled={isSharing}>
                {isSharing ? "공유 준비 중…" : "공유창 열기"}
              </button>
              <p role="status">{saveMessage || "아이폰에서 내려받은 영상은 파일 앱의 다운로드 폴더에서 확인할 수 있어요."}</p>
            </section>
          )}
        </div>
      </section>

      <footer><span>LP VIDEO MAKER</span><p>파일은 업로드되지 않으며, 페이지를 닫으면 선택한 원본과 완성 영상이 지워집니다.</p></footer>
    </main>
  );
}
