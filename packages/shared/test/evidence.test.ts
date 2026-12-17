import { describe, expect, it } from 'vitest';
import {
  checkUpload,
  imageAnalysisSchema,
  imageSize,
  MAX_IMAGE_BYTES,
  oversteps,
  sniffContentType,
  type ImageAnalysis,
} from '../src/index';

const text = (value: string) => [...value].map((character) => character.charCodeAt(0));
const be32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];
const be16 = (value: number) => [(value >> 8) & 255, value & 255];
const le24 = (value: number) => [value & 255, (value >> 8) & 255, (value >> 16) & 255];
const pad = (bytes: number[], length = 64) =>
  Uint8Array.from([...bytes, ...new Array<number>(Math.max(0, length - bytes.length)).fill(0)]);

const png = (width: number, height: number) =>
  pad([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...be32(13),
    ...text('IHDR'),
    ...be32(width),
    ...be32(height),
    8,
    2,
    0,
    0,
    0,
  ]);
const jpeg = (width: number, height: number) =>
  pad([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x10,
    ...text('JFIF'),
    0,
    1,
    1,
    0,
    0,
    1,
    0,
    1,
    0,
    0,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    ...be16(height),
    ...be16(width),
    3,
  ]);
const webp = (width: number, height: number) =>
  pad([
    ...text('RIFF'),
    0,
    0,
    0,
    0,
    ...text('WEBP'),
    ...text('VP8X'),
    10,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...le24(width - 1),
    ...le24(height - 1),
  ]);
const mp4 = (brand = 'isom') => pad([0, 0, 0, 24, ...text('ftyp'), ...text(brand)]);

describe('reading what a file is', () => {
  it('recognises each accepted type from its first bytes', () => {
    expect(sniffContentType(png(800, 600))).toBe('image/png');
    expect(sniffContentType(jpeg(800, 600))).toBe('image/jpeg');
    expect(sniffContentType(webp(800, 600))).toBe('image/webp');
    expect(sniffContentType(mp4())).toBe('video/mp4');
    expect(sniffContentType(mp4('mp42'))).toBe('video/mp4');
    expect(sniffContentType(mp4('qt  '))).toBe('video/quicktime');
  });

  it('recognises nothing else', () => {
    expect(sniffContentType(pad(text('<html><script>alert(1)</script>')))).toBeNull();
    expect(sniffContentType(pad(text('<svg xmlns="http://www.w3.org/2000/svg">')))).toBeNull();
    expect(sniffContentType(pad(text('%PDF-1.7')))).toBeNull();
    expect(sniffContentType(pad(text('MZ')))).toBeNull();
    expect(sniffContentType(pad(text('GIF89a')))).toBeNull();
    expect(sniffContentType(mp4('heic'))).toBeNull();
    expect(sniffContentType(new Uint8Array())).toBeNull();
  });

  it('reads the size of an image from its header', () => {
    expect(imageSize(png(1024, 768), 'image/png')).toEqual({ width: 1024, height: 768 });
    expect(imageSize(jpeg(4032, 3024), 'image/jpeg')).toEqual({ width: 4032, height: 3024 });
    expect(imageSize(webp(1280, 720), 'image/webp')).toEqual({ width: 1280, height: 720 });
    expect(imageSize(png(0, 600), 'image/png')).toBeNull();
    expect(
      imageSize(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'),
    ).toBeNull();
  });
});

describe('deciding whether an upload is accepted', () => {
  it('accepts a photo and a video of an allowed type', () => {
    expect(checkUpload(jpeg(1600, 1200), 'image/jpeg')).toEqual({
      ok: true,
      contentType: 'image/jpeg',
      kind: 'image',
      size: { width: 1600, height: 1200 },
      lowResolution: false,
    });
    expect(checkUpload(png(800, 600), 'IMAGE/PNG; charset=binary')).toMatchObject({ ok: true });
    expect(checkUpload(mp4(), 'video/mp4')).toEqual({
      ok: true,
      contentType: 'video/mp4',
      kind: 'video',
      size: null,
      lowResolution: false,
    });
  });

  it('refuses a type that is not on the list, whatever the file is', () => {
    for (const declared of ['image/svg+xml', 'image/gif', 'application/pdf', 'text/html', '']) {
      expect(checkUpload(png(800, 600), declared)).toEqual({
        ok: false,
        refusal: 'type_not_allowed',
      });
    }
  });

  it('refuses a file that is not what it is declared to be', () => {
    expect(checkUpload(png(800, 600), 'image/jpeg')).toEqual({
      ok: false,
      refusal: 'type_mismatch',
    });
    expect(checkUpload(pad(text('<html><body>hello</body></html>')), 'image/png')).toEqual({
      ok: false,
      refusal: 'type_mismatch',
    });
    expect(checkUpload(mp4(), 'image/jpeg')).toEqual({ ok: false, refusal: 'type_mismatch' });
    expect(checkUpload(pad(text('MZ\u0090')), 'video/mp4')).toEqual({
      ok: false,
      refusal: 'type_mismatch',
    });
  });

  it('refuses an empty file, one that is too large and one that cannot be read', () => {
    expect(checkUpload(new Uint8Array(), 'image/png')).toEqual({ ok: false, refusal: 'empty' });
    const large = new Uint8Array(MAX_IMAGE_BYTES + 1);
    large.set(png(800, 600));
    expect(checkUpload(large, 'image/png')).toEqual({ ok: false, refusal: 'too_large' });
    const atLimit = new Uint8Array(MAX_IMAGE_BYTES);
    atLimit.set(png(800, 600));
    expect(checkUpload(atLimit, 'image/png')).toMatchObject({ ok: true });
    expect(checkUpload(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png')).toEqual(
      { ok: false, refusal: 'unreadable' },
    );
  });

  it('keeps a photo that is too small, and says another is needed', () => {
    expect(checkUpload(png(320, 240), 'image/png')).toMatchObject({
      ok: true,
      lowResolution: true,
    });
    expect(checkUpload(png(2000, 479), 'image/png')).toMatchObject({ lowResolution: true });
    expect(checkUpload(png(480, 480), 'image/png')).toMatchObject({ lowResolution: false });
  });
});

describe('what an image reading may contain', () => {
  const reading = (overrides: Record<string, unknown> = {}) => ({
    quality: 'good',
    observations: [
      {
        kind: 'visible_condition',
        text: 'Possible rust-coloured staining below the valve',
        certainty: 'possible',
      },
    ],
    equipment: { type: 'Water heater', brand: 'Acme', model: null },
    summary: 'A water heater with staining underneath.',
    ...overrides,
  });

  it('accepts an uncertain observation of what is visible', () => {
    const parsed = imageAnalysisSchema.safeParse(reading());
    expect(parsed.success).toBe(true);
    expect(oversteps(parsed.data as ImageAnalysis)).toBe(false);
  });

  it('has no place for a diagnosis, a cause, a repair or a price', () => {
    for (const extra of ['diagnosis', 'cause', 'recommendedRepair', 'estimatedCost', 'severity']) {
      expect(imageAnalysisSchema.safeParse(reading({ [extra]: 'anything' })).success, extra).toBe(
        false,
      );
    }
    const inside = reading({
      observations: [
        { kind: 'visible_condition', text: 'Staining', certainty: 'possible', diagnosis: 'Leak' },
      ],
    });
    expect(imageAnalysisSchema.safeParse(inside).success).toBe(false);
  });

  it('has no "certain"', () => {
    const certain = reading({
      observations: [{ kind: 'visible_condition', text: 'A crack', certainty: 'certain' }],
    });
    expect(imageAnalysisSchema.safeParse(certain).success).toBe(false);
    expect(imageAnalysisSchema.safeParse(reading({ quality: 'perfect' })).success).toBe(false);
  });

  it('catches a price or a verdict written into the text', () => {
    const says = (summary: string) => oversteps(imageAnalysisSchema.parse(reading({ summary })));
    expect(says('This will cost about $450 to fix.')).toBe(true);
    expect(says('Roughly 300 dollars of work.')).toBe(true);
    expect(says('The valve needs to be replaced.')).toBe(true);
    expect(says('The unit must be replaced.')).toBe(true);
    expect(says('Staining caused by a leaking seal.')).toBe(true);
    expect(says('Diagnosis: failed thermostat.')).toBe(true);
    expect(says('A white unit mounted on a wall, model plate visible.')).toBe(false);
    const inObservation = imageAnalysisSchema.parse(
      reading({
        observations: [
          { kind: 'visible_condition', text: 'Needs replacing soon', certainty: 'likely' },
        ],
      }),
    );
    expect(oversteps(inObservation)).toBe(true);
  });
});
