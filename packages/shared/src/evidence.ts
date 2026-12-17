import { z } from 'zod';
import { idSchema } from './identity';

/**
 * Evidence: photos and videos of a job, what an image model observed in them, and what a person
 * confirmed.
 *
 * A file is trusted for nothing it says about itself. Its type is read from its first bytes and
 * must agree with the declared type. What a model reports is an observation with a stated
 * uncertainty, never a diagnosis, and it stays "not reviewed" until a person has looked.
 */

// ---- Files ----

export const EVIDENCE_TYPES = {
  'image/jpeg': { kind: 'image', extension: 'jpg' },
  'image/png': { kind: 'image', extension: 'png' },
  'image/webp': { kind: 'image', extension: 'webp' },
  'video/mp4': { kind: 'video', extension: 'mp4' },
  'video/quicktime': { kind: 'video', extension: 'mov' },
} as const;
export type EvidenceContentType = keyof typeof EVIDENCE_TYPES;
export const EVIDENCE_CONTENT_TYPES = Object.keys(EVIDENCE_TYPES) as EvidenceContentType[];
export const EVIDENCE_KINDS = ['image', 'video'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
/** A photo whose shorter side is below this is too small to make anything out. */
export const MIN_IMAGE_SIDE = 480;
/** Files one lead can hold. */
export const MAX_EVIDENCE_PER_LEAD = 60;

const ascii = (bytes: Uint8Array, start: number, text: string): boolean => {
  if (bytes.length < start + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[start + index] !== text.charCodeAt(index)) return false;
  }
  return true;
};
const startsWith = (bytes: Uint8Array, signature: readonly number[]): boolean =>
  bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value);

/** The type a file really is, from its first bytes. Null for anything not accepted. */
export function sniffContentType(bytes: Uint8Array): EvidenceContentType | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'image/webp';
  if (ascii(bytes, 4, 'ftyp')) {
    // An ISO media file names its brand next. QuickTime says "qt  "; the MP4 family says the rest.
    if (ascii(bytes, 8, 'qt  ')) return 'video/quicktime';
    const brands = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'MSNV'];
    if (brands.some((brand) => ascii(bytes, 8, brand))) return 'video/mp4';
  }
  return null;
}

const u16be = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
const u32be = (bytes: Uint8Array, at: number) => u16be(bytes, at) * 65_536 + u16be(bytes, at + 2);
const u16le = (bytes: Uint8Array, at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
const u24le = (bytes: Uint8Array, at: number) => u16le(bytes, at) | ((bytes[at + 2] ?? 0) << 16);

export interface ImageSize {
  width: number;
  height: number;
}

function jpegSize(bytes: Uint8Array): ImageSize | null {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1] ?? 0;
    // Start-of-frame markers carry the size. C4, C8 and CC are tables, not frames.
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (frame) return { height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2;
      continue;
    }
    const length = u16be(bytes, at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 30) return null;
  if (ascii(bytes, 12, 'VP8X')) {
    return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  }
  if (ascii(bytes, 12, 'VP8 ')) {
    return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  }
  if (ascii(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
    const b1 = bytes[21] ?? 0;
    const b2 = bytes[22] ?? 0;
    const b3 = bytes[23] ?? 0;
    const b4 = bytes[24] ?? 0;
    return {
      width: 1 + (((b2 & 0x3f) << 8) | b1),
      height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)),
    };
  }
  return null;
}

/** Width and height of an accepted image, read from its header. Null when it cannot be read. */
export function imageSize(bytes: Uint8Array, type: EvidenceContentType): ImageSize | null {
  let size: ImageSize | null = null;
  if (type === 'image/png') {
    size =
      bytes.length >= 24 && ascii(bytes, 12, 'IHDR')
        ? { width: u32be(bytes, 16), height: u32be(bytes, 20) }
        : null;
  } else if (type === 'image/jpeg') size = jpegSize(bytes);
  else if (type === 'image/webp') size = webpSize(bytes);
  return size && size.width > 0 && size.height > 0 ? size : null;
}

export const UPLOAD_REFUSALS = [
  'empty',
  'type_not_allowed',
  'type_mismatch',
  'too_large',
  'unreadable',
] as const;
export type UploadRefusal = (typeof UPLOAD_REFUSALS)[number];
export const UPLOAD_REFUSAL_MESSAGES: Record<UploadRefusal, string> = {
  empty: 'The file is empty.',
  type_not_allowed: 'Only JPEG, PNG and WebP photos and MP4 or MOV videos are accepted.',
  type_mismatch: 'The file is not the kind of file its name says it is.',
  too_large: 'The file is too large. Photos can be up to 10 MB and videos up to 50 MB.',
  unreadable: 'The photo could not be read. Please take it again.',
};

export type UploadCheck =
  | { ok: false; refusal: UploadRefusal }
  | {
      ok: true;
      contentType: EvidenceContentType;
      kind: EvidenceKind;
      size: ImageSize | null;
      /** True for a photo too small to be useful. It is kept, and another is asked for. */
      lowResolution: boolean;
    };

/**
 * Decides whether an uploaded file is accepted. The declared type must be on the list and must be
 * what the bytes are; the size limit depends on the kind; an image must have a readable size.
 */
export function checkUpload(bytes: Uint8Array, declaredType: string): UploadCheck {
  if (bytes.length === 0) return { ok: false, refusal: 'empty' };
  const declared = declaredType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!(declared in EVIDENCE_TYPES)) return { ok: false, refusal: 'type_not_allowed' };
  const actual = sniffContentType(bytes);
  if (actual === null || actual !== declared) return { ok: false, refusal: 'type_mismatch' };
  const { kind } = EVIDENCE_TYPES[actual];
  if (bytes.length > (kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) {
    return { ok: false, refusal: 'too_large' };
  }
  if (kind === 'video') {
    return { ok: true, contentType: actual, kind, size: null, lowResolution: false };
  }
  const size = imageSize(bytes, actual);
  if (!size) return { ok: false, refusal: 'unreadable' };
  return {
    ok: true,
    contentType: actual,
    kind,
    size,
    lowResolution: Math.min(size.width, size.height) < MIN_IMAGE_SIDE,
  };
}

// ---- What a model may report ----

export const IMAGE_QUALITIES = [
  'good',
  'blurry',
  'too_dark',
  'too_far',
  'obstructed',
  'not_relevant',
] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];
export const IMAGE_QUALITY_LABELS: Record<ImageQuality, string> = {
  good: 'Clear',
  blurry: 'Blurry',
  too_dark: 'Too dark',
  too_far: 'Taken from too far away',
  obstructed: 'Something is in the way',
  not_relevant: 'Does not show the job',
};

export const OBSERVATION_KINDS = ['visible_condition', 'equipment', 'setting'] as const;
export const OBSERVATION_KIND_LABELS: Record<(typeof OBSERVATION_KINDS)[number], string> = {
  visible_condition: 'Possible visible condition',
  equipment: 'Equipment',
  setting: 'Surroundings',
};
/** There is no "certain": a photo shows what something looks like, not what is wrong with it. */
export const CERTAINTIES = ['possible', 'likely'] as const;

const observationSchema = z.strictObject({
  kind: z.enum(OBSERVATION_KINDS),
  text: z.string().trim().min(3).max(200),
  certainty: z.enum(CERTAINTIES),
});
export type Observation = z.infer<typeof observationSchema>;

/**
 * The only shape an image reading may have. It is strict: a field that is not listed here, such
 * as a diagnosis, a cause, a repair or a price, makes the whole reading invalid.
 */
export const imageAnalysisSchema = z.strictObject({
  quality: z.enum(IMAGE_QUALITIES),
  observations: z.array(observationSchema).max(8),
  /** Only what can be read off the equipment itself, such as a label. */
  equipment: z
    .strictObject({
      type: z.string().trim().min(2).max(80),
      brand: z.string().trim().max(60).nullable(),
      model: z.string().trim().max(60).nullable(),
    })
    .nullable(),
  summary: z.string().trim().max(400),
});
export type ImageAnalysis = z.infer<typeof imageAnalysisSchema>;

const PRICE_OR_VERDICT =
  /[$£€₹]\s?\d|\b\d+\s?(?:dollars|pounds|euros)\b|\b(?:diagnos\w*|will cost|must be replaced|needs? (?:to be )?replac\w+|caused by|guarantee\w*)\b/i;

/**
 * True when a reading says something only a person on site may say: a price, a diagnosis, a
 * cause, or that something must be replaced. Such a reading is discarded.
 */
export function oversteps(analysis: ImageAnalysis): boolean {
  const texts = [
    analysis.summary,
    ...analysis.observations.map((item) => item.text),
    analysis.equipment?.type ?? '',
  ];
  return texts.some((text) => PRICE_OR_VERDICT.test(text));
}

// ---- Over the API ----

export const EVIDENCE_SOURCES = ['staff', 'customer_link'] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];
export const ANALYSIS_STATUSES = [
  'pending',
  'done',
  'failed',
  'unavailable',
  'not_applicable',
] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];
export const ANALYSIS_STATUS_LABELS: Record<AnalysisStatus, string> = {
  pending: 'Being looked at',
  done: 'Observations ready',
  failed: 'Could not be read automatically',
  unavailable: 'No automatic reading on this server',
  not_applicable: 'Not read automatically',
};
export const REVIEW_STATUSES = ['not_reviewed', 'reviewed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

const storedAnalysisSchema = z.object({
  quality: z.enum(IMAGE_QUALITIES),
  observations: z.array(
    z.object({
      kind: z.enum(OBSERVATION_KINDS),
      text: z.string(),
      certainty: z.enum(CERTAINTIES),
    }),
  ),
  equipment: z
    .object({ type: z.string(), brand: z.string().nullable(), model: z.string().nullable() })
    .nullable(),
  summary: z.string(),
});

export const evidenceItemSchema = z.object({
  id: idSchema,
  leadId: idSchema,
  kind: z.enum(EVIDENCE_KINDS),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  originalName: z.string().nullable(),
  source: z.enum(EVIDENCE_SOURCES),
  /** True when another photo should be asked for: too small, or the reading found it unusable. */
  needsRetake: z.boolean(),
  analysisStatus: z.enum(ANALYSIS_STATUSES),
  /** What the model reported. Unconfirmed until `reviewStatus` is `reviewed`. */
  analysis: storedAnalysisSchema.nullable(),
  reviewStatus: z.enum(REVIEW_STATUSES),
  /** What a person confirmed or corrected. Takes the place of `analysis` once present. */
  reviewed: storedAnalysisSchema.nullable(),
  reviewNote: z.string().nullable(),
  reviewedByName: z.string().nullable(),
  reviewedAt: z.iso.datetime().nullable(),
  /** A link to the file that stops working after a few minutes. Null once the file is removed. */
  url: z.string().nullable(),
  deletedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;
export const evidenceListSchema = z.object({ items: z.array(evidenceItemSchema) });

export const reviewEvidenceRequestSchema = z.object({
  /** The corrected reading, or null to confirm that nothing useful can be said. */
  reviewed: imageAnalysisSchema.nullable(),
  note: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .default(null)
    .transform((value) => (value === '' ? null : value)),
});

export const createEvidenceRequestSchema = z.object({
  leadId: idSchema,
  /** Shown to the customer above the upload button: what to photograph. */
  note: z
    .string()
    .trim()
    .max(300)
    .nullable()
    .default(null)
    .transform((value) => (value === '' ? null : value)),
});
export const evidenceRequestResponseSchema = z.object({
  /** The customer's upload page. Returned once; only a hash of it is stored. */
  link: z.string(),
  expiresAt: z.iso.datetime(),
  delivery: z.enum(['queued', 'blocked', 'no_channel']),
  blockedReason: z.string().nullable(),
});
export type EvidenceRequestResponse = z.infer<typeof evidenceRequestResponseSchema>;

export const publicUploadPageSchema = z.object({
  businessName: z.string(),
  note: z.string().nullable(),
  /** How many more files this link accepts. */
  remaining: z.number().int(),
  expiresAt: z.iso.datetime(),
});
export type PublicUploadPage = z.infer<typeof publicUploadPageSchema>;
export const publicUploadResponseSchema = z.object({
  received: z.literal(true),
  remaining: z.number().int(),
  /** True when the photo was kept but is too small to be useful. */
  needsRetake: z.boolean(),
});
export type PublicUploadResponse = z.infer<typeof publicUploadResponseSchema>;

export const evidenceSettingsSchema = z.object({
  /** Files are removed this many days after upload. Null keeps them until removed by hand. */
  retentionDays: z.number().int().min(30).max(3650).nullable().default(null),
});
export type EvidenceSettings = z.infer<typeof evidenceSettingsSchema>;
export const evidenceSettingsResponseSchema = z.object({
  retentionDays: z.number().int().nullable(),
});
